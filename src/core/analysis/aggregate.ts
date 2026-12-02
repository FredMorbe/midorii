import type { OHLCV } from '../model/ohlcv';
import type { BarClock } from './barClock';

/**
 * Folding one bar series into a coarser one, for a strategy that reads two timeframes at once.
 *
 * The index that matters is not the aggregate's
 * ---------------------------------------------
 * A strategy runs over ONE series, and every decision it makes is stamped with a bar of that
 * series. So an aggregate bar is not useful on its own — what is useful is knowing which
 * source bar COMPLETED it, because that is the first moment its close could have been read.
 * `sourceEnd[k]` is that bar.
 *
 * Getting this off by one is the difference between a backtest and a lie. A 10-minute bar
 * opening at 09:00 is finished at 09:10, and the source bar that finishes it is the minute
 * 09:09-09:10 — not the minute starting at 09:10, which has not happened yet. A strategy told
 * about the aggregate on the 09:09 bar acts at 09:10 and fills at 09:11 at the earliest under
 * the engine's own rule, which is exactly when a person watching a 10-minute chart could have
 * acted. Told about it one bar later, it would be a minute late on every single trade.
 *
 * Both functions keep only bars that actually exist. A gap in the source is a gap in the
 * aggregate rather than a bar stitched across it.
 */
export interface Aggregation {
    /** The coarser bars, ascending. */
    bars: OHLCV[];
    /** For each aggregate bar, the index in the SOURCE series of the last bar folded into it
     *  — the bar from which that aggregate is complete and may be acted on. */
    sourceEnd: number[];
}

/** A session aggregation also says which local day each bar covers. */
export interface SessionAggregation extends Aggregation {
    days: string[];
}

/**
 * Only bars that are over — what a strategy may act on.
 *
 * Without it the last aggregate is whatever has been folded so far, which is what a chart wants
 * to draw. A strategy must not read it: on a history that ends inside a bar — a bot's, on every
 * bar — that bar would count as closed, and a signal read off it can be one the finished bar
 * does not give. With it, an aggregate is stamped with the first source bar from which it is
 * known to be over: its own last bar where that bar closes at the aggregate's end, otherwise the
 * next source bar after it (a gap, or a session that closed early), and left out where there is
 * none yet.
 */
export interface AggregateOptions {
    settled?: boolean;
}

/** The shortest step between two bars — what one source bar is. */
function sourceStepMs(bars: readonly OHLCV[]): number {
    let smallest = Infinity;
    for (let i = 1; i < bars.length; i += 1) {
        const d = bars[i]!.time - bars[i - 1]!.time;
        if (d > 0 && d < smallest) smallest = d;
    }
    return smallest;
}

/** Re-stamp or drop each aggregate by whether its last source bar reaches its end. */
function settle<T extends Aggregation>(agg: T, sourceCount: number, reachesEnd: (k: number) => boolean, extra: (keep: number[]) => Partial<T> = () => ({})): T {
    const keep: number[] = [];
    const sourceEnd: number[] = [];
    for (let k = 0; k < agg.bars.length; k += 1) {
        const last = agg.sourceEnd[k]!;
        if (reachesEnd(k)) sourceEnd.push(last);
        else if (last + 1 < sourceCount) sourceEnd.push(last + 1);
        else continue;
        keep.push(k);
    }
    return { ...agg, bars: keep.map((k) => agg.bars[k]!), sourceEnd, ...extra(keep) };
}

function fold(target: OHLCV, bar: OHLCV): void {
    target.high = Math.max(target.high, bar.high);
    target.low = Math.min(target.low, bar.low);
    target.close = bar.close;
    if (bar.volume != null) target.volume = (target.volume ?? 0) + bar.volume;
}

/**
 * Fixed-length buckets, aligned to the epoch — a 10-minute bucket starts at :00, :10, :20 and
 * so on.
 *
 * Epoch alignment is wall-clock alignment for every bucket that divides an hour, which is
 * every bucket a chart offers below 1h, because time zones are whole hours apart (the handful
 * of 30- and 45-minute zones aside, none of which lists index futures). Above that it is UTC
 * alignment, and a 4-hour bucket is then not the one a New York chart draws.
 */
export function bucketBars(bars: readonly OHLCV[], stepMs: number, opts: AggregateOptions = {}): Aggregation {
    if (!(stepMs > 0)) throw new Error(`bucketBars: step must be positive, got ${stepMs}`);

    const out: OHLCV[] = [];
    const sourceEnd: number[] = [];
    let currentStart = -1;

    for (let i = 0; i < bars.length; i += 1) {
        const bar = bars[i]!;
        const start = Math.floor(bar.time / stepMs) * stepMs;
        if (start !== currentStart) {
            out.push({ ...bar, time: start });
            sourceEnd.push(i);
            currentStart = start;
            continue;
        }
        fold(out[out.length - 1]!, bar);
        sourceEnd[sourceEnd.length - 1] = i;
    }

    const agg = { bars: out, sourceEnd };
    if (!opts.settled) return agg;
    const step = sourceStepMs(bars);
    return settle(agg, bars.length, (k) => bars[agg.sourceEnd[k]!]!.time + step >= out[k]!.time + stepMs);
}

/**
 * One bar per local day, folded from the bars inside a wall-clock window.
 *
 * The window is what makes this a session bar rather than a calendar-day bar, and for a
 * futures contract the two are very different things: a 23-hour day includes an overnight
 * that the cash market it tracks never traded. A daily indicator meant to line up with an
 * index or its ETF wants the cash hours, so the window is given rather than assumed.
 *
 * `fromMin` inclusive, `toMin` exclusive, both minutes past local midnight, matched against
 * each bar's OPEN.
 */
export function sessionBars(
    bars: readonly OHLCV[],
    clock: BarClock,
    fromMin: number,
    toMin: number,
    opts: AggregateOptions = {},
): SessionAggregation {
    const out: OHLCV[] = [];
    const sourceEnd: number[] = [];
    const days: string[] = [];
    let currentDay: string | null = null;

    for (let i = 0; i < bars.length; i += 1) {
        const openMin = clock.openMinutes[i]!;
        if (openMin < fromMin || openMin >= toMin) continue;

        const day = clock.days[i]!;
        const bar = bars[i]!;
        if (day !== currentDay) {
            out.push({ ...bar });
            sourceEnd.push(i);
            days.push(day);
            currentDay = day;
            continue;
        }
        fold(out[out.length - 1]!, bar);
        sourceEnd[sourceEnd.length - 1] = i;
    }

    const agg = { bars: out, sourceEnd, days };
    if (!opts.settled) return agg;
    const stepMin = sourceStepMs(bars) / 60_000;
    return settle(agg, bars.length, (k) => clock.openMinutes[agg.sourceEnd[k]!]! + stepMin >= toMin,
        (keep) => ({ days: keep.map((k) => days[k]!) }));
}
