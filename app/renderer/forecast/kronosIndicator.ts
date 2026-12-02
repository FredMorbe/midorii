import { registerNativeIndicator } from '../../../src/plugin';
import type { NativeIndicator, NativeIndicatorContext, NativeIndicatorDescriptor, NativeIndicatorOutput } from '../../../src/plugin';
import { withAlpha } from '../../../src/core/color';
import type { DrawingBox, DrawingLabel, DrawingPolyline } from '../../../src/core/model/drawings';
import type { InputSchema, InputValue } from '../../../src/core/model/inputs';
import type { OHLCV } from '../../../src/core/model/ohlcv';
import { BEARISH, BULLISH, HIGHLIGHT, WARNING } from '../../../src/core/palette';
import { KRONOS_CONTEXT, type KronosForecast, type KronosForecastResult, type KronosModel } from './kronosTypes';

/** Sampled Kronos price paths, drawn past the last closed bar. */

export const KRONOS_INDICATOR_TYPE = 'kronos-forecast';

/**
 * How long the last closed bar must stay the last one before a forecast is asked for. A
 * replay running at speed, or history still loading, closes bars faster than this, so no
 * forecast is computed for bars that are gone again before it could be shown.
 */
export const KRONOS_SETTLE_MS = 800;

const MODELS: readonly KronosModel[] = ['mini', 'small', 'base'];

/** How the sampled paths are shown. The median and the summary are drawn in every mode. */
const DISPLAYS = ['Paths', 'Heatmap', 'Median only'] as const;
export type KronosDisplay = (typeof DISPLAYS)[number];

const DEFAULTS = {
    model: 'mini',
    paths: 30,
    horizon: 30,
    lookback: 400,
    display: 'Paths',
    pathOpacity: 0.25,
    heatRows: 40,
    heatOpacity: 0.8,
    heatColor: WARNING,
    upColor: BULLISH,
    downColor: BEARISH,
    medianColor: HIGHLIGHT,
    textColor: '#ffffff',
} as const;

function num(value: InputValue | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function bool(value: InputValue | undefined, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

function color(value: InputValue | undefined, fallback: string): string {
    return typeof value === 'string' && value !== '' ? value : fallback;
}

function model(value: InputValue | undefined): KronosModel {
    return MODELS.includes(value as KronosModel) ? (value as KronosModel) : DEFAULTS.model;
}

function display(value: InputValue | undefined): KronosDisplay {
    return DISPLAYS.includes(value as KronosDisplay) ? (value as KronosDisplay) : DEFAULTS.display;
}

function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export interface KronosViewOptions {
    display: KronosDisplay;
    pathOpacity: number;
    /** Price bands the heatmap sorts the paths into. */
    heatRows: number;
    /** Opacity of the fullest heatmap cell; the others scale down from it. */
    heatOpacity: number;
    heatColor: string;
    upColor: string;
    downColor: string;
    medianColor: string;
    textColor: string;
}

/** A forecast and the bar it starts from. */
export interface KronosShown {
    anchorTime: number;
    anchorPrice: number;
    result: KronosForecastResult;
}

function path(id: string, shown: KronosShown, closes: readonly number[], ink: string, width: number): DrawingPolyline {
    return {
        id,
        paneId: 'price',
        points: [
            { xloc: 'bar_time', x: shown.anchorTime, price: shown.anchorPrice },
            ...closes.map((price, index) => ({ xloc: 'bar_time' as const, x: shown.result.times[index]!, price })),
        ],
        curved: false,
        closed: false,
        lineColor: ink,
        lineWidth: width,
        lineStyle: 'solid',
        arrowLeft: false,
        arrowRight: false,
        overlay: true,
    };
}

function note(id: string, x: number, y: number, text: string, ink: string, textColor: string): DrawingLabel {
    return {
        id,
        paneId: 'price',
        xloc: 'bar_time',
        x,
        y,
        yloc: 'price',
        text,
        style: 'label_left',
        color: ink,
        textColor,
        size: 'small',
        textAlign: 'left',
        fontFamily: 'default',
        overlay: true,
    };
}

/**
 * The paths as a density grid: one column per forecast bar, one row per price band, each
 * cell more opaque the larger its share of the paths. Every cell is scaled against the
 * fullest one in the whole grid, so the near bars, where the paths still agree, read
 * stronger than the far ones, where they have spread out. Opacity follows the square root
 * of the share: scaled linearly, the spread-out far bars fade to nothing beside the first.
 */
function heatmap(shown: KronosShown, view: KronosViewOptions): DrawingBox[] {
    const { times, closes } = shown.result;
    let low = Number.POSITIVE_INFINITY;
    let high = Number.NEGATIVE_INFINITY;
    for (const series of closes) {
        for (const price of series) {
            low = Math.min(low, price);
            high = Math.max(high, price);
        }
    }
    // Paths that all agree leave no range to divide; they share one thin band.
    const flat = !(high > low);
    const rows = flat ? 1 : Math.max(1, Math.round(view.heatRows));
    const height = flat ? Math.max(Math.abs(low) * 1e-4, Number.EPSILON) : (high - low) / rows;
    const counts = times.map(() => new Array<number>(rows).fill(0));
    let peak = 0;
    for (const series of closes) {
        series.forEach((price, column) => {
            const row = Math.min(rows - 1, Math.floor((price - low) / height));
            const count = counts[column]![row]! + 1;
            counts[column]![row] = count;
            peak = Math.max(peak, count);
        });
    }
    const half = (times.length > 1 ? times[1]! - times[0]! : times[0]! - shown.anchorTime) / 2;
    const boxes: DrawingBox[] = [];
    counts.forEach((column, columnIndex) => {
        column.forEach((count, row) => {
            if (count === 0) return;
            boxes.push({
                id: `kronos_heat_${columnIndex}_${row}`,
                paneId: 'price',
                xloc: 'bar_time',
                overlay: true,
                left: times[columnIndex]! - half,
                right: times[columnIndex]! + half,
                top: low + (row + 1) * height,
                bottom: low + row * height,
                extend: 'none',
                bgColor: withAlpha(view.heatColor, Math.round(view.heatOpacity * Math.sqrt(count / peak) * 1000) / 1000),
                borderWidth: 0,
                borderStyle: 'solid',
                textSize: 'small',
                hAlign: 'center',
                vAlign: 'center',
                wrap: false,
                fontFamily: 'default',
                bold: false,
                italic: false,
            });
        });
    });
    return boxes;
}

/** A forecast to renderer-neutral geometry. Exported for a positive visual-model test. */
export function buildKronosOutput(shown: KronosShown, view: KronosViewOptions): NativeIndicatorOutput {
    const { result, anchorPrice } = shown;
    const polylines: DrawingPolyline[] = [];
    const labels: DrawingLabel[] = [];
    const steps = result.times.length;
    if (steps === 0 || result.closes.length === 0) return { polylines, labels, boxes: [] };

    let up = 0;
    let down = 0;
    result.closes.forEach((closes, index) => {
        const end = closes[steps - 1]!;
        if (end > anchorPrice) up += 1;
        else if (end < anchorPrice) down += 1;
        if (view.display !== 'Paths') return;
        const ink = withAlpha(end >= anchorPrice ? view.upColor : view.downColor, view.pathOpacity);
        polylines.push(path(`kronos_path_${index}`, shown, closes, ink, 1));
    });

    const middle = result.times.map((_, step) => median(result.closes.map((closes) => closes[step]!)));
    polylines.push(path('kronos_median', shown, middle, view.medianColor, 2));

    const share = (count: number): string => `${Math.round((count / result.closes.length) * 100)}%`;
    labels.push(note(
        'kronos_summary',
        result.times[steps - 1]!,
        middle[steps - 1]!,
        `Kronos ${result.model} · ${result.device}\nUp ${share(up)} · Down ${share(down)}`,
        view.medianColor,
        view.textColor,
    ));
    // Always present, so a switch away from the heatmap clears its cells.
    const boxes = view.display === 'Heatmap' ? heatmap(shown, view) : [];
    return { polylines, labels, boxes };
}

/** A failed forecast, said on the chart where the forecast would have been. */
export function buildKronosError(time: number, price: number, message: string, textColor: string): NativeIndicatorOutput {
    return { polylines: [], boxes: [], labels: [note('kronos_error', time, price, `Kronos: ${message}`, BEARISH, textColor)] };
}

/** The interval between bars: the median, so a session gap does not stretch the forecast. */
function barStep(bars: readonly OHLCV[]): number {
    const diffs: number[] = [];
    for (let i = Math.max(1, bars.length - 100); i < bars.length; i += 1) {
        const diff = bars[i]!.time - bars[i - 1]!.time;
        if (diff > 0) diffs.push(diff);
    }
    return diffs.length > 0 ? median(diffs) : 0;
}

class KronosIndicator implements NativeIndicator {
    private ctx: NativeIndicatorContext | null = null;
    private inputs: Record<string, InputValue> = { ...DEFAULTS };
    private timer: ReturnType<typeof setTimeout> | null = null;
    /** The request the timer is waiting to send. */
    private scheduledKey: string | null = null;
    /** The request last answered, whether with a forecast or an error. */
    private settledKey: string | null = null;
    private running = false;
    private shown: KronosShown | null = null;
    private error: string | null = null;
    /** Bumped on every (re)start and stop, so a reply for an earlier market is dropped. */
    private generation = 0;

    constructor(private readonly forecast: KronosForecast) {}

    start(ctx: NativeIndicatorContext, inputs: Record<string, InputValue>): void {
        this.ctx = ctx;
        this.inputs = { ...DEFAULTS, ...inputs };
        this.generation += 1;
        this.shown = null;
        this.error = null;
        this.settledKey = null;
        this.emit();
        this.schedule();
    }

    onBars(): void {
        this.schedule();
    }

    onViewport(): void {
        // The forecast starts from the loaded bars, not the viewport.
    }

    setInputs(inputs: Record<string, InputValue>): void {
        this.inputs = { ...DEFAULTS, ...inputs };
        this.emit();
        this.schedule();
    }

    suspend(): void {
        this.cancelTimer();
    }

    resume(): void {
        this.emit();
        this.schedule();
    }

    stop(): void {
        this.cancelTimer();
        this.generation += 1;
        this.ctx = null;
    }

    private cancelTimer(): void {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        this.scheduledKey = null;
    }

    /** The newest bar may still be forming, so the forecast starts from the one before it. */
    private closedBars(): readonly OHLCV[] {
        const bars = this.ctx?.bars() ?? [];
        const limit = KRONOS_CONTEXT[model(this.inputs.model)];
        const lookback = Math.min(Math.max(2, Math.round(num(this.inputs.lookback, DEFAULTS.lookback))), limit);
        return bars.slice(Math.max(0, bars.length - 1 - lookback), bars.length - 1);
    }

    private key(closed: readonly OHLCV[]): string {
        return [
            closed[closed.length - 1]!.time, closed.length, model(this.inputs.model),
            num(this.inputs.paths, DEFAULTS.paths), num(this.inputs.horizon, DEFAULTS.horizon),
        ].join('|');
    }

    private schedule(): void {
        if (!this.ctx) return;
        const closed = this.closedBars();
        if (closed.length < 2) {
            this.cancelTimer();
            return;
        }
        const key = this.key(closed);
        if (key === this.settledKey) {
            this.cancelTimer();
            return;
        }
        if (key === this.scheduledKey) return;
        this.cancelTimer();
        this.scheduledKey = key;
        this.timer = setTimeout(() => {
            this.timer = null;
            this.scheduledKey = null;
            // One request at a time: the one in flight asks again when it returns.
            if (!this.running) void this.run();
        }, KRONOS_SETTLE_MS);
    }

    private async run(): Promise<void> {
        const ctx = this.ctx;
        if (!ctx) return;
        const closed = this.closedBars();
        const stepMs = barStep(closed);
        if (closed.length < 2 || !(stepMs > 0)) return;
        const key = this.key(closed);
        const generation = this.generation;
        const anchor = closed[closed.length - 1]!;
        this.running = true;
        ctx.setStatus('loading');
        let result: KronosForecastResult | null = null;
        let failure: string | null = null;
        try {
            result = await this.forecast({
                model: model(this.inputs.model),
                bars: closed.map((bar) => [bar.time, bar.open, bar.high, bar.low, bar.close, bar.volume ?? 0]),
                horizon: Math.round(num(this.inputs.horizon, DEFAULTS.horizon)),
                paths: Math.round(num(this.inputs.paths, DEFAULTS.paths)),
                stepMs,
            });
        } catch (err) {
            failure = err instanceof Error ? err.message : String(err);
        }
        this.running = false;
        if (generation !== this.generation || this.ctx !== ctx) return;
        ctx.setStatus('idle');
        this.settledKey = key;
        if (result) {
            this.shown = { anchorTime: anchor.time, anchorPrice: anchor.close, result };
            this.error = null;
        } else {
            this.shown = null;
            this.error = failure;
        }
        this.emit();
        // The market may have moved on while this was computing.
        this.schedule();
    }

    private emit(): void {
        if (!this.ctx) return;
        const textColor = color(this.inputs.textColor, DEFAULTS.textColor);
        if (this.error !== null) {
            const bars = this.ctx.bars();
            const last = bars[bars.length - 1];
            this.ctx.emit(last ? buildKronosError(last.time, last.close, this.error, textColor) : { polylines: [], labels: [], boxes: [] });
            return;
        }
        if (!this.shown) {
            this.ctx.emit({ polylines: [], labels: [], boxes: [] });
            return;
        }
        this.ctx.emit(buildKronosOutput(this.shown, {
            display: display(this.inputs.display),
            heatRows: num(this.inputs.heatRows, DEFAULTS.heatRows),
            heatOpacity: num(this.inputs.heatOpacity, DEFAULTS.heatOpacity),
            heatColor: color(this.inputs.heatColor, DEFAULTS.heatColor),
            pathOpacity: num(this.inputs.pathOpacity, DEFAULTS.pathOpacity),
            upColor: color(this.inputs.upColor, DEFAULTS.upColor),
            downColor: color(this.inputs.downColor, DEFAULTS.downColor),
            medianColor: color(this.inputs.medianColor, DEFAULTS.medianColor),
            textColor,
        }));
    }
}

let registered = false;

/** Registers the type once per process (the registry is process-wide). */
export function registerKronosIndicator(forecast: KronosForecast): void {
    if (registered) return;
    registered = true;
    registerNativeIndicator(kronosDescriptor(forecast));
}

/** The type's descriptor. Exported so a test can drive an instance with a fake forecast. */
export function kronosDescriptor(forecast: KronosForecast): NativeIndicatorDescriptor {
    return {
        type: KRONOS_INDICATOR_TYPE,
        title: 'Kronos Forecast',
        shortTitle: 'Kronos',
        paneHint: 'price',
        overlay: true,
        beta: true,
        inputsSchema: (): InputSchema[] => [
            {
                key: 'model', title: 'Model', type: 'string', defval: DEFAULTS.model, options: MODELS, group: 'Forecast',
                tooltip: 'Larger models take longer. On a CPU, mini is the one that keeps up with a one-minute chart.',
            },
            {
                key: 'paths', title: 'Paths', type: 'int', defval: DEFAULTS.paths, min: 1, max: 1000, step: 1, group: 'Forecast',
                tooltip: 'Independent sampled futures. More paths show the spread better and take longer.',
            },
            {
                key: 'horizon', title: 'Horizon (bars)', type: 'int', defval: DEFAULTS.horizon, min: 1, max: 240, step: 1, group: 'Forecast',
            },
            {
                key: 'lookback', title: 'Context (bars)', type: 'int', defval: DEFAULTS.lookback, min: 32, max: 2048, step: 1, group: 'Forecast',
                tooltip: 'Closed bars the model reads. Small and base read at most 512.',
            },
            {
                key: 'display', title: 'Display', type: 'string', defval: DEFAULTS.display, options: DISPLAYS, group: 'Style',
                tooltip: 'Paths draws every sampled path. Heatmap shades each price band by the share of paths '
                    + 'that pass through it, and needs many paths to read well: 100 or more.',
            },
            {
                key: 'heatRows', title: 'Heatmap price bands', type: 'int', defval: DEFAULTS.heatRows,
                min: 5, max: 200, step: 1, group: 'Style', when: { key: 'display', equals: 'Heatmap' },
            },
            {
                key: 'heatOpacity', title: 'Heatmap opacity', type: 'float', defval: DEFAULTS.heatOpacity,
                min: 0.05, max: 1, step: 0.05, group: 'Style', when: { key: 'display', equals: 'Heatmap' },
            },
            {
                key: 'heatColor', title: 'Heatmap', type: 'color', defval: DEFAULTS.heatColor, group: 'Style',
                when: { key: 'display', equals: 'Heatmap' },
            },
            {
                key: 'pathOpacity', title: 'Path opacity', type: 'float', defval: DEFAULTS.pathOpacity,
                min: 0.02, max: 1, step: 0.01, group: 'Style',
            },
            { key: 'upColor', title: 'Paths ending higher', type: 'color', defval: DEFAULTS.upColor, group: 'Style' },
            { key: 'downColor', title: 'Paths ending lower', type: 'color', defval: DEFAULTS.downColor, group: 'Style' },
            { key: 'medianColor', title: 'Median', type: 'color', defval: DEFAULTS.medianColor, group: 'Style' },
            { key: 'textColor', title: 'Text', type: 'color', defval: DEFAULTS.textColor, group: 'Style' },
        ],
        defaultInputs: (): Record<string, InputValue> => ({ ...DEFAULTS }),
        create: (): NativeIndicator => new KronosIndicator(forecast),
    };
}
