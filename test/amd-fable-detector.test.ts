import { describe, expect, it } from 'vitest';
import { detectAmdFable } from '../src/core/analysis/amdFable';
import type { OHLCV } from '../src/core/model/ohlcv';

const MINUTE = 60_000;
type Row = [number, number, number, number];

function bars(rows: readonly Row[]): OHLCV[] {
    const start = Date.parse('2024-01-02T14:00:00Z');
    return rows.map(([open, high, low, close], index) => ({ time: start + index * MINUTE, open, high, low, close, volume: 1 }));
}

const FLAT: Row = [100, 100.2, 99.9, 100.1];
const HIGH_FLAT: Row = [101, 101.2, 100.9, 101.1];

/**
 * A range at 0-5 is swept below at 6, closes back inside at 7 and above the range at 9; the
 * move ends when 12 closes back inside. A second range at 13-20 is swept above at 21 and never
 * reverses.
 */
const STORY: Row[] = [
    ...Array.from({ length: 6 }, () => FLAT),
    [100.1, 100.15, 99.7, 99.8], // 6: low below the range, close outside
    [99.8, 100, 99.6, 99.95], // 7: lower low, close back inside
    [99.95, 100.15, 99.92, 100.1], // 8
    [100.1, 100.6, 100.05, 100.5], // 9: close above the range
    [100.5, 101, 100.4, 100.9], // 10
    [100.9, 101.3, 100.8, 101.1], // 11: the furthest price
    [101.1, 101.15, 100, 100.1], // 12: close back inside
    ...Array.from({ length: 8 }, () => HIGH_FLAT), // 13-20: second range qualifies at 17
    [101.1, 101.5, 101, 101.4], // 21: high above the second range
    ...Array.from({ length: 5 }, (): Row => [101.4, 101.5, 101.3, 101.4]),
];

const OPTS = { accLength: 5, maxRangeAtr: 1.5, atrLength: 3, maxSweepDepth: 1.5, maxReversalBars: 3, maxDistributionBars: 10 };

describe('AMD Fable detector', () => {
    it('follows a range through its sweep to a confirmed distribution on the other side', () => {
        const [first] = detectAmdFable(bars(STORY), OPTS);

        expect(first).toMatchObject({
            accStartIndex: 0,
            index: 4,
            accEndIndex: 5,
            top: 100.2,
            bottom: 99.9,
            outcome: 'completed',
            manipulation: { side: 'below', index: 6, extreme: 99.6, returnIndex: 7 },
            distribution: { startIndex: 7, index: 9, extreme: 101.3, extremeIndex: 11, endIndex: 12 },
        });
    });

    it('does not report a distribution before a close passes the opposite edge', () => {
        const [cycle] = detectAmdFable(bars(STORY.slice(0, 9)), OPTS);
        expect(cycle).toMatchObject({ outcome: 'manipulating', distribution: null, manipulation: { returnIndex: 7 } });

        // A wick through the opposite edge is not enough.
        const rows = STORY.slice(0, 9).concat([[100.1, 100.6, 100.05, 100.15]]);
        expect(detectAmdFable(bars(rows), { ...OPTS, maxReversalBars: 10 })[0]).toMatchObject({ outcome: 'manipulating', distribution: null });
    });

    it('fails a sweep that is not reversed in time and searches again after the range', () => {
        const [, second, third] = detectAmdFable(bars(STORY), OPTS);

        expect(second).toMatchObject({
            accStartIndex: 13,
            index: 17,
            accEndIndex: 20,
            outcome: 'failed',
            distribution: null,
            manipulation: { side: 'above', index: 21, extreme: 101.5, returnIndex: null, lastIndex: 24 },
        });
        // The next range may not reach back into the failed one, nor over the bar that broke it.
        expect(third).toMatchObject({ accStartIndex: 22, index: 26, outcome: 'accumulating' });
    });

    it('fails a breakout that runs too far past the range to be a sweep', () => {
        const rows = STORY.slice(0, 6).concat([[100.1, 100.15, 99.4, 99.5]]); // 0.5 below a 0.3 range
        expect(detectAmdFable(bars(rows), OPTS)[0]).toMatchObject({ outcome: 'failed', manipulation: { extreme: 99.4 } });
        expect(detectAmdFable(bars(rows), { ...OPTS, maxSweepDepth: 2 })[0]).toMatchObject({ outcome: 'manipulating' });
    });

    it('fails a range broken on both sides by one bar', () => {
        const rows = STORY.slice(0, 6).concat([[100.1, 100.3, 99.8, 100]]);
        expect(detectAmdFable(bars(rows), OPTS)[0]).toMatchObject({ outcome: 'failed', manipulation: null });
    });

    it('counts a sweep that returns inside on its own bar', () => {
        const rows = STORY.slice(0, 6).concat([[100.1, 100.15, 99.7, 100]]);
        expect(detectAmdFable(bars(rows), OPTS)[0]!.manipulation).toMatchObject({ index: 6, returnIndex: 6 });
    });

    it('restarts the return when price closes outside the swept edge again', () => {
        const rows = STORY.slice(0, 8).concat([
            [99.95, 100, 99.65, 99.7], // 8: closes below the range again
            [99.7, 100, 99.68, 99.95], // 9: back inside
            [99.95, 100.6, 99.92, 100.5], // 10: close above the range
        ]);
        const [cycle] = detectAmdFable(bars(rows), { ...OPTS, maxReversalBars: 10 });
        expect(cycle).toMatchObject({ manipulation: { returnIndex: 9 }, distribution: { startIndex: 9, index: 10 } });
    });

    it('stops following a distribution after the maximum length', () => {
        const rows = STORY.slice(0, 12).concat(Array.from({ length: 6 }, (): Row => [101.1, 101.2, 101, 101.1]));
        const [cycle] = detectAmdFable(bars(rows), { ...OPTS, maxDistributionBars: 4 });
        expect(cycle).toMatchObject({ outcome: 'completed', distribution: { index: 9, endIndex: 13, extremeIndex: 11 } });
    });

    it('reaches the range back over earlier bars that lie inside it', () => {
        // The ATR is first known on bar 7, so the qualifying window is 3-7.
        const rows = Array.from({ length: 10 }, () => FLAT);
        const [cycle] = detectAmdFable(bars(rows), { ...OPTS, atrLength: 8 });
        expect(cycle).toMatchObject({ accStartIndex: 0, index: 7, accEndIndex: 9 });
    });

    it('with the gap condition, waits for a fair value gap in the direction of the move', () => {
        // Bar 7 reaches 100.1, so bar 9 (low 100.05) leaves no gap over it. Bar 10 (low 100.4)
        // does leave one over bar 8 (high 100.15).
        const rows = STORY.map((row): Row => [...row]);
        rows[7] = [99.8, 100.1, 99.6, 99.95];

        const plain = detectAmdFable(bars(rows), { ...OPTS, maxReversalBars: 10 })[0]!;
        expect(plain.distribution).toMatchObject({ index: 9 });
        expect(plain.manipulation!.gapIndex).toBeNull();

        const gated = detectAmdFable(bars(rows), { ...OPTS, maxReversalBars: 10, requireGap: true, minGapAtr: 0 })[0]!;
        expect(gated.manipulation!.gapIndex).toBe(10);
        expect(gated.distribution).toMatchObject({ startIndex: 7, index: 10 });

        // Without a gap in time the sweep fails, even though bar 9 closed beyond the range.
        expect(detectAmdFable(bars(rows), { ...OPTS, requireGap: true, minGapAtr: 0 })[0]).toMatchObject({ outcome: 'failed', distribution: null });
    });

    it('only counts a gap taller than the chosen share of ATR', () => {
        // Bar 9 (low 100.05) leaves a gap of 0.05 over bar 7 (high 100); bar 10 (low 100.4) one of
        // 0.25 over bar 8 (high 100.15). The ATR is between 0.3 and 0.45 on both bars.
        const opts = { ...OPTS, maxReversalBars: 10, requireGap: true };

        expect(detectAmdFable(bars(STORY), { ...opts, minGapAtr: 0 })[0]!.manipulation!.gapIndex).toBe(9);
        const small = detectAmdFable(bars(STORY), { ...opts, minGapAtr: 0.3 })[0]!;
        expect(small.manipulation!.gapIndex).toBe(10);
        expect(small.distribution).toMatchObject({ index: 10 });
        expect(detectAmdFable(bars(STORY), { ...opts, minGapAtr: 2 })[0]).toMatchObject({
            distribution: null, manipulation: { gapIndex: null },
        });
    });

    it('ignores gaps against the move and gaps that began before the sweep', () => {
        const rows = STORY.slice(0, 6).concat([
            [99.85, 99.88, 99.5, 99.55], // 6: sweeps below and, against bar 4, leaves a gap down that began before the sweep
            [99.55, 99.6, 99.48, 99.5], // 7
            [99.5, 99.52, 99.47, 99.5], // 8
            [99.5, 100.6, 99.49, 100.5], // 9: closes above the range without a gap up
        ]);
        const [cycle] = detectAmdFable(bars(rows), { ...OPTS, maxSweepDepth: 3, maxReversalBars: 10, requireGap: true, minGapAtr: 0 });
        expect(cycle).toMatchObject({ outcome: 'manipulating', distribution: null, manipulation: { gapIndex: null } });
    });

    it('with the trend filter, only confirms on the trend side of the average', () => {
        // Forty bars falling into the range leave a slow average well above it.
        const fall = Array.from({ length: 40 }, (_, k): Row => {
            const base = 104 - k * 0.1;
            return [base, base + 0.05, base - 0.1, base - 0.05];
        });
        const rows = fall.concat(STORY);
        const opts = { ...OPTS, maxReversalBars: 10 };

        const free = detectAmdFable(bars(rows), opts).find((cycle) => cycle.distribution)!;
        expect(free.distribution).toMatchObject({ index: fall.length + 9 });

        // The first close above the range is still below the average, so it does not confirm a
        // move up; the next one, above the average, does.
        const slow = detectAmdFable(bars(rows), { ...opts, trendLength: 30 }).find((cycle) => cycle.index === free.index)!;
        expect(slow.distribution).toMatchObject({ index: fall.length + 10 });

        // A fast average has already turned up by then.
        const fast = detectAmdFable(bars(rows), { ...opts, trendLength: 3 }).find((cycle) => cycle.index === free.index)!;
        expect(fast.distribution).toMatchObject({ index: fall.length + 9 });
    });

    it('applies the trend filter from the first bar, however long the average', () => {
        // Longer than the series: the average starts at the first close (100) and the move up confirms.
        expect(detectAmdFable(bars(STORY), { ...OPTS, trendLength: 500 })[0]!.distribution).toMatchObject({ index: 9 });
    });

    it('rejects settings it cannot work with', () => {
        expect(() => detectAmdFable([], { trendLength: -1 })).toThrow('trendLength');
        expect(() => detectAmdFable([], { minGapAtr: -1 })).toThrow('minGapAtr');
        expect(() => detectAmdFable([], { accLength: 1 })).toThrow('accLength');
        expect(() => detectAmdFable([], { maxRangeAtr: 0 })).toThrow('maxRangeAtr');
        expect(() => detectAmdFable([], { maxSweepDepth: 0 })).toThrow('maxSweepDepth');
        expect(() => detectAmdFable([], { maxReversalBars: 0 })).toThrow('maxReversalBars');
        expect(detectAmdFable([])).toEqual([]);
    });
});
