// Accounting rules of the shared engine that a result is only as good as: which trade a fee
// belongs to, what a reduce-only order may do, where a trail may start from, what the last
// hook of a run is handed, and which values a sweep range really names.
import { describe, expect, it } from 'vitest';
import { Broker, NO_COSTS } from '../shared/engine/broker.js';
import { runBacktest } from '../shared/engine/backtest.js';
import { expandRange } from '../shared/analysis/sweep.js';

const STEP = 5 * 60_000;
const bar = (i, open, high, low, close) => ({ time: i * STEP, open, high, low, close, volume: 1 });
const flat = (i, price) => bar(i, price, price, price, price);

describe('a trailing stop the account arms by itself', () => {
    it('starts from what the trade has seen, not from a close before it was opened', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS, management: { trailAtR: 1, trailR: 1 } });
        broker.processBar(flat(0, 130));
        broker.placeOrder({ side: 'buy', type: 'limit', size: 1, limitPrice: 100, bracket: { stopLoss: 95 } });
        // Fills at 100 and reaches 106: one R in front, so the trail arms five points behind.
        broker.processBar(bar(1, 104, 106, 99, 105));
        expect(broker.position.stopLoss).toBe(101);

        // The next bar never comes back to 101, so the trade is still on.
        broker.processBar(bar(2, 108, 109, 106, 108));
        expect(broker.position).not.toBeNull();
        expect(broker.trades).toHaveLength(0);
    });

    it('does the same for a short', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS, management: { trailAtR: 1, trailR: 1 } });
        broker.processBar(flat(0, 70));
        broker.placeOrder({ side: 'sell', type: 'limit', size: 1, limitPrice: 100, bracket: { stopLoss: 105 } });
        broker.processBar(bar(1, 96, 101, 94, 95));
        expect(broker.position.stopLoss).toBe(99);
    });
});

describe('two exits that both trigger in one bar', () => {
    const long = () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 100));
        broker.placeOrder({ side: 'buy', size: 1 });
        broker.processBar(flat(1, 100));
        return broker;
    };
    const stop = { side: 'sell', type: 'stop', size: 1, stopPrice: 90, reduceOnly: true, tag: 'stop-loss' };
    const target = { side: 'sell', type: 'limit', size: 1, limitPrice: 110, reduceOnly: true, tag: 'take-profit' };

    it('fills the one the open already reached, before one the bar only reached later', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 100));
        broker.submitEntry({ side: 'buy', size: 1, stopLoss: 90, takeProfit: 110 });
        broker.processBar(flat(1, 100));
        // Opens above the target: that is where the trade ends, whatever the bar does after.
        broker.processBar(bar(2, 120, 125, 80, 100));
        expect(broker.trades[0]).toMatchObject({ exitPrice: 120, pnl: 20 });
    });

    it('fills a market close at the open, before a stop the bar reached later', () => {
        const broker = long();
        broker.placeOrder(stop);
        broker.closePosition('session');
        broker.processBar(bar(2, 105, 110, 85, 100));
        expect(broker.trades[0]).toMatchObject({ exitPrice: 105, pnl: 5 });
    });

    it('still takes the worse one when neither was reached at the open', () => {
        const broker = long();
        broker.placeOrder(target);
        broker.placeOrder(stop);
        broker.processBar(bar(2, 100, 112, 88, 100));
        expect(broker.trades[0]).toMatchObject({ exitPrice: 90, pnl: -10 });
    });

    it('takes the worse one inside a single fine bar too, whichever was placed first', () => {
        for (const specs of [[stop, target], [target, stop]]) {
            const broker = long();
            for (const spec of specs) broker.placeOrder(spec);
            const parent = bar(2, 100, 112, 88, 100);
            broker.processBar(parent, [{ ...parent }]);
            expect(broker.trades[0]).toMatchObject({ exitPrice: 90, pnl: -10 });
        }
    });
});

describe('what a reduce-only order may do', () => {
    it('never adds to the position it is on the same side as', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 100));
        broker.placeOrder({ side: 'buy', size: 1 });
        broker.processBar(flat(1, 100));
        const stray = broker.placeOrder({ side: 'buy', size: 1, reduceOnly: true });
        broker.processBar(flat(2, 100));
        expect(broker.position.size).toBe(1);
        expect(stray.status).toBe('cancelled');
        expect(broker.fills).toHaveLength(1);
    });

    it('still closes the position it faces', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 100));
        broker.placeOrder({ side: 'buy', size: 1 });
        broker.processBar(flat(1, 100));
        broker.placeOrder({ side: 'sell', size: 1, reduceOnly: true });
        broker.processBar(flat(2, 100));
        expect(broker.position).toBeNull();
    });
});

describe('which trade a fee belongs to', () => {
    const perUnit = { feeRate: 0, feePerUnit: 1, spreadPct: 0, slippagePct: 0 };

    it('splits a reversing fill between the trade it closes and the one it opens', () => {
        const broker = new Broker({ balance: 10_000, costs: perUnit });
        broker.processBar(flat(0, 100));
        broker.placeOrder({ side: 'buy', size: 1 });
        broker.processBar(flat(1, 100));
        broker.placeOrder({ side: 'sell', size: 2 });
        broker.processBar(flat(2, 102));
        broker.placeOrder({ side: 'buy', size: 1 });
        broker.processBar(flat(3, 100));

        // Each trade made two points and paid one unit in and one unit out.
        expect(broker.trades.map((t) => t.fees)).toEqual([2, 2]);
        expect(broker.trades.map((t) => t.netPnl)).toEqual([0, 0]);
        expect(broker.balance + 0).toBe(10_000);
    });

    it('charges a partial close its own share of what it cost to get in', () => {
        const broker = new Broker({ balance: 10_000, costs: perUnit });
        broker.processBar(flat(0, 100));
        broker.placeOrder({ side: 'buy', size: 4 });
        broker.processBar(flat(1, 100));
        broker.placeOrder({ side: 'sell', size: 1, reduceOnly: true });
        broker.processBar(flat(2, 100));
        broker.placeOrder({ side: 'sell', size: 3, reduceOnly: true });
        broker.processBar(flat(3, 100));

        // One unit in and one out for the quarter; three in and three out for the rest.
        expect(broker.trades.map((t) => t.fees)).toEqual([2, 6]);
        expect(broker.trades.reduce((sum, t) => sum + t.fees, 0)).toBe(8);
    });
});

describe('minutes that do not cover their bar', () => {
    const bars = [flat(0, 100), bar(1, 100, 120, 80, 100), flat(2, 100)];
    const strategy = { onBar(ctx) { if (ctx.index === 0) ctx.buy({ size: 1, stopLoss: 90, takeProfit: 110 }); } };

    it('do not hide a stop the bar itself reached', () => {
        // One minute of the five, and it never left 100–105.
        const baseBars = [{ time: STEP, open: 100, high: 105, low: 100, close: 100, volume: 1 }];
        const result = runBacktest({ bars, baseBars, stepMs: STEP, broker: { balance: 10_000, costs: NO_COSTS }, strategy });
        expect(result.trades).toHaveLength(1);
        expect(result.trades[0]).toMatchObject({ exitPrice: 90 });
        expect(result.uncoveredBars).toBe(1);
        expect(result.resolution).toBe('pessimistic');
    });

    it('are still used where they do cover it', () => {
        const minute = (k, open, high, low, close) => ({ time: STEP + k * 60_000, open, high, low, close, volume: 1 });
        // The target is reached in the second minute, the stop only in the fourth.
        const baseBars = [minute(0, 100, 101, 99, 100), minute(1, 100, 120, 100, 115), minute(2, 115, 116, 100, 100), minute(3, 100, 100, 80, 85), minute(4, 85, 100, 85, 100)];
        const result = runBacktest({ bars, baseBars, stepMs: STEP, broker: { balance: 10_000, costs: NO_COSTS }, strategy });
        expect(result.trades[0]).toMatchObject({ exitPrice: 110 });
        expect(result.uncoveredBars).toBe(0);
        expect(result.resolution).toBe('intrabar');
    });
});

describe('the last hook of a run', () => {
    it('is handed the last bar that traded', () => {
        let seen = null;
        runBacktest({
            bars: [flat(0, 1), flat(1, 1), flat(2, 1)], stepMs: STEP,
            broker: { balance: 100, costs: NO_COSTS },
            strategy: { onBar() {}, onFinish(ctx) { seen = { index: ctx.index, time: ctx.time, close: ctx.bar.close }; } },
        });
        expect(seen).toEqual({ index: 2, time: 2 * STEP, close: 1 });
    });
});

describe('the values a sweep range names', () => {
    it('keeps the precision of where it starts, and stops at its end', () => {
        expect(expandRange({ from: 0.25, to: 0.65, step: 0.1 })).toEqual([0.25, 0.35, 0.45, 0.55, 0.65]);
    });

    it('keeps steps written with an exponent apart', () => {
        expect(expandRange({ from: 1e-7, to: 3e-7, step: 1e-7 })).toEqual([1e-7, 2e-7, 3e-7]);
    });

    it('still reads the ordinary ranges as before', () => {
        expect(expandRange({ from: 1.2, to: 3, step: 0.1 })).toHaveLength(19);
        expect(expandRange({ from: 4, to: 20, step: 7 })).toEqual([4, 11, 18]);
        expect(expandRange({ from: 5, to: 5, step: 1 })).toEqual([5]);
    });
});

describe('a bracket whose stop trails', () => {
    it('follows the price at the distance the stop was placed from the fill', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 130));
        broker.placeOrder({ side: 'buy', type: 'limit', size: 1, limitPrice: 100, bracket: { stopLoss: 95, trailStop: true } });
        // Fills at 100 on a bar that opened at 104: its high came BEFORE the fill, so the trail
        // does not move on it, and it starts from the fill, not from the 130 the account last saw.
        broker.processBar(bar(1, 104, 104, 99, 102));
        expect(broker.position.stopLoss).toBe(95);
        broker.processBar(bar(2, 102, 110, 101, 109));
        expect(broker.position.stopLoss).toBe(105);
        // And never back.
        broker.processBar(bar(3, 108, 108, 106, 107));
        expect(broker.position.stopLoss).toBe(105);
    });

    it('is refused without a stop to trail', () => {
        const broker = new Broker({ balance: 10_000, costs: NO_COSTS });
        broker.processBar(flat(0, 100));
        expect(() => broker.placeOrder({ side: 'buy', size: 1, bracket: { takeProfit: 110, trailStop: true } })).toThrow(/trail/i);
    });
});

describe('sizes on an instrument with a point value', () => {
    /* A strategy sizes in price units — what one point of price is worth per unit — the way a
     * running bot reads it too. On a contract worth 20 per point, 500 price units is 25 contracts. */
    const sized = (pointValue) => {
        let seen = null;
        const result = runBacktest({
            bars: [flat(0, 100), flat(1, 100), bar(2, 100, 100, 90, 90), flat(3, 90)], stepMs: STEP,
            broker: { balance: 10_000, costs: NO_COSTS, pointValue, sizeStep: 1, minSize: 1 },
            strategy: {
                onBar(ctx) {
                    if (ctx.index === 0) ctx.buy({ size: 500, stopLoss: 99.8 });
                    if (ctx.index === 1) seen = { size: ctx.position?.size ?? null };
                },
            },
        });
        return { result, seen };
    };

    it('sends price units to the account as contracts', () => {
        const { result, seen } = sized(20);
        expect(result.trades[0].size).toBe(25);
        // What the strategy is shown is in its own units again.
        expect(seen).toEqual({ size: 500 });
        // 25 contracts across a 0.20 stop at 20 per point: the 100 the 500 units were sized for.
        expect(result.trades[0].netPnl).toBeCloseTo(-100, 6);
    });

    it('leaves a plain instrument exactly as before', () => {
        expect(sized(1).result.trades[0].size).toBe(500);
    });
});
