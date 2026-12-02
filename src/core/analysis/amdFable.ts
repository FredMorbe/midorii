import type { OHLCV } from '../model/ohlcv';
import { atr, highest, lowest } from '../native-indicators/classics/math';
import { detectFairValueGaps } from './fvg';

/**
 * Accumulation → manipulation → distribution, where a cycle only counts once price has swept
 * one edge of a tight range and then closed beyond the other.
 *
 * One cycle is followed at a time. Each bar belongs to exactly one phase:
 *
 *   searching     the last `accLength` bars span at most `maxRangeAtr` × ATR and begin after
 *                 the previous cycle's range ended — a new range is fixed at that window's high
 *                 and low, and reaches back over the earlier bars that also lie inside it
 *   accumulating  every bar that stays inside lengthens the range. The first bar trading
 *                 beyond an edge starts the manipulation on that side; a bar trading beyond
 *                 both edges fails the cycle
 *   manipulating  the furthest price beyond the swept edge is tracked. A close beyond the
 *                 opposite edge confirms the distribution. The cycle fails when price runs
 *                 further than `maxSweepDepth` range heights past the swept edge, or when
 *                 `maxReversalBars` bars pass without the confirming close. Two optional
 *                 conditions narrow what confirms: with `trendLength`, the close must also lie
 *                 on the distribution's side of that EMA; with `requireGap`, a fair value gap
 *                 in the distribution's direction, taller than `minGapAtr` × ATR, must have
 *                 formed since the sweep. A close
 *                 that misses a condition is not a confirmation, and a later one still can be
 *   distributing  the furthest price beyond the opposite edge is tracked until a close comes
 *                 back inside the range or `maxDistributionBars` bars have passed
 *
 * The range is measured against ATR rather than as a share of price, so one setting carries
 * across instruments and volatility regimes.
 *
 * Every phase change is read on a bar's own values, so appending bars never moves an earlier one.
 */

export type AmdFableSide = 'above' | 'below';
export type AmdFableOutcome = 'accumulating' | 'manipulating' | 'distributing' | 'completed' | 'failed';

export interface AmdFableManipulation {
    /** The edge that was swept. The distribution runs the other way. */
    side: AmdFableSide;
    /** The first bar that traded beyond the edge. */
    index: number;
    time: number;
    /** The furthest price beyond the swept edge. */
    extreme: number;
    /**
     * The bar that closed back inside the swept edge after the last trade beyond it; null
     * while price still closes outside.
     */
    returnIndex: number | null;
    returnTime: number | null;
    /**
     * The bar that completed the first fair value gap in the distribution's direction that is
     * tall enough and whose three candles all come from the sweep on; null while there is none.
     */
    gapIndex: number | null;
    /** The last bar the manipulation was followed on. */
    lastIndex: number;
}

export interface AmdFableDistribution {
    /** The bar the move is measured from: the manipulation's return inside the range. */
    startIndex: number;
    startTime: number;
    /** The bar that closed beyond the opposite edge — when the distribution became known. */
    index: number;
    time: number;
    /** The furthest price beyond the opposite edge, and the bar that set it. */
    extreme: number;
    extremeIndex: number;
    extremeTime: number;
    /** The bar the distribution stopped being followed on; null while it still is. */
    endIndex: number | null;
}

export interface AmdFableCycle {
    accStartIndex: number;
    accStartTime: number;
    /** The bar the range qualified on — when the cycle became known. */
    index: number;
    time: number;
    /** The last bar that stayed inside the range. */
    accEndIndex: number;
    accEndTime: number;
    top: number;
    bottom: number;
    manipulation: AmdFableManipulation | null;
    distribution: AmdFableDistribution | null;
    outcome: AmdFableOutcome;
}

export interface AmdFableOptions {
    /** Bars that must stay narrow for a range to qualify. Default 20. */
    accLength?: number;
    /** Tallest qualifying range, as a multiple of ATR. Default 3. */
    maxRangeAtr?: number;
    /** Wilder ATR length the range height is measured against. Default 100. */
    atrLength?: number;
    /** Furthest a manipulation may run past the swept edge, in range heights. Default 1.5. */
    maxSweepDepth?: number;
    /** Bars from the sweep within which a close must pass the opposite edge. Default 30. */
    maxReversalBars?: number;
    /** Bars a confirmed distribution is followed for. Default 60. */
    maxDistributionBars?: number;
    /**
     * EMA length of the trend filter: the confirming close must be above the EMA for a move up,
     * below it for a move down. 0 switches the filter off. Default 0.
     */
    trendLength?: number;
    /** Only confirm once a fair value gap in the distribution's direction has formed since the sweep. Default false. */
    requireGap?: boolean;
    /**
     * Smallest gap that counts, as a multiple of the same ATR the range is measured against. The
     * gap must exceed it strictly; 0 counts every gap. Default 0.5.
     */
    minGapAtr?: number;
}

export const AMD_FABLE_DEFAULTS = {
    accLength: 20,
    maxRangeAtr: 3,
    atrLength: 100,
    maxSweepDepth: 1.5,
    maxReversalBars: 30,
    maxDistributionBars: 60,
    trendLength: 0,
    requireGap: false,
    minGapAtr: 0.5,
} as const;

type Phase = 'searching' | 'accumulating' | 'manipulating' | 'distributing';

/** Every cycle that started in `bars`, oldest first. The newest may still be in progress. */
export function detectAmdFable(bars: readonly OHLCV[], opts: AmdFableOptions = {}): AmdFableCycle[] {
    const accLength = opts.accLength ?? AMD_FABLE_DEFAULTS.accLength;
    const maxRangeAtr = opts.maxRangeAtr ?? AMD_FABLE_DEFAULTS.maxRangeAtr;
    const atrLength = opts.atrLength ?? AMD_FABLE_DEFAULTS.atrLength;
    const maxSweepDepth = opts.maxSweepDepth ?? AMD_FABLE_DEFAULTS.maxSweepDepth;
    const maxReversalBars = opts.maxReversalBars ?? AMD_FABLE_DEFAULTS.maxReversalBars;
    const maxDistributionBars = opts.maxDistributionBars ?? AMD_FABLE_DEFAULTS.maxDistributionBars;
    const trendLength = opts.trendLength ?? AMD_FABLE_DEFAULTS.trendLength;
    const requireGap = opts.requireGap ?? AMD_FABLE_DEFAULTS.requireGap;
    const minGapAtr = opts.minGapAtr ?? AMD_FABLE_DEFAULTS.minGapAtr;
    checkInteger('accLength', accLength, 2);
    checkInteger('atrLength', atrLength, 1);
    checkInteger('maxReversalBars', maxReversalBars, 1);
    checkInteger('maxDistributionBars', maxDistributionBars, 1);
    checkInteger('trendLength', trendLength, 0);
    if (!(maxRangeAtr > 0)) throw new Error(`detectAmdFable: maxRangeAtr must be positive, got ${maxRangeAtr}`);
    if (!(minGapAtr >= 0)) throw new Error(`detectAmdFable: minGapAtr must be >= 0, got ${minGapAtr}`);
    if (!(maxSweepDepth > 0)) throw new Error(`detectAmdFable: maxSweepDepth must be positive, got ${maxSweepDepth}`);

    const highs = highest(bars.map((bar) => bar.high), accLength);
    const lows = lowest(bars.map((bar) => bar.low), accLength);
    const atrValues = atr(bars, atrLength);
    const trend = trendLength > 0 ? trendAverage(bars, trendLength) : null;
    // Gap geometry comes from the shared detector, so a gap here is a gap everywhere on the chart.
    const gapStarts = new Map<number, { start: number; up: boolean; size: number }[]>();
    for (const zone of detectFairValueGaps(bars, { mitigation: 'break', show: 'all' })) {
        const list = gapStarts.get(zone.index) ?? [];
        list.push({ start: zone.startIndex, up: zone.direction === 'bull', size: zone.top - zone.bottom });
        gapStarts.set(zone.index, list);
    }
    const cycles: AmdFableCycle[] = [];
    let phase: Phase = 'searching';
    let cycle: AmdFableCycle | null = null;

    for (let i = 0; i < bars.length; i += 1) {
        const bar = bars[i]!;

        if (phase === 'searching') {
            const top = highs[i]!;
            const bottom = lows[i]!;
            const limit = atrValues[i]! * maxRangeAtr;
            // NaN while the window or the ATR is warming up, which fails the comparison.
            if (!(top - bottom <= limit)) continue;
            const floor = cycle === null ? -1 : cycle.accEndIndex;
            let start = i - accLength + 1;
            if (start <= floor) continue;
            while (start - 1 > floor && bars[start - 1]!.high <= top && bars[start - 1]!.low >= bottom) start -= 1;
            cycle = {
                accStartIndex: start,
                accStartTime: bars[start]!.time,
                index: i,
                time: bar.time,
                accEndIndex: i,
                accEndTime: bar.time,
                top,
                bottom,
                manipulation: null,
                distribution: null,
                outcome: 'accumulating',
            };
            cycles.push(cycle);
            phase = 'accumulating';
            continue;
        }

        const active = cycle!;
        if (phase === 'accumulating') {
            const above = bar.high > active.top;
            const below = bar.low < active.bottom;
            if (!above && !below) {
                active.accEndIndex = i;
                active.accEndTime = bar.time;
                continue;
            }
            if (above && below) {
                active.outcome = 'failed';
                phase = 'searching';
                continue;
            }
            active.manipulation = {
                side: above ? 'above' : 'below',
                index: i,
                time: bar.time,
                extreme: above ? bar.high : bar.low,
                returnIndex: null,
                returnTime: null,
                gapIndex: null,
                lastIndex: i,
            };
            active.outcome = 'manipulating';
            phase = 'manipulating';
            // No `continue`: the sweeping bar may itself close back inside, or beyond the other edge.
        }

        if (phase === 'manipulating') {
            const manipulation = active.manipulation!;
            const above = manipulation.side === 'above';
            manipulation.lastIndex = i;
            manipulation.extreme = above ? Math.max(manipulation.extreme, bar.high) : Math.min(manipulation.extreme, bar.low);

            const depth = above ? manipulation.extreme - active.top : active.bottom - manipulation.extreme;
            if (depth > (active.top - active.bottom) * maxSweepDepth) {
                active.outcome = 'failed';
                phase = 'searching';
                continue;
            }

            const beyond = above ? bar.high > active.top : bar.low < active.bottom;
            const inside = above ? bar.close < active.top : bar.close > active.bottom;
            if (!inside) {
                manipulation.returnIndex = null;
                manipulation.returnTime = null;
            } else if (manipulation.returnIndex === null || beyond) {
                manipulation.returnIndex = i;
                manipulation.returnTime = bar.time;
            }

            if (manipulation.gapIndex === null) {
                const floor = minGapAtr > 0 ? atrValues[i]! * minGapAtr : -1;
                const formed = gapStarts.get(i)?.some((gap) => gap.up !== above && gap.start >= manipulation.index && gap.size > floor);
                if (formed) manipulation.gapIndex = i;
            }

            const withTrend = trend === null || (above ? bar.close < trend[i]! : bar.close > trend[i]!);
            const confirmed = (above ? bar.close < active.bottom : bar.close > active.top)
                && withTrend
                && (!requireGap || manipulation.gapIndex !== null);
            if (confirmed) {
                const startIndex = manipulation.returnIndex!;
                let extreme = above ? bar.low : bar.high;
                let extremeIndex = i;
                for (let k = startIndex; k < i; k += 1) {
                    const price = above ? bars[k]!.low : bars[k]!.high;
                    if (above ? price < extreme : price > extreme) {
                        extreme = price;
                        extremeIndex = k;
                    }
                }
                active.distribution = {
                    startIndex,
                    startTime: bars[startIndex]!.time,
                    index: i,
                    time: bar.time,
                    extreme,
                    extremeIndex,
                    extremeTime: bars[extremeIndex]!.time,
                    endIndex: null,
                };
                active.outcome = 'distributing';
                phase = 'distributing';
            } else if (i - manipulation.index >= maxReversalBars) {
                active.outcome = 'failed';
                phase = 'searching';
            }
            continue;
        }

        const distribution = active.distribution!;
        const down = active.manipulation!.side === 'above';
        if (down ? bar.low < distribution.extreme : bar.high > distribution.extreme) {
            distribution.extreme = down ? bar.low : bar.high;
            distribution.extremeIndex = i;
            distribution.extremeTime = bar.time;
        }
        const backInside = down ? bar.close > active.bottom : bar.close < active.top;
        if (backInside || i - distribution.index >= maxDistributionBars) {
            distribution.endIndex = i;
            active.outcome = 'completed';
            phase = 'searching';
        }
    }

    return cycles;
}

/**
 * An EMA of the closes that starts on the first bar instead of after `length` bars. A chart
 * often holds fewer bars than a slow trend average is long, and an average that is undefined
 * there would leave the filter confirming nothing at all.
 */
function trendAverage(bars: readonly OHLCV[], length: number): number[] {
    const out = new Array<number>(bars.length);
    const alpha = 2 / (length + 1);
    let value = Number.NaN;
    for (let i = 0; i < bars.length; i += 1) {
        const close = bars[i]!.close;
        value = Number.isFinite(value) ? value + alpha * (close - value) : close;
        out[i] = value;
    }
    return out;
}

function checkInteger(name: string, value: number, min: number): void {
    if (!Number.isInteger(value) || value < min) {
        throw new Error(`detectAmdFable: ${name} must be an integer >= ${min}, got ${value}`);
    }
}
