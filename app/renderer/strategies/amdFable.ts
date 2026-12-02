import type { OHLCV } from '../../../src/core/model/ohlcv';
import { AMD_FABLE_DEFAULTS, detectAmdFable } from '../../../src/core/analysis/amdFable';
import { AMD_FABLE_INDICATOR_TYPE } from '../../../src/core/native-indicators/amd-fable';
import type { RunnableStrategy } from '../../../shared/engine/backtest';
import { RISK_PARAMS, leverageCap, positionSize } from '../../../shared/strategies/risk.js';
import type { RiskMode } from '../../../shared/strategies/risk.js';
import { cached, detectionCacheKey, type DetectionCache } from './detection';
import type { StrategyParam, StrategyParams, StrategySpec } from './types';

/**
 * AMD Fable as an executable strategy.
 *
 * The chart study follows a cycle to its confirmed distribution and stops there. This file
 * decides the trade: with the distribution, on the close that confirms it, with the stop beyond
 * the manipulation's extreme.
 */

/** The study was measured at one-to-one, so that is where the reward starts. */
const FABLE_RISK_PARAMS: readonly StrategyParam[] = RISK_PARAMS.map((param) => (
    param.key === 'rrr' ? { ...param, default: 1 } : param
));

const MODEL_PARAMS: readonly StrategyParam[] = [
    {
        key: 'accLength',
        label: 'Accumulation length',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.accLength,
        min: 5,
        max: 500,
        step: 1,
        hint: 'Bars that must stay narrow before a range counts as accumulation.',
    },
    {
        key: 'maxRangeAtr',
        label: 'Max range height (ATR)',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.maxRangeAtr,
        min: 0.5,
        max: 20,
        step: 0.25,
        hint: 'The tallest the range may be, as a multiple of ATR.',
    },
    {
        key: 'atrLength',
        label: 'ATR length',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.atrLength,
        min: 1,
        max: 1000,
        step: 1,
        hint: 'The ATR the range height and the minimum gap are measured against.',
    },
    {
        key: 'maxSweepDepth',
        label: 'Max manipulation depth',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.maxSweepDepth,
        min: 0.1,
        max: 10,
        step: 0.1,
        hint: 'In range heights. A breakout that runs further than this past the range is a trend, '
            + 'not a sweep, and nothing is traded.',
    },
    {
        key: 'maxReversalBars',
        label: 'Sweep to entry (bars)',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.maxReversalBars,
        min: 1,
        max: 500,
        step: 1,
        hint: 'A close must pass the opposite edge of the range within this many bars of the sweep.',
    },
    {
        key: 'maxDistributionBars',
        label: 'Max distribution length',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.maxDistributionBars,
        min: 1,
        max: 1000,
        step: 1,
        hint: 'After an entry the next range is looked for once a close returns inside the traded '
            + 'range, or after this many bars. It does not close the trade.',
    },
    {
        key: 'trendLength',
        label: 'Trend filter (EMA length)',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.trendLength,
        min: 0,
        max: 5000,
        step: 1,
        hint: 'Only trade with the trend: the confirming close must be above this EMA for a long, '
            + 'below it for a short. 0 switches the filter off.',
    },
    {
        key: 'requireGap',
        label: 'Require a fair value gap',
        type: 'bool',
        default: AMD_FABLE_DEFAULTS.requireGap,
        hint: 'Only trade once a fair value gap in the trade direction has formed after the sweep.',
    },
    {
        key: 'minGapAtr',
        label: 'Min gap (ATR)',
        type: 'number',
        default: AMD_FABLE_DEFAULTS.minGapAtr,
        min: 0,
        max: 10,
        step: 0.1,
        hint: 'With a required gap only. The gap must be larger than this multiple of ATR; 0 counts every gap.',
    },
];

const DETECTION_KEYS = [
    'accLength', 'maxRangeAtr', 'atrLength', 'maxSweepDepth', 'maxReversalBars', 'maxDistributionBars',
    'trendLength', 'requireGap', 'minGapAtr',
] as const;

/** One confirmed distribution, known from `index` on. */
interface AmdFableSetup {
    direction: 'bull' | 'bear';
    cycleTime: number;
    /** The confirming close, which the size and the target are measured from. */
    entryPrice: number;
    stop: number;
    index: number;
    time: number;
}

function numberOf(params: StrategyParams, key: string): number {
    const value = params[key];
    if (typeof value !== 'number') throw new Error(`amdfable: ${key} must be a number`);
    return value;
}

function stringOf(params: StrategyParams, key: string): string {
    const value = params[key];
    if (typeof value !== 'string') throw new Error(`amdfable: ${key} must be a string`);
    return value;
}

function boolOf(params: StrategyParams, key: string): boolean {
    const value = params[key];
    if (typeof value !== 'boolean') throw new Error(`amdfable: ${key} must be true or false`);
    return value;
}

export const AMD_FABLE_STRATEGY: StrategySpec = {
    id: 'amdfable',
    name: 'AMD Fable',
    description: 'A tight range, a sweep of one edge and a close beyond the other, traded with that '
        + 'close and the stop beyond the sweep.',
    indicator: AMD_FABLE_INDICATOR_TYPE,
    indicatorName: 'AMD Fable',
    timeframe: '1',
    rules: {
        conditions: [
            'The last bars over the accumulation length span at most the chosen multiple of ATR, and '
                + 'begin after the previous range ended.',
            'Price trades beyond one edge of that range — the manipulation — without running further '
                + 'past it than the maximum depth.',
            'A candle then closes beyond the opposite edge within the maximum number of bars from the sweep.',
            'With the trend filter, that close must lie on the trade side of the EMA. With a required '
                + 'gap, a fair value gap in the trade direction, larger than the minimum, must have '
                + 'formed since the sweep.',
            'Only one order or position is active; a setup arriving during one is skipped.',
        ],
        entry: 'With the confirming close — long after a sweep below the range, short after a sweep '
            + 'above it. A market order on that close, filling at the next open.',
        stop: 'At the furthest price the manipulation reached beyond the swept edge, up to the '
            + 'confirming candle.',
        target: 'The distance from the confirming close to the stop multiplied by the reward-to-risk, '
            + 'measured from that close.',
        size: 'Derived from the chosen cash or equity risk divided by the distance from the confirming '
            + 'close to the stop, capped by the leverage ceiling.',
    },
    params: [...FABLE_RISK_PARAMS, ...MODEL_PARAMS],
    detectionKeys: DETECTION_KEYS,

    build(params: StrategyParams, bars: readonly OHLCV[], cache?: DetectionCache): RunnableStrategy<StrategyParams> {
        const rrr = numberOf(params, 'rrr');
        const riskMode = stringOf(params, 'riskMode') as RiskMode;
        const riskValue = numberOf(params, 'riskValue');
        const cap = leverageCap(params);

        const cycles = cached(cache, detectionCacheKey('amdfable', params, DETECTION_KEYS), () => detectAmdFable(bars, {
            accLength: numberOf(params, 'accLength'),
            maxRangeAtr: numberOf(params, 'maxRangeAtr'),
            atrLength: numberOf(params, 'atrLength'),
            maxSweepDepth: numberOf(params, 'maxSweepDepth'),
            maxReversalBars: numberOf(params, 'maxReversalBars'),
            maxDistributionBars: numberOf(params, 'maxDistributionBars'),
            trendLength: numberOf(params, 'trendLength'),
            requireGap: boolOf(params, 'requireGap'),
            minGapAtr: numberOf(params, 'minGapAtr'),
        }));

        const setups: AmdFableSetup[] = [];
        for (const cycle of cycles) {
            const manipulation = cycle.manipulation;
            const distribution = cycle.distribution;
            if (manipulation === null || distribution === null) continue;
            // The manipulation is followed up to the confirming bar and no further, so its
            // extreme is the one known on that close.
            setups.push({
                direction: manipulation.side === 'below' ? 'bull' : 'bear',
                cycleTime: cycle.time,
                entryPrice: bars[distribution.index]!.close,
                stop: manipulation.extreme,
                index: distribution.index,
                time: distribution.time,
            });
        }

        return {
            params,
            events: { setups },

            onBar(ctx) {
                if (!ctx.isFlat || ctx.pendingOrders.length > 0) return;
                const setup = ctx.events<AmdFableSetup>('setups')[0];
                if (!setup) return;
                const long = setup.direction === 'bull';
                const risk = Math.abs(setup.entryPrice - setup.stop);
                const size = positionSize(ctx.equity, setup.entryPrice, setup.stop, riskMode, riskValue, cap);
                if (size == null) return;
                ctx.order({
                    side: long ? 'buy' : 'sell',
                    size,
                    type: 'market',
                    bracket: {
                        stopLoss: setup.stop,
                        takeProfit: long ? setup.entryPrice + risk * rrr : setup.entryPrice - risk * rrr,
                    },
                    tag: `amd-fable:${setup.cycleTime}`,
                });
            },
        };
    },
};
