// The stop and target planned on a resting order: carried by the engine, read into the book and
// the chart's state, drawn as lines of their own, taken hold of on the plot — and, on a paper
// account, kept at their distance when the entry is dragged.
//
// A position's levels are a different thing: it has happened, and its lines are drawn in
// replayIndicator as such. These belong to an order that may never fill, so they are dashed,
// carry no zone, and only move where the account can honour the move.
import { describe, it, expect, vi } from 'vitest';
import { Broker } from '../shared/engine/broker.js';
import type { Vela } from '../src';
import { bracketLevelsOf, tradeBook, venueBook } from '../app/renderer/replay/tradeBook';
import {
    buildReplayOutput, orderStopLineId, orderTargetLineId, readLineId, readOrderLevelLineId, readOrderLineId,
    readPreviewLineId, type ReplayVisualState,
} from '../app/renderer/replay/replayIndicator';
import { wirePositionLevels } from '../app/renderer/replay/replayLevels';
import { visualState } from '../app/renderer/trading/visualState';
import { PaperAccount } from '../app/renderer/trading/PaperAccount';
import { DEFAULT_PAPER_SETTINGS, type PaperSettings } from '../app/renderer/trading/paperSettings';

describe('the engine amending a resting order\'s bracket', () => {
    const rest = () => {
        const broker = new Broker({ balance: 10_000 });
        const order = broker.placeOrder({ side: 'buy', type: 'limit', size: 1, limitPrice: 100, bracket: { stopLoss: 90, takeProfit: 120 } });
        return { broker, order };
    };

    it('replaces the bracket the order will carry when it fills', () => {
        const { broker, order } = rest();
        broker.modifyOrder(order.id, { bracket: { stopLoss: 95, takeProfit: 130 } });
        expect(broker.pending[0]!.bracket).toEqual({ stopLoss: 95, takeProfit: 130 });
    });

    it('takes the bracket off with null, and leaves it alone when the patch does not mention it', () => {
        const { broker, order } = rest();
        broker.modifyOrder(order.id, { limitPrice: 99 });
        expect(broker.pending[0]!.bracket).toEqual({ stopLoss: 90, takeProfit: 120 });
        broker.modifyOrder(order.id, { bracket: null });
        expect(broker.pending[0]!.bracket).toBeNull();
    });

    it('refuses a bracket that names a level and an offset for the same leg', () => {
        const { broker, order } = rest();
        expect(() => broker.modifyOrder(order.id, { bracket: { stopLoss: 95, stopDistance: 5 } })).toThrow(/not both/);
        expect(broker.pending[0]!.bracket).toEqual({ stopLoss: 90, takeProfit: 120 });
    });
});

describe('the levels an order will carry, as prices', () => {
    it('passes absolute levels through', () => {
        expect(bracketLevelsOf('buy', 100, { stopLoss: 90, takeProfit: 120 })).toEqual({ stopLoss: 90, takeProfit: 120 });
    });

    it('measures distances from the order\'s own price, the losing way first', () => {
        expect(bracketLevelsOf('buy', 100, { stopDistance: 5, targetDistance: 10 })).toEqual({ stopLoss: 95, takeProfit: 110 });
        expect(bracketLevelsOf('sell', 100, { stopDistance: 5, targetDistance: 10 })).toEqual({ stopLoss: 105, takeProfit: 90 });
    });

    it('states nothing for an order with no bracket, or a distance with no price to measure from', () => {
        expect(bracketLevelsOf('buy', 100, null)).toEqual({ stopLoss: null, takeProfit: null });
        expect(bracketLevelsOf('buy', null, { stopDistance: 5 })).toEqual({ stopLoss: null, takeProfit: null });
    });
});

describe('the book and the chart state read an order\'s levels', () => {
    const resting = () => {
        const broker = new Broker({ balance: 10_000, pointValue: 2 });
        broker.placeOrder({ side: 'buy', type: 'limit', size: 3, limitPrice: 100, bracket: { stopLoss: 90, takeProfit: 120 } });
        broker.placeOrder({ side: 'sell', type: 'limit', size: 1, limitPrice: 200 });
        return broker;
    };

    it('puts the levels on the dock row, and none where there is no bracket', () => {
        const rows = tradeBook(resting() as never).orders;
        expect(rows[0]).toMatchObject({ stopLoss: 90, takeProfit: 120 });
        expect(rows[1]!.stopLoss ?? null).toBeNull();
        expect(rows[1]!.takeProfit ?? null).toBeNull();
    });

    it('passes a venue\'s levels through to the row', () => {
        const rows = venueBook([], [{ id: 1, side: 'buy', price: 100, size: 1, kind: 'limit', stopLoss: 90, takeProfit: 110 }], () => 0).orders;
        expect(rows[0]).toMatchObject({ stopLoss: 90, takeProfit: 110 });
    });

    it('hands the chart each level with what it would be worth at the order\'s size', () => {
        const [withLevels, bare] = visualState(resting(), 100).orders;
        // 3 units × 10 points × 2 a point, each way.
        expect(withLevels).toMatchObject({ stopPrice: 90, targetPrice: 120, stopPnl: -60, targetPnl: 120 });
        expect(bare!.stopPrice ?? null).toBeNull();
        expect(bare!.targetPrice ?? null).toBeNull();
    });

    it('still leaves a position\'s own reduce-only legs out of the orders', () => {
        const broker = new Broker({ balance: 10_000 });
        broker.placeOrder({ side: 'sell', type: 'limit', size: 1, limitPrice: 120, reduceOnly: true });
        expect(visualState(broker, 100).orders).toEqual([]);
    });
});

describe('drawing the levels of a resting order', () => {
    const order = (over: Record<string, unknown> = {}) => ({
        id: 5, side: 'buy' as const, price: 100, tag: 'limit', size: 2,
        stopPrice: 90, targetPrice: 120, stopPnl: -20, targetPnl: 40, ...over,
    });
    const state = (o: Record<string, unknown> = {}): ReplayVisualState => ({ positions: [], orders: [order(o)] });
    const ids = (s: ReplayVisualState) => buildReplayOutput(s, 1_000).priceLines!.map((l) => l.id);

    it('draws a stop and a target line of their own, beside the order\'s line', () => {
        expect(ids(state())).toEqual(['ord_5_lvl', orderStopLineId(5), orderTargetLineId(5)]);
    });

    it('says what each level is worth, in the position levels\' words', () => {
        const lines = buildReplayOutput(state(), 1_000).priceLines!;
        expect(lines.find((l) => l.id === orderStopLineId(5))).toMatchObject({ price: 90, lineStyle: 'dashed' });
        expect(lines.find((l) => l.id === orderStopLineId(5))!.title).toMatch(/^SL\s+−\$20\.00/);
        expect(lines.find((l) => l.id === orderTargetLineId(5))!.title).toMatch(/^TP\s+\+\$40\.00/);
    });

    it('draws nothing extra for an order with no levels', () => {
        expect(ids(state({ stopPrice: null, targetPrice: null }))).toEqual(['ord_5_lvl']);
        expect(ids({ positions: [], orders: [{ id: 6, side: 'buy', price: 1, tag: null }] })).toEqual(['ord_6_lvl']);
    });

    it('lets a level be taken hold of only where the account says it can honour the move', () => {
        const drag = (s: ReplayVisualState) => buildReplayOutput(s, 1_000).priceLines!.find((l) => l.id === orderStopLineId(5))!.draggable;
        expect(drag(state())).toBeFalsy();
        expect(drag(state({ levelsMovable: true }))).toBe(true);
    });

    it('is read back by an address of its own, which no other line answers to', () => {
        expect(readOrderLevelLineId(orderStopLineId(5))).toEqual({ orderId: 5, level: 'stop' });
        expect(readOrderLevelLineId(orderTargetLineId(5))).toEqual({ orderId: 5, level: 'target' });
        for (const id of [orderStopLineId(5), orderTargetLineId(5)]) {
            expect(readOrderLineId(id)).toBeNull();
            expect(readLineId(id)).toBeNull();
            expect(readPreviewLineId(id)).toBeNull();
        }
        expect(readOrderLevelLineId('ord_5_lvl')).toBeNull();
        expect(readOrderLevelLineId('pos_5_sl')).toBeNull();
    });
});

describe('dragging an order\'s level on the plot', () => {
    function wired(over: Record<string, unknown> = {}) {
        const handlers = new Map<string, (e: never) => void>();
        const chart = { on: (event: string, cb: (e: never) => void) => { handlers.set(event, cb); return () => {}; } } as unknown as Vela;
        const controller = {
            price: () => 100, equity: () => 1, positions: () => [], order: () => {}, protect: () => {}, closeOne: () => {},
            refreshVisuals: vi.fn(), protectOrder: vi.fn(), ...over,
        };
        const notify = vi.fn();
        wirePositionLevels({ chart, controller: controller as never, notify });
        const drop = (id: string, price: number) => handlers.get('priceline:moved')!({ id, price } as never);
        return { controller, notify, drop };
    }

    it('re-protects the order through the account, one level at a time', () => {
        const { controller, drop } = wired();
        drop(orderStopLineId(5), 92);
        drop(orderTargetLineId(5), 125);
        expect(controller.protectOrder).toHaveBeenNthCalledWith(1, 5, { stopLoss: 92 });
        expect(controller.protectOrder).toHaveBeenNthCalledWith(2, 5, { takeProfit: 125 });
    });

    it('puts the account\'s refusal in front of the person and redraws from the truth', () => {
        const { controller, notify, drop } = wired({ protectOrder: vi.fn(() => { throw new Error('A stop belongs on the losing side of the entry.'); }) });
        drop(orderStopLineId(5), 110);
        expect(notify).toHaveBeenCalledWith('A stop belongs on the losing side of the entry.', 'error');
        expect(controller.refreshVisuals).toHaveBeenCalled();
    });

    it('says so, rather than doing nothing, when the account cannot', () => {
        const { controller, notify, drop } = wired({ protectOrder: undefined });
        drop(orderStopLineId(5), 92);
        expect(notify).toHaveBeenCalledWith(expect.stringMatching(/cannot change/), 'error');
        expect(controller.refreshVisuals).toHaveBeenCalled();
    });
});

describe('a paper account\'s resting order and its levels', () => {
    const settings: PaperSettings = { ...DEFAULT_PAPER_SETTINGS, balance: 10_000, feeRate: 0, spreadPct: 0, slippagePct: 0 };
    let t = 1_000_000;
    function leg() {
        const account = new PaperAccount({ settings, symbol: 'binance:BTCUSDT' });
        const leg = account.legFor('binance:BTCUSDT');
        t += 60_000;
        leg.onBar({ time: t, open: 100, high: 100, low: 100, close: 100 });
        leg.order({ side: 'buy', type: 'limit', size: 1, limitPrice: 95, bracket: { stopLoss: 90, takeProfit: 110 } });
        return leg;
    }
    const resting = (l: ReturnType<typeof leg>) => l.session.broker.pending.find((o) => !o.reduceOnly)!;

    it('moves both levels with the entry, so the distances stay what was planned', () => {
        const l = leg();
        l.moveOrder(resting(l).id, 97);
        expect(resting(l).limitPrice).toBe(97);
        expect(resting(l).bracket).toEqual({ stopLoss: 92, takeProfit: 112 });
    });

    it('leaves a level that is a distance alone — it already follows the entry', () => {
        const l = leg();
        l.cancelOrder(resting(l).id);
        l.order({ side: 'buy', type: 'limit', size: 1, limitPrice: 95, bracket: { stopDistance: 5, targetDistance: 10 } });
        l.moveOrder(resting(l).id, 97);
        expect(resting(l).bracket).toEqual({ stopDistance: 5, targetDistance: 10 });
    });

    it('re-protects the order, one level at a time, keeping the other', () => {
        const l = leg();
        l.protectOrder(resting(l).id, { stopLoss: 92 });
        expect(resting(l).bracket).toEqual({ stopLoss: 92, takeProfit: 110 });
        l.protectOrder(resting(l).id, { takeProfit: 120 });
        expect(resting(l).bracket).toEqual({ stopLoss: 92, takeProfit: 120 });
    });

    it('turns a bracket given as distances into levels when one of them is dragged', () => {
        const l = leg();
        l.cancelOrder(resting(l).id);
        l.order({ side: 'buy', type: 'limit', size: 1, limitPrice: 95, bracket: { stopDistance: 5, targetDistance: 10 } });
        l.protectOrder(resting(l).id, { stopLoss: 92 });
        expect(resting(l).bracket).toEqual({ stopLoss: 92, takeProfit: 105 });
    });

    it('holds a level to its own side of the entry, in the words a position\'s levels use', () => {
        const l = leg();
        expect(() => l.protectOrder(resting(l).id, { stopLoss: 96 })).toThrow('A stop belongs on the losing side of the entry.');
        expect(() => l.protectOrder(resting(l).id, { takeProfit: 94 })).toThrow('A target belongs on the winning side of the entry.');
        expect(resting(l).bracket).toEqual({ stopLoss: 90, takeProfit: 110 });
    });

    it('refuses an order that is not there any more', () => {
        const l = leg();
        expect(() => l.protectOrder(9_999, { stopLoss: 92 })).toThrow(/no longer working/);
    });

    it('draws the levels as draggable', () => {
        const l = leg();
        const received: string[] = [];
        l.attachIndicator({ setInput: (_k: string, v: string) => received.push(v), setInputs: (o: Record<string, string>) => received.push(...Object.values(o)) } as never);
        const state = JSON.parse(received[received.length - 1]!) as ReplayVisualState;
        expect(state.orders[0]).toMatchObject({ stopPrice: 90, targetPrice: 110, levelsMovable: true });
    });
});
