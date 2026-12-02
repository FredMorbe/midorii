// The live account. Everything here is about the gap between "the app thinks" and "the venue
// says" — a gap a paper account does not have, because there the app IS the venue. The rules
// under test: nothing appears on screen that the venue has not confirmed, a refusal always
// reaches the person who caused it, a size is made acceptable before it is sent, and a lost
// connection is never drawn as a closed position.
// See app/renderer/trading/CapitalController.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { chime } = vi.hoisted(() => ({ chime: vi.fn() }));
vi.mock('../app/renderer/trading/fillChime', () => ({ chime }));

import { flattenAll } from '../app/renderer/trading/propBand';
import { CapitalController } from '../app/renderer/trading/CapitalController';
import type { LiveTradeRecord } from '../app/renderer/trading/CapitalController';
import type {
    MidoriBotCapitalOwnership,
    MidoriCapitalConfirmation,
    MidoriCapitalPosition,
    MidoriCapitalWorkingOrder,
} from '../app/renderer/midori';

/** One open position as GET /positions reports it. */
function venuePosition(over: Partial<MidoriCapitalPosition['position']> = {}, epic = 'EURUSD'): MidoriCapitalPosition {
    return {
        position: {
            dealId: 'deal-1',
            dealReference: 'p_deal-1',
            size: 1000,
            direction: 'BUY',
            level: 1.09241,
            currency: 'USD',
            contractSize: 1,
            createdDateUTC: '2026-09-08T10:00:00',
            stopLevel: null,
            profitLevel: null,
            upl: 1.5,
            ...over,
        },
        market: { epic, instrumentName: 'EUR/USD', marketStatus: 'TRADEABLE', bid: 1.0924, offer: 1.0925 },
    };
}

/** One resting order as GET /workingorders reports it. */
function venueOrder(over: Partial<MidoriCapitalWorkingOrder['workingOrderData']> = {}, epic = 'EURUSD'): MidoriCapitalWorkingOrder {
    return {
        workingOrderData: {
            dealId: 'order-1',
            direction: 'BUY',
            epic,
            orderSize: 1000,
            orderLevel: 1.085,
            orderType: 'LIMIT',
            createdDateUTC: '2026-09-08T10:00:00',
            currencyCode: 'USD',
            ...over,
        },
        marketData: { epic, instrumentName: 'EUR/USD', marketStatus: 'TRADEABLE' },
    };
}

const accepted = (over: Partial<MidoriCapitalConfirmation> = {}): MidoriCapitalConfirmation => ({
    accepted: true, dealId: 'deal-1', dealReference: 'o_1', status: 'OPEN',
    reason: null, level: 1.0925, size: 1000, direction: 'BUY', ...over,
});

const refused = (reason: string): MidoriCapitalConfirmation => ({
    accepted: false, dealId: null, dealReference: 'o_1', status: null,
    reason, level: null, size: null, direction: null,
});

/** The preload bridge, faked, with every call recorded. */
function stubVenue(over: Record<string, unknown> = {}) {
    const calls: Array<{ name: string; arg: unknown }> = [];
    const record = (name: string, result: unknown) => (arg: unknown) => {
        calls.push({ name, arg });
        return typeof result === 'function' ? (result as (a: unknown) => unknown)(arg) : Promise.resolve(result);
    };
    const capital = {
        preferences: () => Promise.resolve({ hedgingMode: true }),
        account: record('account', { accountId: '1', accountName: 'EUR', currency: 'EUR', balance: { balance: 10_000, deposit: 10_000, profitLoss: 25, available: 9_000 } }),
        positions: record('positions', []),
        openPosition: record('openPosition', accepted()),
        amendPosition: record('amendPosition', accepted({ status: 'AMENDED' })),
        closePosition: record('closePosition', accepted({ status: 'CLOSED' })),
        workingOrders: record('workingOrders', []),
        marketInfo: record('marketInfo', {
            instrument: { epic: 'EURUSD', name: 'EUR/USD', type: 'CURRENCIES', currency: 'USD', lotSize: 1 },
            snapshot: { marketStatus: 'TRADEABLE', bid: 1.0924, offer: 1.0926, decimalPlacesFactor: 5, scalingFactor: 1 },
        }),
        createOrder: record('createOrder', accepted()),
        amendOrder: record('amendOrder', accepted({ status: 'AMENDED' })),
        cancelOrder: record('cancelOrder', accepted({ status: 'DELETED' })),
        ...over,
    };
    (globalThis as { window?: unknown }).window = { midori: { capital } };
    return { calls, capital };
}

/** Let the controller's fire-and-forget work finish. */
const settle = async (): Promise<void> => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
};

/** A notify that records, for the messages a late answer produces. */
const notify = () => {
    const fn = vi.fn((_message: string, _kind: 'info' | 'error' | 'success') => {});
    return { fn, messages: (): string[] => fn.mock.calls.map((c) => String(c[0])) };
};

/** A notify for the cases where nothing is expected to be said. */
const noop = (): void => {};

const ownership = (over: Partial<MidoriBotCapitalOwnership> = {}): MidoriBotCapitalOwnership => ({
    initialized: true,
    positionDealIds: [],
    workingOrderDealIds: [],
    uncertain: false,
    ...over,
});

beforeEach(() => {
    delete (globalThis as { window?: unknown }).window;
});

describe('reading the venue back', () => {
    it('reports what the venue holds, not what was pressed', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        // Before asking, it claims nothing — a press has not made a position.
        expect(c.positions()).toEqual([]);
        c.refreshVisuals();
        await settle();
        expect(c.positions()).toHaveLength(1);
        expect(c.positions()[0]!.entryPrice).toBe(1.09241);
    });

    it('signs a short, which the venue expresses as a direction', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({ direction: 'SELL', size: 500 })]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        // The chart reads long/short off the sign; the venue never sends a negative size.
        expect(c.positions()[0]!.size).toBe(-500);
    });

    it('keeps a position\'s number across reconciles', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        const first = c.positions()[0]!.id;
        c.refreshVisuals();
        await settle();
        // A line that changed identity under a drag would re-protect the wrong trade.
        expect(c.positions()[0]!.id).toBe(first);
    });

    it('ignores positions on other instruments', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({}, 'GOLD'), venuePosition({ dealId: 'd2' })]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.positions()).toHaveLength(1);
    });

    it('takes equity from the venue, never from a sum over positions', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        // Cash plus the venue's own open P&L — 10,000 + 25. Not 10,000 + upl.
        expect(c.equity()).toBe(10_025);
        expect(c.available()).toBe(9_000);
    });

    it('keeps the last known state when the venue cannot be reached', async () => {
        let fail = false;
        stubVenue({ positions: () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve([venuePosition()])) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.positions()).toHaveLength(1);

        fail = true;
        c.refreshVisuals();
        await settle();
        // A dropped connection is not a closed position, and drawing it as one is the more
        // alarming lie.
        expect(c.positions()).toHaveLength(1);
    });
});

describe('placing an order', () => {
    it('never turns a reduce-only instruction into a new position', async () => {
        const { calls } = stubVenue({ positions: () => Promise.resolve([venuePosition()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        c.order({ side: 'sell', size: 1000, reduceOnly: true, positionId: c.positions()[0]!.id });
        await settle();
        expect(calls.filter((call) => call.name === 'openPosition')).toHaveLength(0);
        expect(calls.filter((call) => call.name === 'closePosition')).toHaveLength(1);
    });

    it('refuses a partial reduction the venue cannot express safely', async () => {
        const { calls } = stubVenue({ positions: () => Promise.resolve([venuePosition()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(() => c.order({ side: 'sell', size: 500, reduceOnly: true })).toThrow(/reduce|partial/i);
        expect(calls.filter((call) => call.name === 'openPosition')).toHaveLength(0);
    });

    it('sends a market order as a direction and a positive size', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'eurusd', notify: noop });
        c.order({ side: 'sell', size: 1000 });
        await settle();
        const sent = calls.find((x) => x.name === 'openPosition')!.arg as Record<string, unknown>;
        expect(sent).toMatchObject({ epic: 'EURUSD', direction: 'SELL', size: 1000 });
    });

    it('sends protection with the order rather than after it', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', size: 1000, bracket: { stopLoss: 1.09, takeProfit: 1.1 } });
        await settle();
        const sent = calls.find((x) => x.name === 'openPosition')!.arg as Record<string, unknown>;
        // Attaching it afterwards leaves the position unprotected for a whole round trip.
        expect(sent).toMatchObject({ stopLevel: 1.09, profitLevel: 1.1 });
        expect(calls.filter((x) => x.name === 'amendPosition')).toHaveLength(0);
    });

    it('sends a resting order to the book, not to the market', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', type: 'limit', size: 1000, limitPrice: 1.05 });
        await settle();
        // Two different books at the venue, with different endpoints and different ids.
        expect(calls.some((x) => x.name === 'openPosition')).toBe(false);
        expect(calls.find((x) => x.name === 'createOrder')!.arg).toMatchObject({
            epic: 'EURUSD', direction: 'BUY', type: 'LIMIT', level: 1.05, size: 1000,
        });
    });

    it('puts a refusal in front of the person who caused it', async () => {
        const n = notify();
        stubVenue({ openPosition: () => Promise.resolve(refused('INSUFFICIENT_FUNDS')) });
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.order({ side: 'buy', size: 1000 });
        await settle();
        const [message] = n.messages();
        expect(message).toContain('Buying 1000');
        expect(message).toContain('available margin');
        expect(n.fn.mock.calls[0]![1]).toBe('error');
    });

    it('reports a lost verdict as its own thing, not as a refusal', async () => {
        const n = notify();
        stubVenue({ openPosition: () => Promise.reject(new Error('did not say what became of o_1')) });
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.order({ side: 'buy', size: 1000 });
        await settle();
        // Something may well be open. The message must not read as "nothing happened".
        expect(n.messages()[0]).toContain('did not say what became of');
    });

    it('says where it actually filled', async () => {
        const n = notify();
        stubVenue({ openPosition: () => Promise.resolve(accepted({ level: 1.09255 })) });
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.order({ side: 'buy', size: 1000 });
        await settle();
        expect(n.messages()[0]).toContain('1.09255');
    });

    it('reads the venue again after every instruction', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', size: 1000 });
        await settle();
        expect(calls.some((x) => x.name === 'positions')).toBe(true);
    });
});

describe('sizing for the venue', () => {
    const dealing = { minSize: 1000, sizeIncrement: 100, maxSize: 1_000_000,
        marginFactor: 3.33, marginFactorUnit: 'PERCENTAGE', minStopDistance: null, maxStopDistance: null, lotSize: 1, currency: 'USD' };

    it('rounds a risk-derived size onto the venue\'s grid', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing });
        // What `positionSize` produces is never on a grid.
        c.order({ side: 'buy', size: 1234.567 });
        await settle();
        expect((calls.find((x) => x.name === 'openPosition')!.arg as { size: number }).size).toBe(1200);
    });

    it('refuses a size below the minimum instead of quietly raising it', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing });
        // Rounding up would send a bigger trade than the one that was sized against the risk.
        expect(() => c.order({ side: 'buy', size: 400 })).toThrow(/below the smallest deal/i);
    });

    it('refuses a size above the maximum', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing });
        expect(() => c.order({ side: 'buy', size: 2_000_000 })).toThrow(/largest deal/i);
    });

    it('sends the size untouched when the venue\'s rules are not known yet', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', size: 1234.567 });
        await settle();
        // Unknown is not "no limit" — but inventing a grid would be worse than letting the
        // venue apply its own and say so.
        expect((calls.find((x) => x.name === 'openPosition')!.arg as { size: number }).size).toBe(1234.567);
    });
});

describe('changing an open position', () => {
    async function withPosition(over: Partial<MidoriCapitalPosition['position']> = {}) {
        const n = notify();
        const stub = stubVenue({ positions: () => Promise.resolve([venuePosition(over)]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        return { c, n, ...stub };
    }

    it('moves a stop on the position the chart names', async () => {
        const { c, calls } = await withPosition();
        c.protect({ stopLoss: 1.09 }, c.positions()[0]!.id);
        await settle();
        expect(calls.find((x) => x.name === 'amendPosition')!.arg).toEqual({ dealId: 'deal-1', stopLevel: 1.09, profitLevel: null });
    });

    it('carries the untouched level through rather than dropping it', async () => {
        const { c, calls } = await withPosition({ stopLevel: 1.08 });
        c.protect({ takeProfit: 1.1 }, c.positions()[0]!.id);
        await settle();
        /* `PUT /positions` REPLACES the protection set rather than patching it: a body that
         * names only the target is a body that takes the stop off. Found the hard way on a
         * demo account, where setting a target silently removed the stop that was already
         * there — so the stop has to be restated even though nothing asked to change it. */
        expect(calls.find((x) => x.name === 'amendPosition')!.arg).toEqual({ dealId: 'deal-1', stopLevel: 1.08, profitLevel: 1.1 });
    });

    it('takes a level off when it is explicitly cleared', async () => {
        const { c, calls } = await withPosition();
        c.protect({ stopLoss: null }, c.positions()[0]!.id);
        await settle();
        expect((calls.find((x) => x.name === 'amendPosition')!.arg as Record<string, unknown>).stopLevel).toBeNull();
    });

    it('closes by the venue\'s own id, not the chart\'s number', async () => {
        const { c, calls } = await withPosition();
        c.closeOne(c.positions()[0]!.id);
        await settle();
        expect(calls.find((x) => x.name === 'closePosition')!.arg).toBe('deal-1');
    });

    it('refuses to act on a position that is no longer there', async () => {
        const { c } = await withPosition();
        expect(() => c.closeOne(999)).toThrow(/no longer open/i);
        expect(() => c.protect({ stopLoss: 1.09 }, 999)).toThrow(/no longer open/i);
    });
});


describe('resting orders', () => {
    it('sends a stop order as STOP, at the price it waits at', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', type: 'stop', size: 1000, stopPrice: 1.1 });
        await settle();
        // A buy above the market is a breakout, not a pullback — the ticket has already
        // refused a level on the wrong side, so the type is passed through unchanged.
        expect(calls.find((x) => x.name === 'createOrder')!.arg).toMatchObject({ type: 'STOP', level: 1.1 });
    });

    it('carries protection onto the order so it is armed the moment it fills', async () => {
        const { calls } = stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', type: 'limit', size: 1000, limitPrice: 1.05, bracket: { stopLoss: 1.04, takeProfit: 1.08 } });
        await settle();
        expect(calls.find((x) => x.name === 'createOrder')!.arg).toMatchObject({ stopLevel: 1.04, profitLevel: 1.08 });
    });

    it('refuses a resting order with no level to wait at', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        expect(() => c.order({ side: 'buy', type: 'limit', size: 1000 })).toThrow(/price to wait at/i);
    });

    it('reads the book back, filtered to this instrument', async () => {
        stubVenue({ workingOrders: () => Promise.resolve([venueOrder(), venueOrder({ dealId: 'o2' }, 'GOLD')]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.orders()).toHaveLength(1);
        expect(c.orders()[0]).toMatchObject({ side: 'buy', price: 1.085, kind: 'limit', size: 1000 });
    });

    it('never gives an order the same number as a position', async () => {
        stubVenue({
            positions: () => Promise.resolve([venuePosition()]),
            workingOrders: () => Promise.resolve([venueOrder()]),
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        // The chart addresses both by number; a collision would cancel an order when
        // somebody meant to close a position.
        expect(c.orders()[0]!.id).not.toBe(c.positions()[0]!.id);
    });

    it('cancels by the id the venue gave it', async () => {
        const stub = stubVenue({ workingOrders: () => Promise.resolve([venueOrder()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        c.cancelOrder(c.orders()[0]!.id);
        await settle();
        expect(stub.calls.find((x) => x.name === 'cancelOrder')!.arg).toBe('order-1');
    });

    it('refuses to cancel one that is no longer on the book', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        expect(() => c.cancelOrder(999)).toThrow(/no longer on the book/i);
    });
});

describe('one bot\'s venue ownership', () => {
    it('shows and manages only the positions and orders assigned to that bot', async () => {
        const positions = [venuePosition({ dealId: 'position-a' }), venuePosition({ dealId: 'position-b' })];
        const orders = [venueOrder({ dealId: 'order-a' }), venueOrder({ dealId: 'order-b' })];
        const { calls } = stubVenue({
            positions: () => Promise.resolve(positions),
            workingOrders: () => Promise.resolve(orders),
        });
        const a = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership({ positionDealIds: ['position-a'], workingOrderDealIds: ['order-a'] }),
        });
        const b = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership({ positionDealIds: ['position-b'], workingOrderDealIds: ['order-b'] }),
        });

        a.refreshVisuals();
        b.refreshVisuals();
        await settle();
        expect(a.positions()).toHaveLength(1);
        expect(a.orders()).toHaveLength(1);
        expect(b.positions()).toHaveLength(1);
        expect(b.orders()).toHaveLength(1);

        a.closeOne(a.positions()[0]!.id);
        a.cancelAll();
        await settle();
        expect(calls.filter((call) => call.name === 'closePosition').map((call) => call.arg)).toEqual(['position-a']);
        expect(calls.filter((call) => call.name === 'cancelOrder').map((call) => call.arg)).toEqual(['order-a']);
    });

    it('persists an accepted position before the venue read catches up', async () => {
        const changes: MidoriBotCapitalOwnership[] = [];
        stubVenue({
            openPosition: () => Promise.resolve(accepted({ dealId: 'position-new' })),
            positions: () => Promise.resolve([]),
        });
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership(),
            onOwnershipChange: (next) => changes.push(next),
        });

        c.refreshVisuals();
        await settle();
        c.order({ side: 'buy', size: 1000 });
        await settle();
        expect(changes[changes.length - 1]?.positionDealIds).toEqual(['position-new']);
    });

    it('persists an uncertain create before the venue verdict arrives', async () => {
        const changes: MidoriBotCapitalOwnership[] = [];
        let answer!: (confirmation: MidoriCapitalConfirmation) => void;
        const pending = new Promise<MidoriCapitalConfirmation>((resolve) => { answer = resolve; });
        stubVenue({ openPosition: () => pending });
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership(),
            onOwnershipChange: (next) => changes.push(next),
        });

        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/account state is not current/i);
        c.refreshVisuals();
        await settle();
        c.order({ side: 'buy', size: 1000 });
        expect(changes[changes.length - 1]).toMatchObject({
            positionDealIds: [],
            uncertain: true,
        });

        answer(accepted({ dealId: 'position-new' }));
        await settle();
        expect(changes[changes.length - 1]).toMatchObject({
            positionDealIds: ['position-new'],
            uncertain: false,
        });
    });

    it('promotes a filled working order through the venue\'s durable link', async () => {
        const changes: MidoriBotCapitalOwnership[] = [];
        stubVenue({
            positions: () => Promise.resolve([venuePosition({
                dealId: 'position-from-order',
                workingOrderId: 'order-owned',
            })]),
            workingOrders: () => Promise.resolve([]),
        });
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership({ workingOrderDealIds: ['order-owned'] }),
            onOwnershipChange: (next) => changes.push(next),
        });

        c.refreshVisuals();
        await settle();
        expect(c.positions()).toHaveLength(1);
        expect(changes[changes.length - 1]).toMatchObject({
            positionDealIds: ['position-from-order'],
            workingOrderDealIds: [],
        });
    });

    it('retires an old confirmed id once a successful venue read says it is gone', async () => {
        const changes: MidoriBotCapitalOwnership[] = [];
        stubVenue({ positions: () => Promise.resolve([]) });
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership({ positionDealIds: ['position-old'] }),
            onOwnershipChange: (next) => changes.push(next),
        });

        c.refreshVisuals();
        await settle();
        expect(changes[changes.length - 1]?.positionDealIds).toEqual([]);
    });

    it('blocks another entry after a create request loses its verdict', async () => {
        const changes: MidoriBotCapitalOwnership[] = [];
        stubVenue({ openPosition: () => Promise.reject(new Error('the request outcome is unknown')) });
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            ownership: ownership(),
            onOwnershipChange: (next) => changes.push(next),
        });

        c.refreshVisuals();
        await settle();
        c.order({ side: 'buy', size: 1000 });
        await settle();
        expect(changes[changes.length - 1]?.uncertain).toBe(true);
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/outcome could not be identified/i);
    });

    it('blocks a bot entry when the last account read failed', async () => {
        let offline = false;
        stubVenue({
            account: () => offline
                ? Promise.reject(new Error('account endpoint offline'))
                : Promise.resolve({ currency: 'EUR', balance: { balance: 10_000, profitLoss: 0, available: 9_000 } }),
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ownership: ownership() });
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(false);

        offline = true;
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(true);
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/account state is not current/i);
    });

    it('applies the instrument size increment learned from the account read', async () => {
        const { calls } = stubVenue({
            marketInfo: () => Promise.resolve({
                instrument: {
                    epic: 'EURUSD', name: 'EUR/USD', type: 'CURRENCIES', currency: 'USD',
                    lotSize: 1, marginFactor: 3.33, marginFactorUnit: 'PERCENTAGE',
                },
                snapshot: { marketStatus: 'TRADEABLE', bid: 1.0924, offer: 1.0926 },
                dealingRules: {
                    minDealSize: { value: 0.1, unit: 'POINTS' },
                    minSizeIncrement: { value: 0.1, unit: 'POINTS' },
                    maxDealSize: { value: 100, unit: 'POINTS' },
                },
            }),
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ownership: ownership() });
        c.refreshVisuals();
        await settle();
        c.order({ side: 'buy', size: 1.04 });
        await settle();

        const sent = calls.find((call) => call.name === 'openPosition')?.arg as { size?: number };
        expect(sent.size).toBe(1);
    });
});


describe('the price a plan is measured against', () => {
    it('is the mid, once both sides are known', async () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        // Sizing off the bid alone is wrong by the whole spread on a buy and right on a sell
        // — silent, and one-sided. The mid is wrong by half in both directions.
        expect(c.price()).toBeCloseTo(1.0925, 8);
        expect(c.quote()).toEqual({ bid: 1.0924, ask: 1.0926 });
    });

    it('falls back to the candle close before a quote has arrived', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.mark(1.09);
        // Better a one-sided price than none, as long as nothing pretends otherwise.
        expect(c.price()).toBe(1.09);
        expect(c.quote()).toBeNull();
    });

    it('lets a real quote override the candle close', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.mark(1.09);
        c.markQuote(1.0924, 1.0926);
        expect(c.price()).toBeCloseTo(1.0925, 8);
    });
});

describe('a market that is not open', () => {
    const shut = (status: string) => ({
        marketInfo: () => Promise.resolve({
            instrument: { epic: 'EURUSD', name: 'EUR/USD', type: 'CURRENCIES', currency: 'USD', lotSize: 1 },
            snapshot: { marketStatus: status, bid: 1.0924, offer: 1.0926, decimalPlacesFactor: 5, scalingFactor: 1 },
        }),
    });

    it('refuses an order before sending it', async () => {
        stubVenue(shut('CLOSED'));
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.tradeable()).toBe(false);
        // Answered at the moment of the press, in words about the market rather than a code
        // that comes back from a round trip.
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/market is closed/i);
    });

    it('names an unusual state rather than calling everything closed', async () => {
        stubVenue(shut('EDITS_ONLY'));
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/EDITS_ONLY/);
    });

    it('does not block orders before it has heard anything', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        // Unknown must not mean shut: refusing on no information would block the first order
        // of every session.
        expect(c.tradeable()).toBe(true);
    });
});

describe('when the venue stops answering', () => {
    it('says so instead of showing stale figures as current', async () => {
        let fail = false;
        stubVenue({ account: () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve({ balance: { balance: 10_000, deposit: 10_000, profitLoss: 25, available: 9_000 } })) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(false);
        const readAt = c.readAt();
        expect(readAt).toBeGreaterThan(0);

        fail = true;
        c.refreshVisuals();
        await settle();
        // The figures stay — a dropped connection is not a closed position — but they are
        // marked, and the timestamp says how old they are.
        expect(c.isStale()).toBe(true);
        expect(c.equity()).toBe(10_025);
        expect(c.readAt()).toBe(readAt);
    });

    it('clears the mark once it is answering again', async () => {
        let fail = true;
        stubVenue({ account: () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve({ balance: { balance: 10_000, deposit: 10_000, profitLoss: 0, available: 9_000 } })) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(true);

        fail = false;
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(false);
    });
});


describe('recording what has ended', () => {
    /** Collects everything the controller reports as a finished trade. */
    function withJournal(over: Record<string, unknown> = {}) {
        const closed: LiveTradeRecord[] = [];
        const stub = stubVenue(over);
        const c = new CapitalController({
            epic: 'EURUSD',
            notify: noop,
            live: true,
            onTradeClosed: (t) => closed.push(t),
        });
        return { c, closed, ...stub };
    }

    it('records a position that is gone from one read to the next', async () => {
        let open = [venuePosition()];
        const { c, closed } = withJournal({ positions: () => Promise.resolve(open) });
        c.refreshVisuals();
        await settle();
        expect(closed).toHaveLength(0);

        open = [];
        c.refreshVisuals();
        await settle();
        // A stop firing overnight is the commonest trade there is, and nobody here asked for
        // it — a journal that only wrote down its own requests would be missing most of them.
        expect(closed).toHaveLength(1);
        expect(closed[0]).toMatchObject({ id: 'deal-1', symbol: 'EURUSD', side: 'long', size: 1000, entryPrice: 1.09241, live: true });
    });

    it('marks an exit it did not see as an estimate', async () => {
        let open = [venuePosition({ upl: 4.2 })];
        const { c, closed } = withJournal({ positions: () => Promise.resolve(open) });
        c.refreshVisuals();
        await settle();
        open = [];
        c.refreshVisuals();
        await settle();
        expect(closed[0]!.estimated).toBe(true);
        // The venue's own unrealized figure at the last read is the closest honest answer.
        expect(closed[0]!.netPnl).toBe(4.2);
    });

    it('records the real fill when it closed the position itself', async () => {
        let open = [venuePosition()];
        const { c, closed } = withJournal({
            positions: () => Promise.resolve(open),
            closePosition: () => { open = []; return Promise.resolve(accepted({ status: 'CLOSED', level: 1.09441 })); },
        });
        c.refreshVisuals();
        await settle();
        c.closeOne(c.positions()[0]!.id);
        await settle();

        expect(closed).toHaveLength(1);
        // The confirmation carried the fill, so nothing here is a reconstruction.
        expect(closed[0]!.estimated).toBe(false);
        expect(closed[0]!.exitPrice).toBe(1.09441);
        expect(closed[0]!.netPnl).toBeCloseTo((1.09441 - 1.09241) * 1000, 6);
    });

    it('gets the direction of a short the right way round', async () => {
        let open = [venuePosition({ direction: 'SELL', size: 500, level: 1.1 })];
        const { c, closed } = withJournal({
            positions: () => Promise.resolve(open),
            closePosition: () => { open = []; return Promise.resolve(accepted({ status: 'CLOSED', level: 1.09 })); },
        });
        c.refreshVisuals();
        await settle();
        c.closeOne(c.positions()[0]!.id);
        await settle();
        expect(closed[0]!.side).toBe('short');
        // A short makes money as the price falls: 1.10 down to 1.09 on 500 is +5.
        expect(closed[0]!.netPnl).toBeCloseTo(5, 6);
    });

    it('records nothing when the venue simply could not be reached', async () => {
        let fail = false;
        const { c, closed } = withJournal({
            positions: () => (fail ? Promise.reject(new Error('offline')) : Promise.resolve([venuePosition()])),
        });
        c.refreshVisuals();
        await settle();

        fail = true;
        c.refreshVisuals();
        await settle();
        // The worst possible bug in this file: a dropped connection booking every open
        // position as a closed trade, in the record money is judged by.
        expect(closed).toHaveLength(0);
        expect(c.positions()).toHaveLength(1);
    });

    it('records a closure once, not on every later read', async () => {
        let open = [venuePosition()];
        const { c, closed } = withJournal({ positions: () => Promise.resolve(open) });
        c.refreshVisuals();
        await settle();
        open = [];
        c.refreshVisuals();
        await settle();
        c.refreshVisuals();
        await settle();
        expect(closed).toHaveLength(1);
    });
});


describe('which money a figure is in', () => {
    it('reports the currency the account itself is held in', async () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        expect(c.accountCurrency()).toBe('EUR');
    });

    it('stamps a recorded trade with the currency the venue books it in', async () => {
        let open = [venuePosition({ currency: 'USD' })];
        const closed: LiveTradeRecord[] = [];
        stubVenue({ positions: () => Promise.resolve(open) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, onTradeClosed: (t) => closed.push(t) });
        c.refreshVisuals();
        await settle();
        open = [];
        c.refreshVisuals();
        await settle();
        // The instrument books in USD while the account is held in EUR — the two are
        // different money, and the record has to keep the unit with the number.
        expect(closed[0]!.currency).toBe('USD');
        expect(c.accountCurrency()).toBe('EUR');
    });
});

/**
 * What a point is worth, on a venue that does not simply say.
 *
 * It decides every money figure on the ticket — what the stop costs, what the position is
 * worth, how big the risk buys. One is right for most instruments and wrong for the rest, and
 * being wrong here is being wrong by a multiple.
 */
describe('what a point is worth', () => {
    /** The account is held in EUR — see `stubVenue`. */
    const usdRules = { minSize: 1000, sizeIncrement: 100, maxSize: 1_000_000,
        marginFactor: 3.33, marginFactorUnit: 'PERCENTAGE', minStopDistance: null, maxStopDistance: null,
        lotSize: 1, currency: 'USD' };
    const eurRules = { ...usdRules, currency: 'EUR', lotSize: 2 };

    it('says nothing before the account has been read', () => {
        stubVenue();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: eurRules });
        // Without knowing what the account is held in, the instrument's currency says nothing.
        expect(c.pointValue()).toBeNull();
    });

    it('states the lot size where the instrument books in the account\'s own money', async () => {
        /* Stubbed on the VENUE rather than handed in: a read replaces the dealing rules with
         * what the venue says, which is the behaviour worth asserting around. */
        stubVenue({
            marketInfo: () => Promise.resolve({
                instrument: { epic: 'EURUSD', name: 'EUR/USD', type: 'CURRENCIES', currency: 'EUR', lotSize: 2 },
                snapshot: { marketStatus: 'TRADEABLE', bid: 1.0924, offer: 1.0926, decimalPlacesFactor: 5, scalingFactor: 1 },
            }),
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: eurRules });
        await c.start();
        expect(c.pointValue()).toBe(2);
        c.stop();
    });

    it('refuses to guess where the instrument books in another currency', async () => {
        stubVenue();
        // A EUR account on a USD instrument converts at a rate this app is never told; the
        // lot size alone would be out by that rate, so nothing is claimed.
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: usdRules });
        await c.start();
        expect(c.pointValue()).toBeNull();
        c.stop();
    });

    it('learns it exactly from a position that has moved', async () => {
        /* 1,000 units from 1.09241 against a bid of 1.0924, with the venue calling it 1.5 —
         * the factor follows, conversion and all, without anybody stating a rate. */
        stubVenue({ positions: () => Promise.resolve([venuePosition({ upl: 1.5, level: 1.0919, size: 1000 })]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: usdRules });
        await c.start();
        const learned = c.pointValue();
        expect(learned).not.toBeNull();
        // The venue's own figure over the distance travelled, times nothing.
        expect(learned!).toBeCloseTo(1.5 / ((1.0924 - 1.0919) * 1000), 6);
        c.stop();
    });

    it('keeps what it learned after the position has gone', async () => {
        let open = [venuePosition({ upl: 1.5, level: 1.0919, size: 1000 })];
        stubVenue({ positions: () => Promise.resolve(open) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: usdRules });
        await c.start();
        const learned = c.pointValue();
        expect(learned).not.toBeNull();

        /* The reason this is held per instrument and not per deal: it used to be forgotten the
         * moment a position closed, so the ticket went back to measuring in points between
         * trades — which is every moment somebody is deciding on the next one. */
        open = [];
        c.refreshVisuals();
        await settle();
        expect(c.pointValue()).toBe(learned);
        c.stop();
    });

    it('prefers what it measured over what the lot size says', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({ upl: 1.5, level: 1.0919, size: 1000 })]) });
        // The rules claim one unit per point; the venue's own arithmetic says otherwise.
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, dealing: { ...usdRules, currency: 'EUR' } });
        await c.start();
        expect(c.pointValue()).not.toBe(1);
        c.stop();
    });
});

describe('trailing and break-even on an open position', () => {
    async function withPosition(over: Partial<MidoriCapitalPosition['position']> = {}, market = { bid: 1.0924, offer: 1.0925 }) {
        const n = notify();
        const row = venuePosition(over);
        row.market = { ...row.market, ...market };
        const stub = stubVenue({ positions: () => Promise.resolve([row]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        return { c, n, ...stub };
    }
    const amends = (calls: Array<{ name: string; arg: unknown }>) => calls.filter((x) => x.name === 'amendPosition').map((x) => x.arg);

    it('trails the stop with a distance, keeping the target', async () => {
        const { c, calls } = await withPosition({ profitLevel: 1.1 });
        c.setTrailing(0.002, c.positions()[0]!.id);
        await settle();
        expect(amends(calls)).toEqual([{ dealId: 'deal-1', trailingStop: true, stopDistance: 0.002, profitLevel: 1.1 }]);
        expect(c.positions()[0]!.trailing).toBe(true);
    });

    it('re-sends the trail when only the target moves, so the amend does not fix the stop', async () => {
        const { c, calls } = await withPosition();
        c.setTrailing(0.002, c.positions()[0]!.id);
        await settle();
        c.protect({ takeProfit: 1.11 }, c.positions()[0]!.id);
        await settle();
        expect(amends(calls)[1]).toEqual({ dealId: 'deal-1', trailingStop: true, stopDistance: 0.002, profitLevel: 1.11 });
    });

    it('refuses to move the target of a trail whose distance it does not know', async () => {
        const { c, calls } = await withPosition({ trailingStop: true, stopLevel: 1.09 });
        expect(() => c.protect({ takeProfit: 1.11 }, c.positions()[0]!.id)).toThrow(/replace the trail with a fixed stop/);
        expect(amends(calls)).toHaveLength(0);
    });

    it('fixes a trailing stop at a level set on it, and says so to the venue', async () => {
        const { c, calls } = await withPosition({ trailingStop: true, stopLevel: 1.09 });
        c.protect({ stopLoss: 1.091 }, c.positions()[0]!.id);
        await settle();
        expect(amends(calls)).toEqual([{ dealId: 'deal-1', stopLevel: 1.091, profitLevel: null, trailingStop: false }]);
    });

    it('moves the stop to the entry once the closing side of the market is past it', async () => {
        const { c, calls } = await withPosition({ level: 1.09, profitLevel: 1.1 }, { bid: 1.0924, offer: 1.0925 });
        expect(c.breakEvenRefusal()).toBeNull();
        c.breakEven();
        await settle();
        expect(amends(calls)).toEqual([{ dealId: 'deal-1', stopLevel: 1.09, profitLevel: 1.1 }]);
    });

    it('refuses break-even while the closing side is not in profit — a short closes at the ask', async () => {
        const { c } = await withPosition({ direction: 'SELL', level: 1.0924 }, { bid: 1.0923, offer: 1.0925 });
        expect(c.breakEvenRefusal()).toMatch(/not in profit/);
        expect(() => c.breakEven()).toThrow(/not in profit/);
    });
});

describe('the fill sound', () => {
    /** A flat account, then one position appearing, then it gone again. */
    async function openAndClose(silent: boolean | undefined): Promise<void> {
        chime.mockClear();
        let held: MidoriCapitalPosition[] = [];
        stubVenue({ positions: () => Promise.resolve(held) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ...(silent === undefined ? {} : { silent }) });
        // The first read is the state of the account, not news.
        c.refreshVisuals();
        await settle();
        held = [venuePosition()];
        c.refreshVisuals();
        await settle();
        held = [];
        c.refreshVisuals();
        await settle();
    }

    it('plays on a fill and a close by default', async () => {
        await openAndClose(undefined);
        expect(chime.mock.calls).toEqual([['fill'], ['close']]);
    });

    it('stays silent for an account nobody is sitting at', async () => {
        await openAndClose(true);
        expect(chime).not.toHaveBeenCalled();
    });
});


describe('bot entry safety', () => {
    it('refuses netting mode without sending an entry', async () => {
        const { calls } = stubVenue({ preferences: () => Promise.resolve({ hedgingMode: false }) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ownership: ownership() });
        expect(await c.start()).toBe(false);
        expect(() => c.order({ side: 'buy', size: 1 })).toThrow(/account state is not current/);
        expect(calls.some(call => call.name === 'openPosition')).toBe(false);
        c.stop();
    });

    it('refuses invalid account funds instead of sizing from NaN', async () => {
        stubVenue({ account: () => Promise.resolve({ accountId: '1', currency: 'USD', balance: { balance: NaN, profitLoss: 0, available: 100 } }) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ownership: ownership() });
        expect(await c.start()).toBe(false);
        expect(() => c.order({ side: 'buy', size: 1 })).toThrow(/account state is not current/);
        c.stop();
    });

    it('does not round bot risk upward onto the size grid', async () => {
        const { calls } = stubVenue({ marketInfo: () => Promise.resolve({
            instrument: { epic: 'EURUSD', currency: 'USD', lotSize: 1 },
            snapshot: { marketStatus: 'TRADEABLE', bid: 1, offer: 1.01 },
            dealingRules: { minDealSize: { value: 0.1, unit: 'POINTS' }, minSizeIncrement: { value: 0.1, unit: 'POINTS' } },
        }) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop, ownership: ownership() });
        await c.start();
        c.order({ side: 'buy', size: 1.09 });
        await settle();
        expect(calls.find(call => call.name === 'openPosition')?.arg).toMatchObject({ size: 1 });
        c.stop();
    });
});


describe('bot ownership under ambiguous venue reads', () => {
    it('keeps a missing working order until its later position can be identified', async () => {
        let positions: MidoriCapitalPosition[] = [];
        let orders = [venueOrder({ dealId: 'order-owned' })];
        const changes: MidoriBotCapitalOwnership[] = [];
        stubVenue({ positions: () => Promise.resolve(positions), workingOrders: () => Promise.resolve(orders) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop,
            ownership: ownership({ workingOrderDealIds: ['order-owned'] }),
            onOwnershipChange: next => changes.push(next) });
        c.refreshVisuals();
        await settle();
        orders = [];
        c.refreshVisuals();
        await settle();
        expect(c.hasWorkingDeal('order-owned')).toBe(true);
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/reconciled/i);
        positions = [venuePosition({ dealId: 'position-late', workingOrderId: 'order-owned' })];
        c.refreshVisuals();
        await settle();
        expect(c.positions()[0]?.dealId).toBe('position-late');
        expect(changes[changes.length - 1]).toMatchObject({ positionDealIds: ['position-late'], workingOrderDealIds: [] });
    });

    it.each([NaN, 0, -1000])('refuses an invalid position size (%s) without retiring ownership', async size => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({ size })]) });
        const changes: MidoriBotCapitalOwnership[] = [];
        const c = new CapitalController({ epic: 'EURUSD', notify: noop,
            ownership: ownership({ positionDealIds: ['deal-1'] }), onOwnershipChange: next => changes.push(next) });
        c.refreshVisuals();
        await settle();
        expect(c.isStale()).toBe(true);
        expect(changes).toEqual([]);
        expect(() => c.order({ side: 'buy', size: 1000 })).toThrow(/account state is not current/i);
    });

    it('uses the stated same-currency lot value for bot risk even when financing distorts profit', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({ level: 1.09, upl: 0.001 })]),
            marketInfo: () => Promise.resolve({ instrument: { currency: 'EUR', lotSize: 2 },
                snapshot: { marketStatus: 'TRADEABLE', bid: 1.0924, offer: 1.0926 } }) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop,
            ownership: ownership({ positionDealIds: ['deal-1'] }) });
        c.refreshVisuals();
        await settle();
        expect(c.pointValue()).toBe(2);
    });

    it('does not use a profit-derived FX estimate to size bot trades', async () => {
        stubVenue({ positions: () => Promise.resolve([venuePosition({ level: 1.09, upl: 0.001 })]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop,
            ownership: ownership({ positionDealIds: ['deal-1'] }) });
        c.refreshVisuals();
        await settle();
        expect(c.pointValue()).toBeNull();
    });
});


it.each(['rejected', 'unknown'])('releases a settled %s cancellation so the caller can retry deliberately', async outcome => {
    stubVenue({ workingOrders: () => Promise.resolve([venueOrder()]),
        cancelOrder: () => outcome === 'rejected' ? Promise.resolve(refused('MARKET_CLOSED'))
            : Promise.reject(new Error('cancellation outcome unknown')) });
    const c = new CapitalController({ epic: 'EURUSD', notify: noop,
        ownership: ownership({ workingOrderDealIds: ['order-1'] }) });
    c.refreshVisuals();
    await settle();
    const complete = vi.fn();
    c.cancelWorkingDeal('order-1', complete);
    await c.settle();
    expect(complete).toHaveBeenCalledOnce();
    expect(c.hasWorkingDeal('order-1')).toBe(true);
});

describe('a read asked for while another is running', () => {
    it('is not dropped — the running read may have left before the change landed', async () => {
        let reads = 0;
        let release: (rows: MidoriCapitalPosition[]) => void = () => {};
        stubVenue({
            positions: () => {
                reads += 1;
                return reads === 1 ? new Promise<MidoriCapitalPosition[]>((resolve) => { release = resolve; }) : Promise.resolve([]);
            },
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        c.refreshVisuals();
        await settle();
        expect(reads).toBe(1);
        release([]);
        await settle();
        expect(reads).toBe(2);
    });

    it('is answered with what the follow-up read found', async () => {
        let reads = 0;
        let release: (rows: MidoriCapitalPosition[]) => void = () => {};
        stubVenue({
            positions: () => {
                reads += 1;
                return reads === 1 ? new Promise<MidoriCapitalPosition[]>((resolve) => { release = resolve; }) : Promise.resolve([venuePosition()]);
            },
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        const second = c.start();
        release([]);
        await second;
        // The first read said flat; the answer given to the second caller is the later one.
        expect(c.positions()).toHaveLength(1);
        c.stop();
    });
});

describe('saying what filled and what closed', () => {
    const said = (n: ReturnType<typeof notify>) => n.messages().filter((m) => /^(Filled|Closed) /.test(m));

    /** A venue whose positions are whatever the test says they are right now. */
    function venueHolding() {
        let held: MidoriCapitalPosition[] = [];
        stubVenue({ positions: () => Promise.resolve(held) });
        return { set: (rows: MidoriCapitalPosition[]) => { held = rows; } };
    }

    it('says nothing about a position that was already open when the chart came up', async () => {
        const venue = venueHolding();
        venue.set([venuePosition()]);
        const n = notify();
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        expect(c.positions()).toHaveLength(1);
        expect(said(n)).toEqual([]);
    });

    it('announces a position that was not there at the last read — once', async () => {
        const venue = venueHolding();
        const n = notify();
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        venue.set([venuePosition()]);
        c.refreshVisuals();
        await settle();
        c.refreshVisuals();
        await settle();
        expect(said(n)).toEqual(['Filled — long 1000 EURUSD at 1.09241']);
    });

    it('announces a position that has gone, without a result the venue has not stated', async () => {
        const venue = venueHolding();
        venue.set([venuePosition({ direction: 'SELL' })]);
        const n = notify();
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        venue.set([]);
        c.refreshVisuals();
        await settle();
        expect(said(n)).toEqual(['Closed short 1000 EURUSD']);
    });

    it('does not repeat what the press that caused it has already said', async () => {
        let open = false;
        stubVenue({
            positions: () => Promise.resolve(open ? [venuePosition()] : []),
            openPosition: () => { open = true; return Promise.resolve(accepted()); },
            closePosition: () => { open = false; return Promise.resolve(accepted({ status: 'CLOSED' })); },
        });
        const n = notify();
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn });
        c.refreshVisuals();
        await settle();
        c.order({ side: 'buy', size: 1000, type: 'market' });
        await settle();
        c.closeOne(c.positions()[0]!.id);
        await settle();
        expect(n.messages().some((m) => /filled at 1\.0925/.test(m))).toBe(true);
        expect(said(n)).toEqual([]);
    });

    it('says nothing for an account nobody is sitting at', async () => {
        const venue = venueHolding();
        const n = notify();
        const c = new CapitalController({ epic: 'EURUSD', notify: n.fn, silent: true });
        c.refreshVisuals();
        await settle();
        venue.set([venuePosition()]);
        c.refreshVisuals();
        await settle();
        venue.set([]);
        c.refreshVisuals();
        await settle();
        expect(said(n)).toEqual([]);
    });
});

describe('flatten on a Capital.com account', () => {
    it('closes the position and takes the pending order off the book', async () => {
        const { calls } = stubVenue({
            positions: () => Promise.resolve([venuePosition()]),
            workingOrders: () => Promise.resolve([venueOrder({ dealId: 'order-9', orderLevel: 1.08 })]),
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.refreshVisuals();
        await settle();
        flattenAll(c);
        await settle();
        expect(calls.filter((x) => x.name === 'closePosition')).toHaveLength(1);
        expect(calls.filter((x) => x.name === 'cancelOrder').map((x) => x.arg)).toEqual(['order-9']);
    });
});

describe('the stop and target planned on a resting order', () => {
    /** A venue that holds one resting order once something has been placed, and says nothing of its levels. */
    function venueRestingAfterPlacing() {
        let placed = false;
        const { calls } = stubVenue({
            workingOrders: () => Promise.resolve(placed ? [venueOrder({ dealId: 'order-1', orderLevel: 1.085 })] : []),
            createOrder: () => { placed = true; return Promise.resolve(accepted({ dealId: 'order-1', status: 'OPEN' })); },
        });
        return { calls };
    }

    const place = async (c: CapitalController) => {
        c.order({ side: 'buy', type: 'limit', limitPrice: 1.085, size: 1000, bracket: { stopLoss: 1.08, takeProfit: 1.1 } });
        await settle();
        c.refreshVisuals();
        await settle();
    };

    const sink = () => {
        const states: Array<{ orders: Array<Record<string, unknown>> }> = [];
        return {
            states,
            handle: { setInput: (_k: string, v: string) => states.push(JSON.parse(v)), setInputs: (o: Record<string, string>) => { for (const v of Object.values(o)) states.push(JSON.parse(v)); } },
        };
    };

    it('shows the levels it sent with the order, in the book and on the chart', async () => {
        venueRestingAfterPlacing();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        const out = sink();
        c.attachIndicator(out.handle as never);
        await place(c);
        expect(c.book().orders[0]).toMatchObject({ stopLoss: 1.08, takeProfit: 1.1 });
        expect(out.states[out.states.length - 1]!.orders[0]).toMatchObject({ stopPrice: 1.08, targetPrice: 1.1, levelsMovable: true });
    });

    it('draws nothing for an order it did not place — the venue does not say what that one carries', async () => {
        stubVenue({ workingOrders: () => Promise.resolve([venueOrder()]) });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        const out = sink();
        c.attachIndicator(out.handle as never);
        c.refreshVisuals();
        await settle();
        expect(c.book().orders[0]!.stopLoss ?? null).toBeNull();
        expect(out.states[out.states.length - 1]!.orders[0]!.levelsMovable).toBeFalsy();
        expect(() => c.protectOrder(c.orders()[0]!.id, { stopLoss: 1.08 })).toThrow(/not placed here/);
    });

    it('moves both levels with the entry, in one amend', async () => {
        const { calls } = venueRestingAfterPlacing();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        await place(c);
        c.moveOrder(c.orders()[0]!.id, 1.09);
        await settle();
        expect(calls.filter((x) => x.name === 'amendOrder').map((x) => x.arg)).toEqual([
            { dealId: 'order-1', level: 1.09, stopLevel: 1.085, profitLevel: 1.105 },
        ]);
    });

    it('sends the whole plan with the one level that was dragged, so the venue cannot read the rest as removed', async () => {
        const { calls } = venueRestingAfterPlacing();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        await place(c);
        c.protectOrder(c.orders()[0]!.id, { stopLoss: 1.082 });
        await settle();
        expect(calls.filter((x) => x.name === 'amendOrder').map((x) => x.arg)).toEqual([
            { dealId: 'order-1', level: 1.085, stopLevel: 1.082, profitLevel: 1.1 },
        ]);
        // And the next drag starts from what was just set, not from what was first sent.
        c.protectOrder(c.orders()[0]!.id, { takeProfit: 1.12 });
        await settle();
        const amends = calls.filter((x) => x.name === 'amendOrder');
        expect(amends[amends.length - 1]!.arg).toEqual(
            { dealId: 'order-1', level: 1.085, stopLevel: 1.082, profitLevel: 1.12 },
        );
    });

    it('holds a level to its own side of the order, and sends nothing when it is not', async () => {
        const { calls } = venueRestingAfterPlacing();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        await place(c);
        expect(() => c.protectOrder(c.orders()[0]!.id, { stopLoss: 1.09 })).toThrow('A stop belongs on the losing side of the entry.');
        expect(() => c.protectOrder(c.orders()[0]!.id, { takeProfit: 1.07 })).toThrow('A target belongs on the winning side of the entry.');
        expect(calls.filter((x) => x.name === 'amendOrder')).toEqual([]);
    });

    it('refuses to take a level off a resting order rather than guess what the venue would do with its absence', async () => {
        const { calls } = venueRestingAfterPlacing();
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        await place(c);
        expect(() => c.protectOrder(c.orders()[0]!.id, { stopLoss: null })).toThrow(/cannot be taken off/);
        expect(calls.filter((x) => x.name === 'amendOrder')).toEqual([]);
    });

    it('keeps the plan when a refusal comes back — what is shown stays what is held', async () => {
        let placed = false;
        let amends = 0;
        stubVenue({
            workingOrders: () => Promise.resolve(placed ? [venueOrder({ dealId: 'order-1', orderLevel: 1.085 })] : []),
            createOrder: () => { placed = true; return Promise.resolve(accepted({ dealId: 'order-1' })); },
            amendOrder: () => { amends += 1; return Promise.resolve(refused('MARKET_CLOSED')); },
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        await place(c);
        c.protectOrder(c.orders()[0]!.id, { stopLoss: 1.082 });
        await settle();
        expect(amends).toBe(1);
        expect(c.book().orders[0]).toMatchObject({ stopLoss: 1.08, takeProfit: 1.1 });
    });

    it('remembers the plan across a restart, under the account it was placed on', async () => {
        const cells = new Map<string, string>();
        (globalThis as unknown as { localStorage: unknown }).localStorage = {
            getItem: (k: string) => cells.get(k) ?? null,
            setItem: (k: string, v: string) => void cells.set(k, v),
            removeItem: (k: string) => void cells.delete(k),
        };
        try {
            venueRestingAfterPlacing();
            const first = new CapitalController({ epic: 'EURUSD', notify: noop, accountKey: 'capital:demo' });
            await place(first);
            first.stop();
            const second = new CapitalController({ epic: 'EURUSD', notify: noop, accountKey: 'capital:demo' });
            second.refreshVisuals();
            await settle();
            expect(second.book().orders[0]).toMatchObject({ stopLoss: 1.08, takeProfit: 1.1 });
            const other = new CapitalController({ epic: 'EURUSD', notify: noop, accountKey: 'capital:live' });
            other.refreshVisuals();
            await settle();
            expect(other.book().orders[0]!.stopLoss ?? null).toBeNull();
        } finally {
            delete (globalThis as { localStorage?: unknown }).localStorage;
        }
    });
});

describe('an entry whose stop trails', () => {
    it('sends a fixed stop with the order, then turns it into the venue trail at the distance from the fill', async () => {
        let open = false;
        const { calls } = stubVenue({
            positions: () => Promise.resolve(open ? [venuePosition({ level: 1.0925, stopLevel: 1.0905 })] : []),
            openPosition: (arg: unknown) => { calls.push({ name: 'openPosition', arg }); open = true; return Promise.resolve(accepted()); },
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', size: 1000, bracket: { stopLoss: 1.0905, trailStop: true } });
        await settle();
        expect(calls.find((x) => x.name === 'openPosition')!.arg).toMatchObject({ stopLevel: 1.0905 });

        c.refreshVisuals();
        await vi.waitFor(() => expect(calls.some((x) => x.name === 'amendPosition')).toBe(true));
        const amend = calls.find((x) => x.name === 'amendPosition')!.arg as Record<string, unknown>;
        expect(amend).toMatchObject({ dealId: 'deal-1', trailingStop: true });
        expect(amend.stopDistance).toBeCloseTo(0.002, 9);
    });

    it('leaves the stop fixed where nobody asked for a trail', async () => {
        let open = false;
        const { calls } = stubVenue({
            positions: () => Promise.resolve(open ? [venuePosition({ level: 1.0925, stopLevel: 1.0905 })] : []),
            openPosition: (arg: unknown) => { calls.push({ name: 'openPosition', arg }); open = true; return Promise.resolve(accepted()); },
        });
        const c = new CapitalController({ epic: 'EURUSD', notify: noop });
        c.order({ side: 'buy', size: 1000, bracket: { stopLoss: 1.0905 } });
        await settle();
        c.refreshVisuals();
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls.filter((x) => x.name === 'amendPosition')).toHaveLength(0);
    });
});
