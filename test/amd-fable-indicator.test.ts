import { describe, expect, it } from 'vitest';
import type { DataControl } from '../src/core/DataControl';
import { detectAmdFable } from '../src/core/analysis/amdFable';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { NativeIndicatorContext, NativeIndicatorOutput } from '../src/core/native-indicators';
import { getNativeIndicator } from '../src/core/native-indicators';
import { amdFableDescriptor, buildAmdFableOutput, registerAmdFable } from '../src/core/native-indicators/amd-fable';
import type { EngineAlert } from '../src/core/ports/ScriptingEngine';

const MINUTE = 60_000;
type Row = [number, number, number, number];

const FLAT: Row = [100, 100.2, 99.9, 100.1];
const HIGH_FLAT: Row = [101, 101.2, 100.9, 101.1];
/** Swept below at 6, back inside at 7, confirmed above at 9; a second range is swept above at 21 and fails. */
const ROWS: Row[] = [
    ...Array.from({ length: 6 }, () => FLAT),
    [100.1, 100.15, 99.7, 99.8],
    [99.8, 100, 99.6, 99.95],
    [99.95, 100.15, 99.92, 100.1],
    [100.1, 100.6, 100.05, 100.5],
    [100.5, 101, 100.4, 100.9],
    [100.9, 101.3, 100.8, 101.1],
    [101.1, 101.15, 100, 100.1],
    ...Array.from({ length: 8 }, () => HIGH_FLAT),
    [101.1, 101.5, 101, 101.4],
    ...Array.from({ length: 5 }, (): Row => [101.4, 101.5, 101.3, 101.4]),
];
const SERIES: OHLCV[] = ROWS.map(([open, high, low, close], index) => ({
    time: Date.parse('2024-01-02T14:00:00Z') + index * MINUTE,
    open,
    high,
    low,
    close,
    volume: 1,
}));
const TIMES = SERIES.map((bar) => bar.time);
const OPTS = { accLength: 5, maxRangeAtr: 1.5, atrLength: 3, maxSweepDepth: 1.5, maxReversalBars: 3, maxDistributionBars: 10 };

const VIEW = {
    maxCycles: 10,
    showFailed: false,
    showSweep: true,
    accColor: '#888888',
    manColor: '#e0b400',
    bullColor: '#00aa88',
    bearColor: '#ee3344',
    sweepColor: '#ee3344',
    textColor: '#ffffff',
};

interface Sink {
    alerts: EngineAlert[];
    outputs: NativeIndicatorOutput[];
}

function sink(): Sink {
    return { alerts: [], outputs: [] };
}

function context(bars: () => readonly OHLCV[], into: Sink): NativeIndicatorContext {
    return {
        symbol: 'NQ',
        timeframe: '1',
        live: true,
        bars,
        data: {} as DataControl,
        emit: (out) => into.outputs.push(out),
        emitAlert: (alert) => into.alerts.push(alert),
        pushData: () => undefined,
        setStatus: () => undefined,
    };
}

describe('AMD Fable native indicator', () => {
    const cycles = detectAmdFable(SERIES, OPTS);

    it('boxes the three phases of a confirmed cycle and marks the swept edge', () => {
        const out = buildAmdFableOutput(cycles.slice(0, 1), TIMES, VIEW);
        const box = (prefix: string) => out.boxes!.find((b) => b.id.startsWith(prefix));

        expect(out.boxes).toHaveLength(3);
        expect(box('amdf_acc_')).toMatchObject({ left: TIMES[0], right: TIMES[5], top: 100.2, bottom: 99.9 });
        // From the sweeping bar to the close back inside, between the swept edge and the furthest price.
        expect(box('amdf_man_')).toMatchObject({ left: TIMES[6], right: TIMES[7], top: 99.9, bottom: 99.6 });
        // From the return to the bar that set the extreme, measured from the swept edge; up is bullish.
        expect(box('amdf_dist_')).toMatchObject({
            left: TIMES[7], right: TIMES[11], top: 101.3, bottom: 99.9, bgColor: 'rgba(0,170,136,0.2)',
        });

        expect(out.lines).toEqual([expect.objectContaining({ x1: TIMES[5], x2: TIMES[12], y1: 99.9, y2: 99.9 })]);
        // Each phase is named outside its box: the range away from the sweep, the others past their extreme.
        expect(out.labels).toEqual([
            expect.objectContaining({ text: 'Accumulation', x: TIMES[2], y: 100.2, style: 'label_down', noFill: true }),
            expect.objectContaining({ text: 'Manipulation', x: TIMES[6], y: 99.6, style: 'label_up', noFill: true }),
            expect.objectContaining({ text: 'Sweep', x: TIMES[12], y: 99.9, style: 'label_left' }),
            expect.objectContaining({ text: 'Distribution', x: TIMES[9], y: 101.3, style: 'label_down', noFill: true }),
        ]);
    });

    it('draws no distribution until it is confirmed', () => {
        const early = SERIES.slice(0, 9);
        const out = buildAmdFableOutput(detectAmdFable(early, OPTS), early.map((bar) => bar.time), VIEW);
        expect(out.boxes!.map((b) => b.id.split('_')[1])).toEqual(['acc', 'man']);
        expect(out.labels!.map((l) => l.text)).toEqual(['Accumulation', 'Manipulation', 'Sweep']);
    });

    it('hides failed cycles unless asked, keeps the range in progress, and limits the count', () => {
        const texts = (view: typeof VIEW) => buildAmdFableOutput(cycles, TIMES, view).boxes!.map((b) => b.id.split('_')[1]);

        expect(cycles.map((c) => c.outcome)).toEqual(['completed', 'failed', 'accumulating']);
        expect(texts(VIEW)).toEqual(['acc', 'man', 'dist', 'acc']);
        expect(texts({ ...VIEW, showFailed: true })).toEqual(['acc', 'man', 'dist', 'acc', 'man', 'acc']);
        expect(texts({ ...VIEW, maxCycles: 1 })).toEqual(['acc']);

        const noSweep = buildAmdFableOutput(cycles, TIMES, { ...VIEW, showSweep: false });
        expect(noSweep.lines).toEqual([]);
        expect(noSweep.labels!.map((l) => l.text)).not.toContain('Sweep');
    });

    it('colours a downward distribution bearish', () => {
        const mirrored = SERIES.map((bar) => ({ ...bar, open: 200 - bar.open, high: 200 - bar.low, low: 200 - bar.high, close: 200 - bar.close }));
        const [cycle] = detectAmdFable(mirrored, OPTS);
        expect(cycle!.manipulation!.side).toBe('above');
        const out = buildAmdFableOutput([cycle!], TIMES, VIEW);
        expect(out.boxes!.find((b) => b.id.startsWith('amdf_dist_'))).toMatchObject({ bgColor: 'rgba(238,51,68,0.2)' });
        // Mirrored: the range is named below, the sweep above it, the move below its low.
        expect(out.labels!.filter((l) => l.noFill).map((l) => l.style)).toEqual(['label_up', 'label_down', 'label_up']);
    });

    it('computes and emits through the descriptor, and follows a settings change', () => {
        const into = sink();
        const indicator = amdFableDescriptor.create();
        indicator.start(context(() => SERIES, into), OPTS);
        expect(into.outputs[into.outputs.length - 1]!.boxes!.map((b) => b.id.split('_')[1])).toEqual(['acc', 'man', 'dist', 'acc']);
        indicator.setInputs({ ...OPTS, showFailed: true });
        expect(into.outputs[into.outputs.length - 1]!.boxes).toHaveLength(6);
    });

    it('alerts on the sweep and on the confirmation once their bars have closed, never for history', () => {
        const into = sink();

        const loaded = amdFableDescriptor.create();
        loaded.start(context(() => SERIES, into), OPTS);
        loaded.onBars();
        expect(into.alerts).toEqual([]);

        let visible = SERIES.slice(0, 7); // the sweeping bar is still forming
        const live = amdFableDescriptor.create();
        live.start(context(() => visible, into), OPTS);
        live.onBars();
        expect(into.alerts).toEqual([]);

        visible = SERIES.slice(0, 8);
        live.onBars();
        live.onBars();
        expect(into.alerts).toEqual([expect.objectContaining({ title: 'Manipulation below', time: TIMES[6], barIndex: 6 })]);

        visible = SERIES.slice(0, 10); // the confirming bar is still forming
        live.onBars();
        expect(into.alerts).toHaveLength(1);
        visible = SERIES.slice(0, 11);
        live.onBars();
        expect(into.alerts).toHaveLength(2);
        expect(into.alerts[1]).toMatchObject({ title: 'Distribution up', time: TIMES[9], barIndex: 9 });

        const quiet = sink();
        let rows = SERIES.slice(0, 7);
        const muted = amdFableDescriptor.create();
        muted.start(context(() => rows, quiet), { ...OPTS, alertManipulation: false, alertDistribution: false });
        rows = SERIES.slice(0, 11);
        muted.onBars();
        expect(quiet.alerts).toEqual([]);
    });

    it('registers as a price overlay whose settings match its defaults', () => {
        registerAmdFable();
        expect(getNativeIndicator('amd-fable')).toBe(amdFableDescriptor);
        expect(amdFableDescriptor).toMatchObject({ type: 'amd-fable', title: 'AMD Fable', paneHint: 'price', overlay: true });
        const schema = amdFableDescriptor.inputsSchema();
        const defaults = amdFableDescriptor.defaultInputs();
        expect(schema.map((input) => input.key).sort()).toEqual(Object.keys(defaults).sort());
        for (const input of schema) expect(input.defval).toBe(defaults[input.key]);
    });
});
