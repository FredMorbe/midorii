import { describe, expect, it } from 'vitest';
import { buildStrategy, detectionKeysOf, resolveStrategyParams, strategyCatalog } from '../app/renderer/strategies';
import { runBacktest } from '../shared/engine/backtest';
import type { OHLCV } from '../src/core/model/ohlcv';

const MINUTE = 60_000;
type Row = [number, number, number, number];

const FLAT: Row = [100, 100.2, 99.9, 100.1];

/** Range 99.9–100.2 over 0-5, swept below at 6 and 7 (extreme 99.6), bar 9 closes above it at 100.5. */
const CYCLE: Row[] = [
    ...Array.from({ length: 6 }, () => FLAT),
    [100.1, 100.15, 99.7, 99.8],
    [99.8, 100, 99.6, 99.95],
    [99.95, 100.15, 99.92, 100.1],
    [100.1, 100.6, 100.05, 100.5],
];
const CONFIRM = 9;

const UP: Row[] = [
    [100.5, 101, 100.4, 100.9],
    [100.9, 101.5, 100.8, 101.45],
    [101.45, 102.4, 101.4, 102.35],
    ...Array.from({ length: 6 }, (): Row => [102.35, 102.4, 102.3, 102.35]),
];

function series(rows: readonly Row[], mirror = false): OHLCV[] {
    return rows.map(([open, high, low, close], index) => ({
        time: Date.parse('2024-01-02T14:00:00Z') + index * MINUTE,
        open: mirror ? 200 - open : open,
        high: mirror ? 200 - low : high,
        low: mirror ? 200 - high : low,
        close: mirror ? 200 - close : close,
        volume: 1,
    }));
}

const FREE = { balance: 10_000, costs: { feeRate: 0, spreadPct: 0, slippagePct: 0 } };
const PARAMS = {
    accLength: 5,
    maxRangeAtr: 1.5,
    atrLength: 3,
    maxSweepDepth: 1.5,
    maxReversalBars: 3,
    maxDistributionBars: 10,
    capLeverage: false,
};

function run(bars: OHLCV[], params: Record<string, unknown> = {}) {
    return runBacktest({ bars, strategy: buildStrategy('amdfable', { ...PARAMS, ...params }, bars), broker: FREE });
}

function entries(result: ReturnType<typeof run>) {
    return result.orders.filter((order) => order.tag?.startsWith('amd-fable:'));
}

describe('AMD Fable strategy', () => {
    it('buys the confirming close at the next open, stop at the sweep, target one risk away', () => {
        const bars = series([...CYCLE, ...UP]);
        const result = run(bars);

        const [entry] = entries(result);
        expect(entry).toMatchObject({ side: 'buy', type: 'market', status: 'filled', fillPrice: 100.5 });
        expect(entry!.placedAt).toBe(bars[CONFIRM]!.time);

        const trade = result.trades[0] as { side: string; entryPrice: number; exitPrice: number };
        // Risk 0.9 from the confirming close 100.5 to the sweep low 99.6, so 1R sits at 101.4.
        expect(trade).toMatchObject({ side: 'long', entryPrice: 100.5 });
        expect(trade.exitPrice).toBeCloseTo(101.4, 10);
    });

    it('places the target by the reward-to-risk', () => {
        const trade = run(series([...CYCLE, ...UP]), { rrr: 2 }).trades[0] as { exitPrice: number };
        expect(trade.exitPrice).toBeCloseTo(102.3, 10);
    });

    it('is stopped at the furthest price of the manipulation', () => {
        const bars = series([
            ...CYCLE,
            [100.5, 100.6, 99.5, 99.55],
            ...Array.from({ length: 6 }, (): Row => [99.55, 99.6, 99.5, 99.55]),
        ]);
        const trade = run(bars).trades[0] as { exitPrice: number };
        expect(trade.exitPrice).toBeCloseTo(99.6, 10);
    });

    it('sells after a sweep above the range', () => {
        const bars = series([...CYCLE, ...UP], true);
        const result = run(bars);

        expect(entries(result)[0]).toMatchObject({ side: 'sell', type: 'market', fillPrice: 99.5 });
        const trade = result.trades[0] as { side: string; exitPrice: number };
        expect(trade.side).toBe('short');
        expect(trade.exitPrice).toBeCloseTo(98.6, 10);
    });

    it('does not trade a sweep that is never confirmed', () => {
        const bars = series([...CYCLE.slice(0, CONFIRM), ...Array.from({ length: 8 }, (): Row => [100.1, 100.15, 100, 100.1])]);
        expect(entries(run(bars))).toHaveLength(0);
    });

    it('waits for a large enough fair value gap when one is required', () => {
        // Bar 9 leaves a gap of 0.05 over bar 7, bar 10 one of 0.25 over bar 8.
        const bars = series([...CYCLE, ...UP]);
        const gated = { requireGap: true, maxReversalBars: 10 };

        const small = entries(run(bars, { ...gated, minGapAtr: 0 }));
        expect(small[0]!.placedAt).toBe(bars[CONFIRM]!.time);

        const sized = entries(run(bars, { ...gated, minGapAtr: 0.3 }));
        expect(sized[0]!.placedAt).toBe(bars[CONFIRM + 1]!.time);

        expect(entries(run(bars, { ...gated, minGapAtr: 5 }))).toHaveLength(0);
    });

    it('with the trend filter, enters only once the close is on the trend side of the average', () => {
        // Forty bars falling into the range leave a slow average above it.
        const fall = Array.from({ length: 40 }, (_, k): Row => {
            const base = 104 - k * 0.1;
            return [base, base + 0.05, base - 0.1, base - 0.05];
        });
        const bars = series([...fall, ...CYCLE, ...UP]);
        const at = fall.length + CONFIRM;

        expect(entries(run(bars, { maxReversalBars: 10 }))[0]!.placedAt).toBe(bars[at]!.time);
        expect(entries(run(bars, { maxReversalBars: 10, trendLength: 30 }))[0]!.placedAt).toBe(bars[at + 1]!.time);
    });

    it('publishes the same detector as a chart indicator and validates its settings', () => {
        const entry = strategyCatalog().find((strategy) => strategy.id === 'amdfable')!;
        expect(entry).toMatchObject({ name: 'AMD Fable', indicator: 'amd-fable', indicatorName: 'AMD Fable', timeframe: '1' });

        expect(resolveStrategyParams('amdfable', {})).toMatchObject({
            rrr: 1, accLength: 20, maxRangeAtr: 3, atrLength: 100, maxSweepDepth: 1.5, maxReversalBars: 30,
            maxDistributionBars: 60, trendLength: 0, requireGap: false, minGapAtr: 0.5,
        });
        expect(() => resolveStrategyParams('amdfable', { requireGap: 'yes' })).toThrow(/true or false/);
        expect(() => resolveStrategyParams('amdfable', { trendLength: -5 })).toThrow(/below 0/);
        expect(detectionKeysOf('amdfable')).toEqual(expect.arrayContaining(['trendLength', 'requireGap', 'minGapAtr']));
        expect(detectionKeysOf('amdfable')).not.toContain('rrr');
    });
});
