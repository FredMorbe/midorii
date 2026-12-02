import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataControl } from '../src/core/DataControl';
import type { OHLCV } from '../src/core/model/ohlcv';
import type { NativeIndicatorContext, NativeIndicatorOutput } from '../src/core/native-indicators';
import {
    buildKronosOutput,
    kronosDescriptor,
    KRONOS_SETTLE_MS,
} from '../app/renderer/forecast/kronosIndicator';
import type { KronosForecastRequest, KronosForecastResult } from '../app/renderer/forecast/kronosTypes';

const MINUTE = 60_000;
const START = Date.parse('2024-01-02T14:00:00Z');

function series(count: number): OHLCV[] {
    return Array.from({ length: count }, (_, index) => ({
        time: START + index * MINUTE, open: 100, high: 101, low: 99, close: 100 + index, volume: 5,
    }));
}

const VIEW = {
    display: 'Paths' as const, pathOpacity: 0.25, heatRows: 5, heatOpacity: 0.8, heatColor: '#ff9800', upColor: '#00aa88', downColor: '#ee3344', medianColor: '#e0b400', textColor: '#ffffff',
};

function result(request: KronosForecastRequest, closes: number[][]): KronosForecastResult {
    const last = request.bars[request.bars.length - 1]![0]!;
    return {
        device: 'cpu',
        model: request.model,
        times: Array.from({ length: closes[0]!.length }, (_, index) => last + request.stepMs * (index + 1)),
        closes,
        seconds: 0.1,
    };
}

interface Sink {
    outputs: NativeIndicatorOutput[];
    statuses: string[];
}

function context(bars: () => readonly OHLCV[], into: Sink): NativeIndicatorContext {
    return {
        symbol: 'NQ',
        timeframe: '1',
        live: true,
        bars,
        data: {} as DataControl,
        emit: (out) => into.outputs.push(out),
        pushData: () => undefined,
        setStatus: (status) => into.statuses.push(status),
    };
}

describe('Kronos forecast output', () => {
    const shown = {
        anchorTime: START,
        anchorPrice: 100,
        result: {
            device: 'cuda', model: 'mini', seconds: 1,
            times: [START + MINUTE, START + 2 * MINUTE],
            closes: [[101, 103], [99, 98], [100.5, 102]],
        },
    };

    it('draws every path from the anchor bar into the future, colored by where it ends', () => {
        const out = buildKronosOutput(shown, VIEW);
        const paths = out.polylines!.filter((line) => line.id.startsWith('kronos_path_'));

        expect(paths).toHaveLength(3);
        expect(paths[0]!.points).toEqual([
            { xloc: 'bar_time', x: START, price: 100 },
            { xloc: 'bar_time', x: START + MINUTE, price: 101 },
            { xloc: 'bar_time', x: START + 2 * MINUTE, price: 103 },
        ]);
        expect(paths[0]!.lineColor).toBe('rgba(0,170,136,0.25)');
        expect(paths[1]!.lineColor).toBe('rgba(238,51,68,0.25)');
    });

    it('draws the per-bar median and states the split and the device', () => {
        const out = buildKronosOutput(shown, VIEW);
        const medianLine = out.polylines!.find((line) => line.id === 'kronos_median')!;

        expect(medianLine.points.map((point) => point.price)).toEqual([100, 100.5, 102]);
        expect(medianLine.lineWidth).toBe(2);
        expect(out.labels![0]).toMatchObject({
            x: START + 2 * MINUTE, y: 102, text: 'Kronos mini · cuda\nUp 67% · Down 33%',
        });
    });

    it('keeps the median and the summary when the paths are hidden', () => {
        const out = buildKronosOutput(shown, { ...VIEW, display: 'Median only' });

        expect(out.polylines!.map((line) => line.id)).toEqual(['kronos_median']);
        expect(out.labels).toHaveLength(1);
        expect(out.boxes).toEqual([]);
    });

    it('shades each price band of each forecast bar by the share of paths in it', () => {
        const out = buildKronosOutput(shown, { ...VIEW, display: 'Heatmap' });
        const cell = (id: string) => out.boxes!.find((box) => box.id === id);

        // Prices run from 98 to 103: five bands of one. No path is drawn on its own.
        expect(out.polylines!.map((line) => line.id)).toEqual(['kronos_median']);
        expect(out.boxes).toHaveLength(5);
        // First bar: 99 alone, half as full as the fullest cell; one bar wide around its time.
        expect(cell('kronos_heat_0_1')).toMatchObject({
            left: START + MINUTE / 2, right: START + 1.5 * MINUTE, bottom: 99, top: 100, bgColor: 'rgba(255,152,0,0.566)',
        });
        expect(cell('kronos_heat_0_2')).toMatchObject({ bottom: 100, top: 101 });
        expect(cell('kronos_heat_0_3')).toMatchObject({ bottom: 101, top: 102 });
        // Second bar: 98 alone at the bottom; 102 and 103 share the top band, the highest price included.
        expect(cell('kronos_heat_1_0')).toMatchObject({ bottom: 98, top: 99 });
        expect(cell('kronos_heat_1_4')).toMatchObject({ left: START + 1.5 * MINUTE, right: START + 2.5 * MINUTE, bottom: 102, top: 103, bgColor: 'rgba(255,152,0,0.8)' });
    });

    it('scales every cell against the fullest one, by the square root of its share', () => {
        const dense = { ...shown, result: { ...shown.result, closes: [[100, 100], [100, 100], [100, 100], [104, 100]] } };
        const out = buildKronosOutput(dense, { ...VIEW, display: 'Heatmap', heatRows: 4 });
        const alpha = (id: string) => out.boxes!.find((box) => box.id === id)!.bgColor;

        expect(alpha('kronos_heat_1_0')).toBe('rgba(255,152,0,0.8)');
        expect(alpha('kronos_heat_0_0')).toBe('rgba(255,152,0,0.693)');
        expect(alpha('kronos_heat_0_3')).toBe('rgba(255,152,0,0.4)');
    });

    it('gives paths that all agree one band instead of dividing by zero', () => {
        const same = { ...shown, result: { ...shown.result, closes: [[100, 100], [100, 100]] } };
        const out = buildKronosOutput(same, { ...VIEW, display: 'Heatmap' });

        expect(out.boxes).toHaveLength(2);
        expect(out.boxes![0]!.top).toBeGreaterThan(out.boxes![0]!.bottom);
    });
});

describe('Kronos forecast indicator', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    function setup(reply: (request: KronosForecastRequest) => Promise<KronosForecastResult>) {
        const requests: KronosForecastRequest[] = [];
        const forecast = (request: KronosForecastRequest) => {
            requests.push(request);
            return reply(request);
        };
        const into: Sink = { outputs: [], statuses: [] };
        let bars = series(50);
        const indicator = kronosDescriptor(forecast).create();
        const inputs = { ...kronosDescriptor(forecast).defaultInputs(), horizon: 2, paths: 1 };
        indicator.start(context(() => bars, into), inputs);
        return { indicator, into, requests, setBars: (next: OHLCV[]) => { bars = next; }, inputs };
    }

    it('forecasts from the closed bars only, once the last closed bar has settled', async () => {
        const { into, requests } = setup((request) => Promise.resolve(result(request, [[60, 61]])));

        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS - 1);
        expect(requests).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);

        expect(requests).toHaveLength(1);
        // 50 bars loaded: the forming one is left out, and the request ends on the bar before it.
        expect(requests[0]!.bars).toHaveLength(49);
        expect(requests[0]!.bars[48]).toEqual([START + 48 * MINUTE, 100, 101, 99, 148, 5]);
        expect(requests[0]!.stepMs).toBe(MINUTE);
        const last = into.outputs[into.outputs.length - 1]!;
        expect(last.polylines!.find((line) => line.id === 'kronos_median')!.points[0]).toEqual(
            { xloc: 'bar_time', x: START + 48 * MINUTE, price: 148 },
        );
        expect(into.statuses).toEqual(['loading', 'idle']);
    });

    it('does not ask again for ticks on the forming bar, and asks once per newly closed bar', async () => {
        const { indicator, requests, setBars } = setup((request) => Promise.resolve(result(request, [[60, 61]])));
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);

        const ticking = series(50);
        ticking[49] = { ...ticking[49]!, close: 999 };
        setBars(ticking);
        indicator.onBars();
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS * 2);
        expect(requests).toHaveLength(1);

        setBars(series(51));
        indicator.onBars();
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);
        expect(requests).toHaveLength(2);
        expect(requests[1]!.bars[requests[1]!.bars.length - 1]![0]).toBe(START + 49 * MINUTE);
    });

    it('skips bars that close faster than a forecast could be shown', async () => {
        const { indicator, requests, setBars } = setup((request) => Promise.resolve(result(request, [[60, 61]])));

        for (let count = 51; count <= 60; count += 1) {
            await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS / 2);
            setBars(series(count));
            indicator.onBars();
        }
        expect(requests).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);
        expect(requests).toHaveLength(1);
        expect(requests[0]!.bars[requests[0]!.bars.length - 1]![0]).toBe(START + 58 * MINUTE);
    });

    it('says a failure on the chart instead of drawing nothing', async () => {
        const { into } = setup(() => Promise.reject(new Error('Kronos is not installed. Run "npm run kronos:setup" and try again.')));
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);

        const last = into.outputs[into.outputs.length - 1]!;
        expect(last.polylines).toEqual([]);
        expect(last.labels![0]!.text).toBe('Kronos: Kronos is not installed. Run "npm run kronos:setup" and try again.');
        expect(into.statuses).toEqual(['loading', 'idle']);
    });

    it('drops a reply that arrives after the indicator was stopped', async () => {
        let release: (value: KronosForecastResult) => void = () => undefined;
        let asked: KronosForecastRequest | null = null;
        const { indicator, into } = setup((request) => {
            asked = request;
            return new Promise((resolve) => { release = resolve; });
        });
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);
        const before = into.outputs.length;

        indicator.stop();
        release(result(asked!, [[60, 61]]));
        await vi.advanceTimersByTimeAsync(0);

        expect(into.outputs).toHaveLength(before);
    });

    it('reads no more context than the chosen model allows', async () => {
        const requests: KronosForecastRequest[] = [];
        const forecast = (request: KronosForecastRequest) => {
            requests.push(request);
            return Promise.resolve(result(request, [[60, 61]]));
        };
        const into: Sink = { outputs: [], statuses: [] };
        const bars = series(900);
        const descriptor = kronosDescriptor(forecast);
        descriptor.create().start(context(() => bars, into), { ...descriptor.defaultInputs(), model: 'small', lookback: 2048 });
        await vi.advanceTimersByTimeAsync(KRONOS_SETTLE_MS);

        expect(requests[0]!.bars).toHaveLength(512);
    });
});
