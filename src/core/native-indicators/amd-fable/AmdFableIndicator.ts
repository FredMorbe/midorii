import type { DrawingBox, DrawingLabel, DrawingLine } from '../../model/drawings';
import type { InputSchema, InputValue } from '../../model/inputs';
import type { OHLCV } from '../../model/ohlcv';
import { AMD_FABLE_DEFAULTS, detectAmdFable, type AmdFableCycle } from '../../analysis/amdFable';
import { BEARISH, BULLISH, HIGHLIGHT, NEUTRAL } from '../../palette';
import { withAlpha } from '../../color';
import type {
    NativeIndicator,
    NativeIndicatorContext,
    NativeIndicatorDescriptor,
    NativeIndicatorOutput,
} from '../NativeIndicator';
import { registerNativeIndicator } from '../NativeIndicator';

/** AMD Fable on the chart: each cycle's range, its sweep, and the confirmed move away from it. */

export const AMD_FABLE_INDICATOR_TYPE = 'amd-fable';

/** The sweep line reaches this many bars past the manipulation. */
const SWEEP_REACH = 5;

const DEFAULTS = {
    accLength: AMD_FABLE_DEFAULTS.accLength,
    maxRangeAtr: AMD_FABLE_DEFAULTS.maxRangeAtr,
    atrLength: AMD_FABLE_DEFAULTS.atrLength,
    maxSweepDepth: AMD_FABLE_DEFAULTS.maxSweepDepth,
    maxReversalBars: AMD_FABLE_DEFAULTS.maxReversalBars,
    maxDistributionBars: AMD_FABLE_DEFAULTS.maxDistributionBars,
    trendLength: AMD_FABLE_DEFAULTS.trendLength,
    requireGap: AMD_FABLE_DEFAULTS.requireGap,
    minGapAtr: AMD_FABLE_DEFAULTS.minGapAtr,
    maxCycles: 10,
    showFailed: false,
    showSweep: true,
    alertManipulation: true,
    alertDistribution: true,
    accColor: NEUTRAL,
    manColor: HIGHLIGHT,
    bullColor: BULLISH,
    bearColor: BEARISH,
    sweepColor: BEARISH,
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

export interface AmdFableViewOptions {
    maxCycles: number;
    showFailed: boolean;
    showSweep: boolean;
    accColor: string;
    manColor: string;
    bullColor: string;
    bearColor: string;
    sweepColor: string;
    textColor: string;
}

function timeAt(times: readonly number[], index: number): number {
    const last = times.length - 1;
    if (index <= last) return times[index]!;
    const step = times.length > 1 ? times[last]! - times[last - 1]! : 0;
    return times[last]! + (index - last) * step;
}

function area(id: string, left: number, right: number, a: number, b: number, ink: string): DrawingBox {
    return {
        id,
        paneId: 'price',
        xloc: 'bar_time',
        overlay: true,
        left,
        right,
        top: Math.max(a, b),
        bottom: Math.min(a, b),
        extend: 'none',
        bgColor: withAlpha(ink, 0.2),
        borderColor: withAlpha(ink, 0.5),
        borderWidth: 1,
        borderStyle: 'solid',
        textSize: 'small',
        hAlign: 'center',
        vAlign: 'center',
        wrap: false,
        fontFamily: 'default',
        bold: false,
        italic: false,
    };
}

/**
 * A phase name outside its box, on the side given. Box text would be clipped: on a one-minute
 * chart a manipulation is often only a few bars wide.
 */
function caption(id: string, x: number, y: number, text: string, side: 'over' | 'under', textColor: string): DrawingLabel {
    return {
        id,
        paneId: 'price',
        xloc: 'bar_time',
        x,
        y,
        yloc: 'price',
        text,
        style: side === 'over' ? 'label_down' : 'label_up',
        noFill: true,
        textColor,
        size: 'small',
        textAlign: 'center',
        fontFamily: 'default',
        overlay: true,
    };
}

/** Cycles to renderer-neutral geometry. Exported for a positive visual-model test. */
export function buildAmdFableOutput(
    cycles: readonly AmdFableCycle[],
    times: readonly number[],
    view: AmdFableViewOptions,
): NativeIndicatorOutput {
    const boxes: DrawingBox[] = [];
    const lines: DrawingLine[] = [];
    const labels: DrawingLabel[] = [];
    if (times.length === 0) return { boxes, lines, labels };

    const shown = cycles.filter((cycle) => view.showFailed || cycle.outcome !== 'failed');
    for (const cycle of shown.slice(-view.maxCycles)) {
        const key = cycle.time;
        const middle = (from: number, to: number): number => timeAt(times, Math.floor((from + to) / 2));
        boxes.push(area(`amdf_acc_${key}`, cycle.accStartTime, cycle.accEndTime, cycle.top, cycle.bottom, view.accColor));

        const manipulation = cycle.manipulation;
        // The range is named on the side away from the sweep, where the other captions are not.
        const accSide = manipulation?.side === 'above' ? 'under' : 'over';
        labels.push(caption(
            `amdf_acc_${key}_label`, middle(cycle.accStartIndex, cycle.accEndIndex),
            accSide === 'over' ? cycle.top : cycle.bottom, 'Accumulation', accSide, view.textColor,
        ));
        if (manipulation === null) continue;
        const above = manipulation.side === 'above';
        const edge = above ? cycle.top : cycle.bottom;
        // A sweep that returns on its own bar still gets one bar of width.
        const manipulationEnd = Math.max(manipulation.returnIndex ?? manipulation.lastIndex, manipulation.index + 1);
        const manipulationRight = timeAt(times, manipulationEnd);
        boxes.push(area(`amdf_man_${key}`, manipulation.time, manipulationRight, manipulation.extreme, edge, view.manColor));
        labels.push(caption(
            `amdf_man_${key}_label`, middle(manipulation.index, manipulationEnd),
            manipulation.extreme, 'Manipulation', above ? 'over' : 'under', view.textColor,
        ));

        if (view.showSweep) {
            const right = timeAt(times, manipulationEnd + SWEEP_REACH);
            lines.push({
                id: `amdf_sweep_${key}`,
                paneId: 'price',
                xloc: 'bar_time',
                overlay: true,
                x1: cycle.accEndTime,
                y1: edge,
                x2: right,
                y2: edge,
                extend: 'none',
                color: view.sweepColor,
                invisible: false,
                width: 1,
                style: 'solid',
                arrowLeft: false,
                arrowRight: false,
            });
            labels.push({
                id: `amdf_sweep_${key}_label`,
                paneId: 'price',
                xloc: 'bar_time',
                x: right,
                y: edge,
                yloc: 'price',
                text: 'Sweep',
                style: 'label_left',
                color: view.sweepColor,
                textColor: view.textColor,
                size: 'small',
                textAlign: 'center',
                fontFamily: 'default',
                overlay: true,
            });
        }

        const distribution = cycle.distribution;
        if (distribution === null) continue;
        // The box ends on the bar that set the extreme, so it only ever grows.
        const distributionEnd = Math.max(distribution.extremeIndex, distribution.startIndex + 1);
        const ink = above ? view.bearColor : view.bullColor;
        boxes.push(area(`amdf_dist_${key}`, distribution.startTime, timeAt(times, distributionEnd), edge, distribution.extreme, ink));
        labels.push(caption(
            `amdf_dist_${key}_label`, middle(distribution.startIndex, distributionEnd),
            distribution.extreme, 'Distribution', above ? 'under' : 'over', view.textColor,
        ));
    }

    return { boxes, lines, labels };
}

class AmdFableIndicator implements NativeIndicator {
    private ctx: NativeIndicatorContext | null = null;
    private inputs: Record<string, InputValue> = { ...DEFAULTS };
    /** Time of the newest closed bar already looked at for alerts. */
    private lastClosedTime = Number.NEGATIVE_INFINITY;
    private readonly alerted = new Set<string>();

    start(ctx: NativeIndicatorContext, inputs: Record<string, InputValue>): void {
        this.ctx = ctx;
        this.inputs = { ...DEFAULTS, ...inputs };
        this.alerted.clear();
        this.primeAlerts(this.emit());
    }

    onBars(): void {
        const cycles = this.emit();
        if (this.lastClosedTime === Number.NEGATIVE_INFINITY) this.primeAlerts(cycles);
        else this.visit(cycles, true);
    }

    onViewport(): void {
        // Cycles are defined over the loaded bars, not the viewport.
    }

    setInputs(inputs: Record<string, InputValue>): void {
        this.inputs = { ...DEFAULTS, ...inputs };
        this.primeAlerts(this.emit());
    }

    suspend(): void {
        // No timers or external resources.
    }

    resume(): void {
        this.primeAlerts(this.emit());
    }

    stop(): void {
        this.ctx = null;
        this.alerted.clear();
    }

    private emit(): AmdFableCycle[] {
        if (!this.ctx) return [];
        const bars: readonly OHLCV[] = this.ctx.bars();
        const cycles = detectAmdFable(bars, {
            accLength: num(this.inputs.accLength, DEFAULTS.accLength),
            maxRangeAtr: num(this.inputs.maxRangeAtr, DEFAULTS.maxRangeAtr),
            atrLength: num(this.inputs.atrLength, DEFAULTS.atrLength),
            maxSweepDepth: num(this.inputs.maxSweepDepth, DEFAULTS.maxSweepDepth),
            maxReversalBars: num(this.inputs.maxReversalBars, DEFAULTS.maxReversalBars),
            maxDistributionBars: num(this.inputs.maxDistributionBars, DEFAULTS.maxDistributionBars),
            trendLength: num(this.inputs.trendLength, DEFAULTS.trendLength),
            requireGap: bool(this.inputs.requireGap, DEFAULTS.requireGap),
            minGapAtr: num(this.inputs.minGapAtr, DEFAULTS.minGapAtr),
        });
        this.ctx.emit(buildAmdFableOutput(cycles, bars.map((bar) => bar.time), {
            maxCycles: num(this.inputs.maxCycles, DEFAULTS.maxCycles),
            showFailed: bool(this.inputs.showFailed, DEFAULTS.showFailed),
            showSweep: bool(this.inputs.showSweep, DEFAULTS.showSweep),
            accColor: color(this.inputs.accColor, DEFAULTS.accColor),
            manColor: color(this.inputs.manColor, DEFAULTS.manColor),
            bullColor: color(this.inputs.bullColor, DEFAULTS.bullColor),
            bearColor: color(this.inputs.bearColor, DEFAULTS.bearColor),
            sweepColor: color(this.inputs.sweepColor, DEFAULTS.sweepColor),
            textColor: color(this.inputs.textColor, DEFAULTS.textColor),
        }));
        return cycles;
    }

    /**
     * Phase changes alert once their bar has closed. The newest bar may still be forming, so
     * only bars before it count, and only those newer than the last closed bar already seen —
     * older history paged in behind the chart never alerts.
     */
    private visit(cycles: readonly AmdFableCycle[], raise: boolean): void {
        const bars = this.ctx?.bars() ?? [];
        const closed = bars.length - 2;
        const events: Array<{ key: string; index: number; title: string; message: string }> = [];
        for (const cycle of cycles) {
            const manipulation = cycle.manipulation;
            if (manipulation === null) continue;
            if (bool(this.inputs.alertManipulation, DEFAULTS.alertManipulation)) {
                events.push({
                    key: `man:${manipulation.time}`,
                    index: manipulation.index,
                    title: manipulation.side === 'above' ? 'Manipulation above' : 'Manipulation below',
                    message: `Price swept ${manipulation.side} the accumulation range.`,
                });
            }
            const distribution = cycle.distribution;
            if (distribution && bool(this.inputs.alertDistribution, DEFAULTS.alertDistribution)) {
                const direction = manipulation.side === 'above' ? 'below' : 'above';
                events.push({
                    key: `dist:${distribution.time}`,
                    index: distribution.index,
                    title: direction === 'above' ? 'Distribution up' : 'Distribution down',
                    message: `Price closed ${direction} the accumulation range after sweeping the other side.`,
                });
            }
        }
        for (const event of events) {
            if (event.index > closed || this.alerted.has(event.key)) continue;
            const time = bars[event.index]!.time;
            if (raise && time <= this.lastClosedTime) continue;
            this.alerted.add(event.key);
            if (raise) this.ctx?.emitAlert?.({ id: event.key, title: event.title, message: event.message, time, barIndex: event.index });
        }
        if (closed >= 0) this.lastClosedTime = Math.max(this.lastClosedTime, bars[closed]!.time);
    }

    private primeAlerts(cycles: readonly AmdFableCycle[]): void {
        this.lastClosedTime = Number.NEGATIVE_INFINITY;
        this.visit(cycles, false);
    }
}

export const amdFableDescriptor: NativeIndicatorDescriptor = {
    type: AMD_FABLE_INDICATOR_TYPE,
    title: 'AMD Fable',
    shortTitle: 'AMD Fable',
    paneHint: 'price',
    overlay: true,
    multiInstance: true,
    autoscaleDrawings: false,
    inputsSchema: (): InputSchema[] => [
        {
            key: 'accLength', title: 'Accumulation length', type: 'int', defval: DEFAULTS.accLength,
            min: 5, max: 500, step: 1, group: 'AMD',
            tooltip: 'Bars that must stay narrow before a range counts as accumulation.',
        },
        {
            key: 'maxRangeAtr', title: 'Accumulation max height (ATR)', type: 'float', defval: DEFAULTS.maxRangeAtr,
            min: 0.5, max: 20, step: 0.25, group: 'AMD',
            tooltip: 'The tallest the range may be, as a multiple of ATR.',
        },
        {
            key: 'atrLength', title: 'ATR length', type: 'int', defval: DEFAULTS.atrLength,
            min: 1, max: 1000, step: 1, group: 'AMD',
        },
        {
            key: 'maxSweepDepth', title: 'Max manipulation depth (range heights)', type: 'float', defval: DEFAULTS.maxSweepDepth,
            min: 0.1, max: 10, step: 0.1, group: 'AMD',
            tooltip: 'A breakout that runs further than this past the range is a trend, not a sweep, and ends the cycle.',
        },
        {
            key: 'maxReversalBars', title: 'Max bars from sweep to distribution', type: 'int', defval: DEFAULTS.maxReversalBars,
            min: 1, max: 500, step: 1, group: 'AMD',
            tooltip: 'A close must pass the opposite edge of the range within this many bars of the sweep.',
        },
        {
            key: 'maxDistributionBars', title: 'Max distribution length (bars)', type: 'int', defval: DEFAULTS.maxDistributionBars,
            min: 1, max: 1000, step: 1, group: 'AMD',
            tooltip: 'A distribution is followed until a close returns inside the range, or for this many bars.',
        },
        {
            key: 'trendLength', title: 'Trend filter (EMA length, 0 = off)', type: 'int', defval: DEFAULTS.trendLength,
            min: 0, max: 5000, step: 1, group: 'Confirmation',
            tooltip: 'Only confirm a distribution that runs with the trend: the confirming close must be above '
                + 'this EMA for a move up, below it for a move down.',
        },
        {
            key: 'requireGap', title: 'Require a fair value gap', type: 'bool', defval: DEFAULTS.requireGap,
            group: 'Confirmation',
            tooltip: 'Only confirm a distribution once a fair value gap in its direction has formed after the sweep.',
        },
        {
            key: 'minGapAtr', title: 'Min gap (ATR)', type: 'float', defval: DEFAULTS.minGapAtr,
            min: 0, max: 10, step: 0.1, group: 'Confirmation',
            tooltip: 'The required gap must be larger than this multiple of ATR. 0 counts every gap.',
        },
        {
            key: 'maxCycles', title: 'Cycles shown', type: 'int', defval: DEFAULTS.maxCycles,
            min: 1, max: 200, step: 1, group: 'AMD',
        },
        {
            key: 'showFailed', title: 'Show failed cycles', type: 'bool', defval: DEFAULTS.showFailed, group: 'AMD',
            tooltip: 'Also draw ranges whose sweep was never followed by a close beyond the opposite edge.',
        },
        { key: 'showSweep', title: 'Show sweep line', type: 'bool', defval: DEFAULTS.showSweep, group: 'AMD' },
        { key: 'alertManipulation', title: 'Alert on manipulation', type: 'bool', defval: DEFAULTS.alertManipulation, group: 'Alerts' },
        { key: 'alertDistribution', title: 'Alert on distribution', type: 'bool', defval: DEFAULTS.alertDistribution, group: 'Alerts' },
        { key: 'accColor', title: 'Accumulation', type: 'color', defval: DEFAULTS.accColor, group: 'Style' },
        { key: 'manColor', title: 'Manipulation', type: 'color', defval: DEFAULTS.manColor, group: 'Style' },
        { key: 'bullColor', title: 'Distribution up', type: 'color', defval: DEFAULTS.bullColor, group: 'Style' },
        { key: 'bearColor', title: 'Distribution down', type: 'color', defval: DEFAULTS.bearColor, group: 'Style' },
        { key: 'sweepColor', title: 'Sweep line', type: 'color', defval: DEFAULTS.sweepColor, group: 'Style' },
        { key: 'textColor', title: 'Text', type: 'color', defval: DEFAULTS.textColor, group: 'Style' },
    ],
    defaultInputs: (): Record<string, InputValue> => ({ ...DEFAULTS }),
    create: () => new AmdFableIndicator(),
};

/** Register the built-in AMD Fable indicator. Idempotent through the native registry. */
export function registerAmdFable(): void {
    registerNativeIndicator(amdFableDescriptor);
}
