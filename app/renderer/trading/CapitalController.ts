import type { OrderSpec, ProtectionLevels } from '../../../shared/engine/broker.js';
import type {
    MidoriBotCapitalOwnership,
    MidoriCapitalConfirmation,
    MidoriCapitalPosition,
    MidoriCapitalWorkingOrder,
} from '../midori';
import { capitalDealingRules, type CapitalDealing } from '../providers/CapitalProvider';
import type { VisualsSink } from './accountCharts';
import type { ReplayVisualState } from '../replay/replayIndicator';
import { STATE_INPUT } from '../replay/replayIndicator';
import { venueBook, type TradeBook } from '../replay/tradeBook';
import type { ControlledPosition, TradingController } from './TradingController';
import { refusalMessage } from './venueRefusal';
import { assertOrderLevel } from '../replay/replayLevels';
import { chime } from './fillChime';

/**
 * Drives ONE Capital.com instrument on a real account.
 *
 * The counterpart of {@link PaperController}, and different from it in the one way that
 * matters: nothing here is computed. A paper account is an engine that decides what a trade
 * did; this is a client of a venue that has already decided, and every figure it reports —
 * what is open, at what price, what the account is worth — is the venue's answer, read back.
 * Where those two disagree the venue is right, always, and the job of this class is to make
 * sure the screen is showing the venue rather than a plausible guess about it.
 *
 * Nothing is drawn before it is true
 * ----------------------------------
 * An order is TWO steps at Capital.com (see app/electron/data/capital.js): the venue takes
 * delivery, and only a second answer says whether anything happened. So a press changes
 * nothing on screen. The instruction goes out, and the position appears when — and only if —
 * the venue confirms it. That is slower than a paper fill and it is the honest ordering: a
 * position drawn on a press is a position the chart would have to take back.
 *
 * Two books, not one
 * ------------------
 * A position is a trade that HAS happened and a resting order is one that has not, and the
 * venue keeps them apart, with their own ids and their own endpoints. So does this: they are
 * read separately, addressed separately, and a number the chart uses for one is never a
 * number it uses for the other.
 */

/** Told about everything that happens out of band — a rejection, a confirmation, a drift. */
export type Notify = (message: string, kind: 'info' | 'error' | 'success') => void;

export interface CapitalControllerOptions {
    /** Bind bot instructions and reads to the connection explicitly armed at start. */
    revision?: number;
    /** Durable uncertainty must land before an entry reaches the venue. */
    beforeEntry?: () => Promise<void>;
    /** The instrument this account trades, in Capital.com's own naming. */
    epic: string;
    /** How a late answer reaches the person who caused it. */
    notify: Notify;
    /** Told whenever what is open has changed, so the chart can redraw. */
    onChange?: () => void;
    /** The venue's rules for this instrument, once they are known — see {@link setDealing}. */
    dealing?: CapitalDealing | null;
    /** Whether this is the real-money account, stamped onto every journal entry so a demo
     *  run can never be totalled together with a live one. */
    live?: boolean;
    /** Told about every trade that has ended, for the journal. */
    onTradeClosed?: (trade: LiveTradeRecord) => void;
    /**
     * Proven venue ids for one bot. Omit for the chart, which deliberately shows the whole
     * account. When present, every position and order exposed by this controller is restricted
     * to this ownership set.
     */
    ownership?: MidoriBotCapitalOwnership;
    /** Persist a changed ownership set before the bot can forget what it opened. */
    onOwnershipChange?: (ownership: MidoriBotCapitalOwnership) => void;
    /**
     * The key the account is remembered under — `capital:demo` or `capital:live`.
     *
     * Where the stop and target planned on each resting order are kept, so they survive a
     * restart: the venue's order list does not say what a resting order will carry. Absent, they
     * live only as long as this instance.
     */
    accountKey?: string;
    /** No fill or close sound. For an account nobody is sitting at — a bot's. */
    silent?: boolean;
}

/** One finished trade, as the journal keeps it. */
export interface LiveTradeRecord {
    /** The venue's own deal id — the natural key, and what stops one closure being
     *  recorded twice when two reconciles overlap. */
    id: string;
    symbol: string;
    side: 'long' | 'short';
    size: number;
    entryPrice: number;
    exitPrice: number;
    openedAt: number;
    closedAt: number;
    netPnl: number;
    fees: number;
    /**
     * Whether the exit figures are the venue's own or this app's best guess.
     *
     * Exact when Midorii closed the position itself — the confirmation carries the fill.
     * Estimated when the venue closed it (a stop or a target fired between two reads), where
     * the last known price and unrealized figure are the closest honest answer available
     * until the transaction history catches up.
     */
    estimated: boolean;
    live: boolean;
    exitTag: string | null;
    /**
     * What `netPnl` and `fees` are denominated in.
     *
     * A CFD account holds one currency and its instruments quote in others, so a result is
     * only a number until something says which money it is. Taken from the venue's own answer
     * — the position's currency while the trade is a reconstruction, the cash ledger's once it
     * is settled — and never converted here: this app has no exchange rate and inventing one
     * would put a plausible wrong total in the record.
     */
    currency: string | null;
}

/** How often to ask the venue what is actually open. */
const RECONCILE_MS = 3_000;

/**
 * A venue position, plus the local number the chart knows it by.
 *
 * The chart addresses a position with a number (its price lines are built from one); the
 * venue addresses it with a `dealId` string. The mapping is kept rather than derived so a
 * position keeps the SAME number across every reconcile — a line that changed identity under
 * a drag would re-protect the wrong trade.
 */
interface LivePosition extends ControlledPosition {
    dealId: string;
    stopLoss: number | null;
    takeProfit: number | null;
    /** What closing it would trade at right now — the ask on a short, the bid on a long.
     *  The side matters: it is the price `upl` is measured against. */
    exitPrice: number;
    /** The venue's own unrealized figure. Never computed here. */
    upl: number;
    /** When the venue opened it, for the marker the chart draws at the entry. */
    openedAt: number;
    /** What the venue books this position's result in. */
    currency: string | null;
    /** The stop trails the market rather than standing at a level. */
    trailing: boolean;
}

/** A resting order, plus the number the chart draws it under. */
export interface RestingOrder {
    id: number;
    dealId: string;
    side: 'buy' | 'sell';
    /** Where it waits. */
    price: number;
    size: number;
    /** `limit` or `stop`, in the app's own vocabulary. */
    kind: 'limit' | 'stop';
    /**
     * The stop and target it will carry when it fills — only for an order this app placed,
     * because the venue's list does not say. `planned` is whether they are known at all: an
     * order placed elsewhere has no figures here, which is not the same as having none.
     */
    stopLoss?: number | null;
    takeProfit?: number | null;
    planned?: boolean;
}

/** What this app sent with a resting order, remembered because the venue does not read it back. */
interface PlannedLevels {
    stop: number | null;
    target: number | null;
    /** When it was written down, so a plan for an order that never appeared is not kept for ever. */
    at: number;
}

const PLAN_STORAGE_PREFIX = 'midorii-capital-order-plans:';
const PLAN_KEEP_MS = 14 * 24 * 60 * 60_000;

/** Eight decimals clears the dust a shifted price leaves behind. */
const clean = (n: number): number => Number(n.toFixed(8));

export class CapitalController implements TradingController {
    private readonly epic: string;
    private readonly notify: Notify;
    /** Told whenever what is open has changed. Settable after construction, for a readout
     *  that can only be built once the chart it sits on exists. */
    onChange: (() => void) | null;
    private readonly isLive: boolean;
    private readonly silent: boolean;
    private readonly ownership: {
        initialized: boolean;
        positions: Set<string>;
        orders: Set<string>;
        uncertain: boolean;
    } | null;
    /** Ownership ids that a successful venue read has confirmed at least once. A newly
     * accepted create is deliberately absent until it appears in the venue book: the first
     * read often trails the dealing confirmation and must not erase it. */
    private readonly seenOwnedPositions: Set<string>;
    private readonly seenOwnedOrders: Set<string>;
    private readonly onOwnershipChange: ((ownership: MidoriBotCapitalOwnership) => void) | null;
    /** Told about every trade that has ended. Settable after construction, for a journal
     *  that is only opened once the screen showing it exists. */
    onTradeClosed: ((trade: LiveTradeRecord) => void) | null;
    /** Fills reported for closures this app asked for, waiting for the reconcile that
     *  notices the position is gone. Keyed by deal id. */
    private readonly ownExits = new Map<string, { price: number; at: number }>();
    /**
     * The trail distance this app set, by deal id.
     *
     * Kept because `PUT /positions` replaces the whole protection set and the documented
     * position read states no trail: moving the target on a trailing position has to re-send
     * the trail, and this is where its distance is known from. Lost on a restart — see
     * {@link protect} for what happens then.
     */
    private readonly trailDistances = new Map<string, number>();
    /**
     * Deals asked to trail their stop once filled — by the position's deal id for a market entry,
     * by the working order's for a resting one — with when it was asked. The stop goes out as a
     * level with the order, so the position is protected from the first moment; it is turned into
     * the venue's own trail once the position is read with that stop on it. Lost on a restart,
     * which leaves the fixed stop standing — the safe way to lose it.
     */
    private readonly trailAfterFill = new Map<string, number>();
    private dealing: CapitalDealing | null;
    /** Plans by the order's deal id, and which of them the venue has listed at least once. */
    private readonly plans = new Map<string, PlannedLevels>();
    private readonly plansSeen = new Set<string>();
    private readonly planKey: string | null;

    private live: LivePosition[] = [];
    /**
     * What one point of THIS instrument is worth, per unit, in account money — once a position
     * has shown it.
     *
     * Held per instrument rather than per deal, which is what it always was: every position on
     * one epic converts the same way, and keying it by `dealId` meant the figure was learned
     * and then thrown away every time a position closed. Learned once, it is the exact answer
     * including whatever conversion the venue applied.
     */
    private learnedPerPoint: number | null = null;
    private resting: RestingOrder[] = [];
    private balance = 0;
    private availableMargin = 0;
    private lastBid = 0;
    private lastAsk = 0;
    /** What the venue last said about whether this instrument can be traded at all. */
    private marketStatus: string | null = null;
    /** The money the ACCOUNT is held in — which a result booked in another currency has to
     *  be read against. Null before the first successful read. */
    private accountCcy: string | null = null;
    /** When the last reconcile SUCCEEDED, and whether the one after it failed. */
    private lastReadAt = 0;
    private stale = false;
    private hedgingMode = false;
    /** `dealId` → the number the chart knows it by, kept for the life of the position. */
    private readonly ids = new Map<string, number>();
    /** The same, for resting orders — a separate space, because the venue's two books have
     *  separate ids and the chart must never address one with the other's number. */
    private readonly orderIds = new Map<string, number>();
    private nextId = 1;
    private indicator: VisualsSink | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    /** One reconcile at a time — a slow answer must not overlap the next request. */
    private reading: Promise<boolean> | null = null;
    /** A read asked for while one was already running — see {@link reconcile}. */
    private rereadWanted = false;
    /** Deals this app opened itself and has already said so about, so the read that finds
     *  them does not announce a fill the press has just reported. */
    private readonly openedHere = new Set<string>();
    /** Venue instructions still waiting for a confirmation and their following account
     *  read. A bot shutdown waits for these so an accepted deal id can be persisted. */
    private readonly pendingActions = new Set<Promise<void>>();
    private readonly revision: number | undefined;
    private readonly beforeEntry: (() => Promise<void>) | undefined;
    private readonly ownedAccountId: string | undefined;
    private readonly ownedEnvironment: 'demo' | 'live' | undefined;

    constructor(opts: CapitalControllerOptions) {
        this.revision = opts.revision;
        this.beforeEntry = opts.beforeEntry;
        this.ownedAccountId = opts.ownership?.accountId;
        this.ownedEnvironment = opts.ownership?.environment;
        this.epic = opts.epic.toUpperCase();
        this.notify = opts.notify;
        this.onChange = opts.onChange ?? null;
        this.dealing = opts.dealing ?? null;
        this.isLive = opts.live === true;
        this.silent = opts.silent === true;
        this.onTradeClosed = opts.onTradeClosed ?? null;
        this.ownership = opts.ownership ? {
            initialized: opts.ownership.initialized,
            positions: new Set(opts.ownership.positionDealIds),
            orders: new Set(opts.ownership.workingOrderDealIds),
            uncertain: opts.ownership.uncertain,
        } : null;
        /* Persisted ids were confirmed in an earlier sitting. They can be retired on the
         * first successful read that no longer contains them. */
        this.seenOwnedPositions = new Set(opts.ownership?.positionDealIds ?? []);
        this.seenOwnedOrders = new Set(opts.ownership?.workingOrderDealIds ?? []);
        this.onOwnershipChange = opts.onOwnershipChange ?? null;
        this.planKey = opts.accountKey ? `${PLAN_STORAGE_PREFIX}${opts.accountKey}` : null;
        this.loadPlans();
    }

    // ── What a resting order will carry ──────────────────────────────────

    private loadPlans(): void {
        if (!this.planKey) return;
        try {
            const raw = localStorage.getItem(this.planKey);
            if (raw == null) return;
            const rows = JSON.parse(raw) as Record<string, PlannedLevels>;
            const now = Date.now();
            for (const [dealId, plan] of Object.entries(rows)) {
                if (now - plan.at < PLAN_KEEP_MS) this.plans.set(dealId, plan);
            }
        } catch (e) {
            /* Not fatal, and not silent: the orders concerned simply show no plan and cannot be
             * dragged, which is the honest state for an order whose plan is not known. */
            console.error('[midorii] could not read the stops and targets planned on Capital.com orders', e);
        }
    }

    private savePlans(): void {
        if (!this.planKey) return;
        try {
            localStorage.setItem(this.planKey, JSON.stringify(Object.fromEntries(this.plans)));
        } catch (e) {
            console.error('[midorii] could not store the stops and targets planned on Capital.com orders', e);
        }
    }

    private rememberPlan(dealId: string, stop: number | null, target: number | null): void {
        this.plans.set(dealId, { stop, target, at: Date.now() });
        this.savePlans();
    }

    /** The venue's rules for this instrument — sizes it will accept, and how far a stop may
     *  sit. Arrives asynchronously with the symbol's metadata, so it is set rather than given. */
    setDealing(dealing: CapitalDealing | null): void {
        this.dealing = dealing;
    }

    // ── TradingController ────────────────────────────────────────────────

    /**
     * The price a plan is measured against — the mid, where both sides are known.
     *
     * Neither side of the book is the right answer to "what is this worth": a buy pays the
     * ask and a sell receives the bid, and the chart's candles are drawn from the bid alone.
     * Sizing every trade off the bid made a buy's reference wrong by the whole spread and a
     * sell's right, which is the worst of the three available kinds of wrong — it is silent,
     * and it is one-sided. The mid is wrong by half a spread in both directions instead, and
     * the card beside the chart says what that half is worth.
     *
     * The venue still fills at its own price; nothing here is a promise about that.
     */
    price(): number {
        if (this.lastBid > 0 && this.lastAsk > 0) return (this.lastBid + this.lastAsk) / 2;
        return this.lastBid || this.lastAsk;
    }

    /** The two sides, for whoever needs the one that applies to their direction. */
    quote(): { bid: number; ask: number } | null {
        return this.lastBid > 0 && this.lastAsk > 0 ? { bid: this.lastBid, ask: this.lastAsk } : null;
    }

    /** Whether the venue would accept an order right now, as of the last read. */
    tradeable(): boolean {
        return this.marketStatus == null || this.marketStatus === 'TRADEABLE';
    }

    /** The venue's own word for what the market is doing, or null before the first read. */
    status(): string | null {
        return this.marketStatus;
    }

    /** The currency the account itself is denominated in. */
    accountCurrency(): string | null {
        return this.accountCcy;
    }

    /**
     * Whether what is on screen is known to be current.
     *
     * A failed read leaves the last figures in place — a dropped connection is not a closed
     * position — but leaving them there UNMARKED is the lie the quote card already refuses to
     * tell. So the state is reported, and whoever is drawing says so.
     */
    isStale(): boolean {
        return this.stale;
    }

    /** When the account was last read successfully. 0 before the first time. */
    readAt(): number {
        return this.lastReadAt;
    }

    /**
     * What the account is worth, as the venue states it: settled cash plus the open profit it
     * computes itself. Not a sum over positions — the venue charges financing and currency
     * conversion this app does not model, and its number is the one the money is in.
     */
    equity(): number {
        return this.balance;
    }

    /** What the venue says is open on this instrument, in full — the levels included, which
     *  is what the ladder and the chart both draw from. Satisfies `ControlledPosition`. */
    positions(): readonly LivePosition[] {
        return this.live;
    }

    /** How much is left to open something new with, after margin. */
    available(): number {
        return this.availableMargin;
    }

    /**
     * What share of a position's notional the venue holds against it, as a fraction.
     *
     * Capital.com states it as a percentage (`3.33` with `marginFactorUnit: 'PERCENTAGE'`),
     * and the unit is honoured rather than assumed: reading 3.33 as a fraction would size
     * every trade at a three-hundredth of what it should be. Undefined until the instrument's
     * rules have landed, or where the venue does not margin this instrument at all — and
     * undefined has to mean unknown, never "no margin required".
     */
    marginFactor(): number | undefined {
        const factor = this.dealing?.marginFactor;
        if (factor == null || !(factor > 0)) return undefined;
        const unit = this.dealing?.marginFactorUnit?.toUpperCase();
        if (unit === 'PERCENTAGE') return factor / 100;
        // An unrecognised unit is not something to guess the scale of.
        return undefined;
    }

    /**
     * Mark the account at the last traded price — the chart's own candle close, which on a
     * CFD feed is the BID. Used only until a two-sided quote arrives.
     */
    mark(price: number): void {
        if (price > 0 && this.lastBid === 0) this.lastBid = price;
    }

    /** Mark the account at both sides, from the venue's quote stream. */
    markQuote(bid: number, ask: number): void {
        if (bid > 0) this.lastBid = bid;
        if (ask > 0) this.lastAsk = ask;
    }

    order(spec: OrderSpec, created?: (confirmation: MidoriCapitalConfirmation) => void): void {
        if (spec.reduceOnly) {
            const position = this.live.find((p) => (
                (spec.positionId == null || p.id === spec.positionId)
                && (spec.side === 'sell' ? p.size > 0 : p.size < 0)
            ));
            if (!position || (spec.type != null && spec.type !== 'market')
                || !Number.isFinite(spec.size) || Math.abs(position.size) !== spec.size) {
                throw new Error('Capital.com supports only a full market reduce-only close; partial or resting reductions are refused.');
            }
            this.closeOne(position.id);
            return;
        }
        if (this.ownership?.uncertain) {
            throw new Error(
                'This bot has an order whose outcome could not be identified. Check the venue account '
                + 'and restart the bot only after the market has no ambiguous exposure.',
            );
        }
        if (this.ownership && (this.lastReadAt === 0 || this.stale || Date.now() - this.lastReadAt > 15_000)) {
            throw new Error(
                'The Capital.com account state is not current. The bot will not open another '
                + 'trade until positions, orders, and available funds can be read safely.',
            );
        }
        if (this.ownership && (this.pendingActions.size > 0
            || this.ownership.positions.size > this.live.length
            || this.ownership.orders.size > this.resting.length)) {
            throw new Error('A bot instruction is still being reconciled. No new entry is sent before its exposure is visible.');
        }
        if (this.ownership && !this.hedgingMode) throw new Error('Capital.com bots require hedging mode. Enable it at the venue before starting the bot.');
        this.requireOpenMarket();
        if (this.beforeEntry) {
            const stop = spec.bracket?.stopLoss;
            const reference = spec.type === 'limit' ? spec.limitPrice : spec.type === 'stop' ? spec.stopPrice
                : spec.side === 'buy' ? this.lastAsk : this.lastBid;
            if (!Number.isFinite(stop) || !(stop! > 0) || !Number.isFinite(reference) || !(reference! > 0)
                || (spec.side === 'buy' ? stop! >= reference! : stop! <= reference!)) {
                throw new Error('Capital.com bot entries require a valid protective stop on the loss side of the entry.');
            }
        }
        const size = this.venueSize(spec.size);
        if (spec.type === 'limit' || spec.type === 'stop') {
            this.rest(spec, size, created);
            return;
        }
        const payload = {
            epic: this.epic,
            direction: spec.side === 'buy' ? ('BUY' as const) : ('SELL' as const),
            size,
            /* Protection rides along on the way IN. Attaching it afterwards would leave the
             * position unprotected for as long as the second request takes — on a live
             * account, in a market that is moving. */
            ...(spec.bracket?.stopLoss != null ? { stopLevel: spec.bracket.stopLoss } : {}),
            ...(spec.bracket?.takeProfit != null ? { profitLevel: spec.bracket.takeProfit } : {}),
        };
        const what = `${spec.side === 'buy' ? 'Buying' : 'Selling'} ${size}`;
        /* Persist uncertainty BEFORE the asynchronous request leaves this call. If the app
         * closes before Capital.com answers, the next start must inspect the venue instead
         * of trusting an empty ownership set and orphaning a position that may have opened. */
        this.markOwnershipUncertain();
        let dispatched = false;
        this.submit(
            async () => {
                await this.beforeEntry?.();
                dispatched = true;
                return window.midori.capital.openPosition(payload, this.revision);
            },
            what,
            (confirmation) => {
                if (confirmation.accepted && confirmation.dealId) this.openedHere.add(confirmation.dealId);
                if (confirmation.accepted && confirmation.dealId && spec.bracket?.trailStop) this.trailAfterFill.set(confirmation.dealId, Date.now());
                this.resolveCreatedDeal(confirmation, 'position');
                created?.(confirmation);
            },
            () => this.settleUnknownCreate(dispatched),
        );
    }

    /**
     * Put an order on the book at a level, to fill later or not at all.
     *
     * Which of LIMIT and STOP the venue is told is the app's own `type`, unchanged: a buy
     * below the market is a limit and a buy above it is a stop, and the ticket has already
     * refused a level dropped on the wrong side (see `ticketRefusal`). Re-deciding it here
     * from the last price would disagree with that check the moment the market moved between
     * the two.
     */
    private rest(spec: OrderSpec, size: number, created?: (confirmation: MidoriCapitalConfirmation) => void): void {
        const level = spec.type === 'limit' ? spec.limitPrice : spec.stopPrice;
        if (level == null || !(level > 0)) throw new Error('A resting order needs a price to wait at.');
        const payload = {
            epic: this.epic,
            direction: spec.side === 'buy' ? ('BUY' as const) : ('SELL' as const),
            size,
            type: spec.type === 'limit' ? ('LIMIT' as const) : ('STOP' as const),
            level,
            ...(spec.bracket?.stopLoss != null ? { stopLevel: spec.bracket.stopLoss } : {}),
            ...(spec.bracket?.takeProfit != null ? { profitLevel: spec.bracket.takeProfit } : {}),
        };
        const what = `Resting a ${spec.side} ${spec.type} for ${size} at ${level}`;
        this.markOwnershipUncertain();
        let dispatched = false;
        this.submit(
            async () => {
                await this.beforeEntry?.();
                dispatched = true;
                return window.midori.capital.createOrder(payload, this.revision);
            },
            what,
            (confirmation) => {
                /* First, because `resolveCreatedDeal` can throw and the plan is true either way. */
                if (confirmation.accepted && confirmation.dealId) {
                    this.rememberPlan(confirmation.dealId, spec.bracket?.stopLoss ?? null, spec.bracket?.takeProfit ?? null);
                    if (spec.bracket?.trailStop) this.trailAfterFill.set(confirmation.dealId, Date.now());
                }
                this.resolveCreatedDeal(confirmation, 'order');
                created?.(confirmation);
            },
            () => this.settleUnknownCreate(dispatched),
        );
    }

    /** Take a resting order off the book. */
    /**
     * Move a working order to a new level — what a drag on its line reaches.
     *
     * One field, because this venue takes the order's level as one number whatever kind it is;
     * the stop and profit attached to it are left exactly as they were, which is what dragging
     * the ENTRY of a pending order means.
     */
    moveOrder(orderId: number, price: number): void {
        const order = this.resting.find((o) => o.id === orderId);
        if (!order) throw new Error('That order is no longer working — it may have filled or been cancelled.');
        this.requireOpenMarket();
        /* The plan travels with the entry, in the SAME amend. Its levels are prices, so an entry
         * moved alone would leave them where they were and change the distances somebody
         * planned; and stated together because what the venue does with a level an amend leaves
         * out is not documented. An order whose plan is not known is moved as it always was. */
        const plan = this.plans.get(order.dealId);
        const shift = price - order.price;
        const stop = plan?.stop != null ? clean(plan.stop + shift) : null;
        const target = plan?.target != null ? clean(plan.target + shift) : null;
        this.submit(
            () => window.midori.capital.amendOrder({
                dealId: order.dealId,
                level: price,
                ...(stop != null ? { stopLevel: stop } : {}),
                ...(target != null ? { profitLevel: target } : {}),
            }, this.revision),
            'Moving the order',
            (confirmation) => {
                if (confirmation.accepted && plan) this.rememberPlan(order.dealId, stop, target);
            },
        );
    }

    /**
     * Change the stop or target a resting order carries — what a drag on its planned line
     * reaches.
     *
     * Only for an order this app placed: the venue's list does not say what a resting order
     * carries, so for any other there is nothing to keep of the level that was NOT dragged, and
     * an amend that names one level may or may not clear the other. Refused rather than risked.
     * The whole plan goes in each amend for the same reason, and a level is never taken off here
     * — what an absent one means to the venue is exactly what is not known.
     */
    protectOrder(orderId: number, levels: ProtectionLevels): void {
        const order = this.resting.find((o) => o.id === orderId);
        if (!order) throw new Error('That order is no longer working — it may have filled or been cancelled.');
        const plan = this.plans.get(order.dealId);
        if (!plan) {
            throw new Error('This order was not placed here, so its stop and target cannot be changed from the chart.');
        }
        this.requireOpenMarket();
        const stop = 'stopLoss' in levels ? levels.stopLoss ?? null : plan.stop;
        const target = 'takeProfit' in levels ? levels.takeProfit ?? null : plan.target;
        if ((stop == null && plan.stop != null) || (target == null && plan.target != null)) {
            throw new Error('A stop or target cannot be taken off a resting order from here — cancel the order and place it again.');
        }
        if (stop != null) assertOrderLevel('stop', order.side, order.price, stop);
        if (target != null) assertOrderLevel('target', order.side, order.price, target);
        this.submit(
            () => window.midori.capital.amendOrder({
                dealId: order.dealId,
                level: order.price,
                ...(stop != null ? { stopLevel: stop } : {}),
                ...(target != null ? { profitLevel: target } : {}),
            }, this.revision),
            'Moving the level',
            (confirmation) => {
                if (confirmation.accepted) this.rememberPlan(order.dealId, stop, target);
            },
        );
    }

    cancelOrder(orderId: number): void {
        const order = this.resting.find((o) => o.id === orderId);
        if (!order) throw new Error('That order is no longer on the book.');
        this.submit(
            () => window.midori.capital.cancelOrder(order.dealId, this.revision),
            'Cancelling the order',
            (confirmation) => {
                if (confirmation.accepted) this.forgetWorkingOrder(order.dealId);
            },
        );
    }

    /** Cancel the exact confirmed id, including before the next book read exposes it. */
    cancelWorkingDeal(dealId: string, complete?: () => void): void {
        if (!this.ownership?.orders.has(dealId) && !this.resting.some((o) => o.dealId === dealId)) {
            throw new Error('This working order is not owned by this account controller.');
        }
        this.submit(
            () => window.midori.capital.cancelOrder(dealId, this.revision),
            'Cancelling the order',
            (confirmation) => {
                if (confirmation.accepted) this.forgetWorkingOrder(dealId);
                complete?.();
            },
            complete,
        );
    }

    hasWorkingDeal(dealId: string): boolean {
        return this.ownership?.orders.has(dealId) === true || this.resting.some((o) => o.dealId === dealId);
    }

    /** Take every resting order off the book. Open positions are untouched. */
    cancelAll(): void {
        for (const order of this.resting) {
            this.submit(
                () => window.midori.capital.cancelOrder(order.dealId, this.revision),
                'Cancelling the order',
                (confirmation) => {
                    if (confirmation.accepted) this.forgetWorkingOrder(order.dealId);
                },
            );
        }
    }

    /** What is waiting on the book right now. */
    orders(): readonly RestingOrder[] {
        return this.resting;
    }

    /**
     * What is open and what is waiting, as the dock reads it — for a list, never for a
     * decision.
     *
     * The same rows a paper account paints, built from the venue's answer instead of an
     * engine's. The open figure is the venue's own `upl` rather than one computed from the
     * last price: it is the number the money is in, financing and conversion included.
     */
    book(): TradeBook {
        return venueBook(this.live, this.resting, (p) => p.upl, (p) => this.breakEvenRefusal(p.id));
    }

    /**
     * What one point of price movement is worth, per unit, in the account's money — or null
     * where it cannot be said honestly.
     *
     * Two ways to know it, and nothing else counts as knowing.
     *
     * Bots use only the stated lot value in matching account currency. Profit-derived
     * estimates can include financing and must not determine automated risk sizing.
     *
     * For chart estimates, a position that has MOVED states it approximately: the venue's own unrealized figure divided by
     * the distance travelled is the factor, and it already carries whatever conversion the
     * venue applied. That is the best answer and it wins.
     *
     * Before any position has moved, the venue's own lot size is the answer — but only where
     * the instrument books its results in the money the account is held in. A euro account
     * trading a dollar-denominated index converts at a rate this app is never told, and
     * `lotSize` alone would then be out by that rate. So that case stays null rather than
     * guessing, and the ticket goes on measuring in points there exactly as it did before,
     * until the first position teaches it the real factor.
     */
    pointValue(): number | null {
        if (!this.ownership && this.learnedPerPoint != null) return this.learnedPerPoint;
        const lot = this.dealing?.lotSize;
        const instrument = this.dealing?.currency;
        if (lot == null || !Number.isFinite(lot) || !(lot > 0) || instrument == null || this.accountCcy == null) return null;
        return instrument.toUpperCase() === this.accountCcy.toUpperCase() ? lot : null;
    }

    /**
     * The size grid this instrument deals on, for whoever has to show a size before sending it.
     *
     * Only the two fields a ticket can act on, and only where the venue has stated them —
     * an empty object rather than nulls, so spreading it onto an account leaves the fields
     * absent rather than present and meaningless.
     */
    dealingRules(): { sizeStep?: number; minSize?: number } {
        const step = this.dealing?.sizeIncrement;
        const min = this.dealing?.minSize;
        return {
            ...(step != null && step > 0 ? { sizeStep: step } : {}),
            ...(min != null && min > 0 ? { minSize: min } : {}),
        };
    }

    /**
     * The largest size at or below `size` this instrument deals in, or 0 where none is.
     *
     * For whoever has to SHOW the number before it is sent. {@link venueSize} is the guard on
     * the way out and rounds to the nearest grid point, which is right for a size somebody
     * typed; this one only ever goes down, because the sizes it is asked about were worked out
     * from a risk and raising one raises what the trade loses at its stop.
     *
     * No point value to go with it: on this venue what a point is worth can only be learned
     * from a position that has already moved — see {@link pointValueOf} — so the ticket goes on
     * measuring in points here rather than being handed a one that might be wrong.
     */
    sizeOnGrid(size: number): number {
        const step = this.dealing?.sizeIncrement;
        const min = this.dealing?.minSize;
        const out = step != null && step > 0
            ? Number((Math.floor((size + step * 1e-9) / step) * step).toFixed(8))
            : size;
        if (!(out > 0)) return 0;
        return min != null && out < min ? 0 : out;
    }

    /**
     * Refuse before sending, where the venue would refuse on arrival.
     *
     * Forex is shut all weekend, and an instrument can go close-only at any time. The venue
     * says no either way; asking here turns a round trip and a code into an answer given at
     * the moment of the press, in words about the market rather than about the request.
     */
    private requireOpenMarket(): void {
        if (this.tradeable()) return;
        throw new Error(
            this.marketStatus === 'CLOSED'
                ? 'The market is closed — nothing can be sent until it opens.'
                : `The venue has this market on ${this.marketStatus}, which does not accept new orders.`,
        );
    }

    protect(levels: ProtectionLevels, positionId?: number | null): void {
        const position = this.find(positionId);
        if (!position) throw new Error('That position is no longer open.');
        /* BOTH sides go on every amend, and this is the correction of an assumption that
         * cost a stop: `PUT /positions` REPLACES the protection set rather than patching it,
         * so a body naming only the target is a body that silently takes the stop off. The
         * untouched side is re-sent exactly as it stands and only an explicit null removes
         * anything — re-stating a level the venue already holds is the cheap risk here, and
         * losing a stop because nobody mentioned it is the expensive one. */
        const profitLevel = 'takeProfit' in levels ? levels.takeProfit ?? null : position.takeProfit;
        const dealId = position.dealId;
        /* A trailing stop has to be re-sent as a trail, or the amend turns it into a fixed stop
         * at wherever it has trailed to. Where the distance is not known — a trail set before a
         * restart, or on the venue's own platform — the amend is refused rather than letting
         * that happen without a word. */
        if (position.trailing && !('stopLoss' in levels)) {
            const stopDistance = this.trailDistances.get(dealId);
            if (stopDistance == null) {
                throw new Error(
                    'This position trails its stop at a distance the venue does not report back. '
                    + 'Set the stop or the trail again first — changing the target now would replace the trail with a fixed stop.',
                );
            }
            this.submit(
                () => window.midori.capital.amendPosition({ dealId, trailingStop: true, stopDistance, profitLevel }, this.revision),
                'Moving the level',
            );
            return;
        }
        const stopLevel = 'stopLoss' in levels ? levels.stopLoss ?? null : position.stopLoss;
        this.submit(
            () => window.midori.capital.amendPosition({
                dealId,
                stopLevel,
                profitLevel,
                // A level set on a trailing stop fixes it there, and says so to the venue.
                ...(position.trailing ? { trailingStop: false } : {}),
            }, this.revision),
            'Moving the level',
            (confirmation) => {
                if (confirmation.accepted && 'stopLoss' in levels) this.trailDistances.delete(dealId);
            },
        );
    }

    /**
     * Turn the fixed stop of a deal asked to trail into the venue's trail, at the distance the
     * stop stands from the fill. Waits for a read that shows the position with its stop on it;
     * a request older than an hour is dropped — the order was cancelled or never filled.
     */
    private trailFilled(rows: ReadonlyArray<{ position: { dealId: string; level: number; stopLevel?: number | null; workingOrderId?: string | null; trailingStop?: boolean } }>): void {
        if (this.trailAfterFill.size === 0) return;
        for (const row of rows) {
            const { dealId, level, stopLevel, workingOrderId, trailingStop } = row.position;
            const key = this.trailAfterFill.has(dealId) ? dealId
                : workingOrderId && this.trailAfterFill.has(workingOrderId) ? workingOrderId : null;
            if (key == null || trailingStop === true) continue;
            if (stopLevel == null || !(Math.abs(level - stopLevel) > 0)) continue;
            this.trailAfterFill.delete(key);
            const distance = Math.abs(level - stopLevel);
            /* After this read has settled: trailing is an instruction of its own, sent through
             * the same queue as any other, and the position it addresses must be the one drawn. */
            setTimeout(() => {
                const position = this.live.find((p) => p.dealId === dealId);
                if (!position) return;
                try {
                    this.setTrailing(distance, position.id);
                } catch (e) {
                    this.notify(`The ${this.epic} stop could not be set to trail — it stays where it is. ${e instanceof Error ? e.message : String(e)}`, 'error');
                }
            }, 0);
        }
        const stale = Date.now() - 60 * 60_000;
        for (const [key, at] of this.trailAfterFill) if (at < stale) this.trailAfterFill.delete(key);
    }

    /**
     * Trail the stop `distance` behind the market, keeping the target where it is.
     *
     * The venue's own trailing stop — it follows the price on the venue's side, whether or not
     * this app is running. It has to be enabled for the account on the platform; where it is
     * not, the venue refuses and the refusal is shown.
     */
    setTrailing(distance: number, positionId?: number | null): void {
        const position = this.find(positionId);
        if (!position) throw new Error('That position is no longer open.');
        if (!(distance > 0)) throw new Error('A trail needs a distance above zero.');
        const dealId = position.dealId;
        this.submit(
            () => window.midori.capital.amendPosition({
                dealId,
                trailingStop: true,
                stopDistance: distance,
                profitLevel: position.takeProfit,
            }, this.revision),
            'Trailing the stop',
            (confirmation) => {
                if (confirmation.accepted) this.trailDistances.set(dealId, distance);
            },
        );
    }

    /**
     * Why break-even is refused right now, or null when it can be done.
     *
     * Measured against the price the position would CLOSE at — the bid for a long, the ask for
     * a short — because a stop at the entry on the wrong side of that price is one the venue
     * refuses, and one exactly on it closes the trade at once.
     */
    breakEvenRefusal(positionId?: number | null): string | null {
        const position = this.find(positionId);
        if (!position) return 'That position is no longer open.';
        const exit = position.exitPrice;
        if (!(exit > 0)) return 'No price yet.';
        const inProfit = position.size > 0 ? exit > position.entryPrice : exit < position.entryPrice;
        if (!inProfit) return 'The trade is not in profit yet.';
        if (position.stopLoss != null && !position.trailing
            && Math.abs(position.stopLoss - position.entryPrice) <= Math.abs(position.entryPrice) * 1e-9) {
            return 'The stop is already at entry.';
        }
        return null;
    }

    /** Move the stop to the entry price, keeping the target. */
    breakEven(positionId?: number | null): void {
        const refusal = this.breakEvenRefusal(positionId);
        if (refusal) throw new Error(refusal);
        const position = this.find(positionId)!;
        this.protect({ stopLoss: position.entryPrice }, position.id);
    }

    closeOne(positionId: number): void {
        const position = this.find(positionId);
        if (!position) throw new Error('That position is no longer open.');
        const dealId = position.dealId;
        this.submit(
            () => window.midori.capital.closePosition(dealId, this.revision),
            'Closing the position',
            /* The fill the venue reports back, kept for the journal: this is the one exit
             * price that is a fact rather than an estimate, and it exists only here. */
            (confirmation) => {
                if (confirmation.accepted && confirmation.level != null) {
                    this.ownExits.set(dealId, { price: confirmation.level, at: Date.now() });
                }
                if (confirmation.accepted) this.forgetPosition(dealId);
            },
        );
    }

    /** Ask the venue what is true and redraw from the answer. */
    refreshVisuals(): void {
        this.pushState();
        void this.reconcile();
    }

    /** Hand over the native indicator that draws this account's positions. */
    attachIndicator(handle: VisualsSink): void {
        this.indicator = handle;
        this.pushState();
    }

    /**
     * What the chart draws, built from the venue's own answer.
     *
     * Not {@link visualState}, which reads an engine: there is no engine here. The shape is
     * the same so the same indicator draws both, but two of its figures cannot be filled in
     * and are left null rather than invented — R needs the risk a trade OPENED with, and a
     * venue does not record one. Executions are likewise absent: the venue reports positions,
     * not the prints that made them.
     */
    private pushState(): void {
        if (!this.indicator) return;
        const state: ReplayVisualState = {
            positions: this.live.map((p) => {
                /* Points alone are not money: a point of US500 is a dollar and a point of a
                 * EUR account is not, and one unit of an instrument is not always one point of
                 * it. Both corrections live in the one factor below, so a level says what it is
                 * worth in the money the account is actually kept in. */
                const perPoint = this.pointValue();
                const at = (level: number | null): number | null => (
                    level == null || perPoint == null ? null : (level - p.entryPrice) * p.size * perPoint
                );
                return {
                    id: p.id,
                    side: p.size > 0 ? ('buy' as const) : ('sell' as const),
                    entryPrice: p.entryPrice,
                    entryTime: p.openedAt,
                    stopPrice: p.stopLoss,
                    targetPrice: p.takeProfit,
                    size: Math.abs(p.size),
                    // The venue's own unrealized figure, not one computed from the last price.
                    openPnl: p.upl,
                    stopPnl: at(p.stopLoss),
                    targetPnl: at(p.takeProfit),
                    openR: null,
                    stopR: null,
                    targetR: null,
                };
            }),
            // A working order's level is amendable on this venue — see `moveOrder`.
            ordersMovable: true,
            orders: this.resting.map((o) => {
                const perPoint = this.pointValue();
                const toward = o.side === 'buy' ? 1 : -1;
                // Worth measured from where the ORDER waits: it has no fill yet.
                const worth = (level: number): number | null => (
                    perPoint == null ? null : (level - o.price) * toward * o.size * perPoint
                );
                return {
                    id: o.id, side: o.side, price: o.price, tag: o.kind,
                    ...(o.stopLoss != null ? { stopPrice: o.stopLoss, stopPnl: worth(o.stopLoss) } : {}),
                    ...(o.takeProfit != null ? { targetPrice: o.takeProfit, targetPnl: worth(o.takeProfit) } : {}),
                    ...(o.planned ? { levelsMovable: true } : {}),
                };
            }),
            fills: [],
            currency: this.accountCcy,
        };
        this.indicator.setInputs({ [STATE_INPUT]: JSON.stringify(state) });
    }

    // ── the venue ────────────────────────────────────────────────────────

    /** Begin following the account. Safe to call again. Resolves whether the initial account
     *  read succeeded, so an unattended caller can refuse to arm on unknown state. */
    start(): Promise<boolean> {
        if (this.timer) return Promise.resolve(this.lastReadAt > 0 && !this.stale);
        /* Only when nothing is being read: a slow answer is not a reason to queue another read
         * behind it, which is what asking would do. */
        this.timer = setInterval(() => { if (!this.reading) void this.reconcile(); }, RECONCILE_MS);
        return this.reconcile();
    }

    /** Stop following it. The account itself is untouched — this is a screen going away. */
    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /**
     * Read back what the venue holds, and redraw from it.
     *
     * Everything is taken from the answer, including positions this app never opened — the
     * same account can be traded from a phone, and a position the chart does not draw is one
     * a person cannot see they are carrying.
     */
    /**
     * Read the venue, once at a time — and once MORE if something asked while it was running.
     *
     * The read in flight may have left before the change that prompted this call landed, so
     * answering with "already reading" would show the state from just before an order and
     * keep it there until the next beat. The asker is handed the running read, which now ends
     * with one more, and so is answered with what that later read found.
     */
    private reconcile(): Promise<boolean> {
        if (this.reading) {
            this.rereadWanted = true;
            return this.reading;
        }
        const run = (async (): Promise<boolean> => {
            let ok: boolean;
            do {
                this.rereadWanted = false;
                ok = await this.readVenue();
            } while (this.rereadWanted);
            return ok;
        })().finally(() => { this.reading = null; });
        this.reading = run;
        return run;
    }

    private async readVenue(): Promise<boolean> {
        try {
            if (this.revision != null) await this.requireConnection();
            const [account, positions, working, market, preferences] = await Promise.all([
                window.midori.capital.account(),
                window.midori.capital.positions(),
                window.midori.capital.workingOrders(),
                /* Read every time rather than cached with the instrument's other metadata:
                 * this is the one field there that CHANGES — forex shuts on Friday evening —
                 * and a cached "TRADEABLE" is exactly the answer that would be wrong. */
                window.midori.capital.marketInfo(this.epic).catch(() => null),
                this.ownership ? window.midori.capital.preferences() : Promise.resolve(null),
            ]);
            if (this.ownedAccountId && account?.accountId !== this.ownedAccountId) {
                throw new Error('The Capital.com trading account changed. This bot cannot manage the new account.');
            }
            if (this.revision != null) await this.requireConnection();
            if (this.ownership) {
                if (!account || ![account.balance?.balance, account.balance?.profitLoss, account.balance?.available].every(Number.isFinite) || !account.currency) {
                    throw new Error('The Capital.com account returned invalid funds or currency. Entries are blocked.');
                }
                this.hedgingMode = preferences?.hedgingMode === true;
                if (!this.hedgingMode) throw new Error('Capital.com bots require hedging mode. Enable it at the venue before starting the bot.');
                if (!market?.snapshot?.marketStatus) {
                    throw new Error('The Capital.com market state is unavailable. Entries are blocked.');
                }
            }
            if (!Array.isArray(positions) || !Array.isArray(working)
                || positions.some(row => typeof row?.position?.dealId !== 'string' || !row.position.dealId
                    || typeof row.market?.epic !== 'string' || !row.market.epic
                    || !['BUY', 'SELL'].includes(row.position.direction)
                    || !Number.isFinite(row.position.size) || row.position.size <= 0
                    || !Number.isFinite(row.position.level) || row.position.level <= 0
                    || !Number.isFinite(row.market.bid) || !Number.isFinite(row.market.offer)
                    || row.market.bid <= 0 || row.market.offer < row.market.bid)
                || working.some(row => typeof row?.workingOrderData?.dealId !== 'string' || !row.workingOrderData.dealId
                    || typeof row.workingOrderData.epic !== 'string' || !row.workingOrderData.epic
                    || !['BUY', 'SELL'].includes(row.workingOrderData.direction)
                    || !['LIMIT', 'STOP'].includes(row.workingOrderData.orderType)
                    || !Number.isFinite(row.workingOrderData.orderSize) || row.workingOrderData.orderSize <= 0
                    || !Number.isFinite(row.workingOrderData.orderLevel) || row.workingOrderData.orderLevel <= 0)
                || new Set(positions.map(row => row.position.dealId)).size !== positions.length
                || new Set(working.map(row => row.workingOrderData.dealId)).size !== working.length) {
                throw new Error('Capital.com returned an invalid exposure snapshot. Ownership is unchanged and entries are blocked.');
            }
            if (account) {
                this.balance = account.balance.balance + account.balance.profitLoss;
                this.availableMargin = account.balance.available;
                this.accountCcy = account.currency ?? null;
            }
            const marketPositions = positions.filter((p) => p.market.epic === this.epic);
            let ownershipChanged = false;
            if (this.ownership) {
                /* A filled working order becomes a position under a new deal id. The position
                 * keeps the order id it came from, which is the only documented, durable link
                 * between the two books. */
                for (const row of marketPositions) {
                    const source = row.position.workingOrderId;
                    if (!source || !this.ownership.orders.has(source)) continue;
                    if (!this.ownership.positions.has(row.position.dealId)) {
                        this.ownership.positions.add(row.position.dealId);
                        ownershipChanged = true;
                    }
                    this.seenOwnedPositions.add(row.position.dealId);
                    this.seenOwnedOrders.delete(source);
                    if (this.ownership.orders.delete(source)) ownershipChanged = true;
                }
            }

            this.trailFilled(marketPositions);
            const before = this.live;
            const firstRead = this.lastReadAt === 0;
            this.live = marketPositions
                .filter((p) => !this.ownership || this.ownership.positions.has(p.position.dealId))
                .map((p) => this.toLive(p));
            /* Learned here, where the positions are READ, rather than where they are drawn.
             * It used to happen inside the state push, which meant an account with no chart
             * indicator attached never learned what a point was worth — a figure the ticket
             * needs whether or not anything is being painted. */
            for (const position of this.live) this.learnPerPoint(position);
            const open = new Set(this.live.map((p) => p.dealId));
            for (const dealId of open) this.seenOwnedPositions.add(dealId);
            /* Anything that was open a moment ago and is not now has ENDED — by a stop, a
             * target, or this app's own close button. Recorded here rather than where the
             * close was requested, because most closures are not requested by anyone here:
             * a stop firing overnight is the commonest trade there is, and it would be
             * missing from a journal that only wrote down what it had asked for. */
            /* A deal id that was not there at the last read is a fill, wherever it came from.
             * The first read is the state of the account, not news. */
            if (!firstRead && !this.silent) {
                const fresh = this.live.filter((p) => !before.some((b) => b.dealId === p.dealId));
                if (fresh.length > 0) chime('fill');
                for (const p of fresh) {
                    // A deal this app just opened was reported by the press itself, with its fill price.
                    if (this.openedHere.has(p.dealId)) continue;
                    this.notify(`Filled — ${p.size > 0 ? 'long' : 'short'} ${Math.abs(p.size)} ${this.epic} at ${p.entryPrice}`, 'success');
                }
            }
            for (const gone of before) {
                if (open.has(gone.dealId)) continue;
                if (!this.silent) {
                    chime('close');
                    /* No result in it: the venue has not stated one, and an estimate in a toast
                     * would be read as the figure. The journal settles the real one later. A close
                     * this app asked for was reported with its fill when it was pressed. */
                    if (!this.ownExits.has(gone.dealId)) {
                        this.notify(`Closed ${gone.size > 0 ? 'long' : 'short'} ${Math.abs(gone.size)} ${this.epic}`, 'info');
                    }
                }
                this.openedHere.delete(gone.dealId);
                this.trailDistances.delete(gone.dealId);
                this.record(gone);
                if (this.ownership?.positions.delete(gone.dealId)) ownershipChanged = true;
                this.seenOwnedPositions.delete(gone.dealId);
            }
            // Numbers for positions that are gone are dropped, so a long session does not
            // accumulate them — and a dealId never comes back once the venue has closed it.
            for (const dealId of this.ids.keys()) if (!open.has(dealId)) this.ids.delete(dealId);
            if (this.ownership) {
                for (const dealId of [...this.ownership.positions]) {
                    if (this.seenOwnedPositions.has(dealId) && !open.has(dealId)) {
                        this.ownership.positions.delete(dealId);
                        this.seenOwnedPositions.delete(dealId);
                        ownershipChanged = true;
                    }
                }
            }

            const marketOrders = working.filter((o) => o.workingOrderData.epic === this.epic);
            this.resting = marketOrders
                .filter((o) => !this.ownership || this.ownership.orders.has(o.workingOrderData.dealId))
                .map((o) => this.toResting(o));
            const waiting = new Set(this.resting.map((o) => o.dealId));
            for (const dealId of waiting) this.seenOwnedOrders.add(dealId);
            /* A plan is kept until its order has been seen on the venue's list and is then gone —
             * filled, cancelled or expired. Not before: the first read after a placement often
             * trails the confirmation, and a plan dropped then would be one the order never gets
             * back. Read off the venue's WHOLE list, not the bot-filtered one above. */
            const listed = new Set(working.map((o) => o.workingOrderData.dealId));
            let planChanged = false;
            for (const dealId of [...this.plans.keys()]) {
                if (listed.has(dealId)) this.plansSeen.add(dealId);
                else if (this.plansSeen.has(dealId)) {
                    this.plans.delete(dealId);
                    this.plansSeen.delete(dealId);
                    planChanged = true;
                }
            }
            if (planChanged) this.savePlans();
            for (const dealId of this.orderIds.keys()) if (!waiting.has(dealId)) this.orderIds.delete(dealId);
            /* The two endpoint reads are not atomic: a fill can disappear from the order
             * snapshot before its position appears. Keep the source id until a linked fill
             * or confirmed cancellation resolves it; missing exposure blocks new entries. */
            if (ownershipChanged) this.publishOwnership();

            if (market?.snapshot) {
                this.marketStatus = market.snapshot.marketStatus;
                // The venue's own two sides, which the candle feed does not carry.
                this.markQuote(market.snapshot.bid, market.snapshot.offer);
            }
            if (market) this.dealing = capitalDealingRules(market);
            this.lastReadAt = Date.now();
            this.stale = false;
            this.pushState();
            this.onChange?.();
            return true;
        } catch (err: unknown) {
            /* A failed reconcile leaves the LAST known state on screen rather than emptying
             * the chart: a dropped connection is not a closed position, and drawing it as one
             * is the more alarming of the two lies. */
            console.warn('[midorii] could not read the Capital.com account', err);
            /* Marked rather than hidden. The figures stay on screen because they are the last
             * true ones, and the card says they are no longer being confirmed — the same
             * bargain the quote card strikes when its stream goes quiet. */
            this.stale = true;
            this.onChange?.();
            return false;
        }
    }

    private toLive(row: MidoriCapitalPosition): LivePosition {
        const { dealId, direction, size, level, stopLevel, profitLevel, upl, currency, trailingStop } = row.position;
        // A short is closed by buying, so it is marked at the ask; a long at the bid.
        const exitPrice = direction === 'SELL' ? row.market.offer : row.market.bid;
        let id = this.ids.get(dealId);
        if (id == null) {
            id = this.nextId++;
            this.ids.set(dealId, id);
        }
        return {
            id,
            dealId,
            openedAt: Date.parse(`${row.position.createdDateUTC}Z`) || Date.now(),
            // Signed for the chart, which reads direction off the sign; the venue has no
            // negative sizes and says BUY or SELL instead.
            size: direction === 'SELL' ? -size : size,
            entryPrice: level,
            exitPrice,
            stopLoss: stopLevel,
            takeProfit: profitLevel,
            upl: upl ?? 0,
            currency: currency ?? null,
            trailing: trailingStop === true || this.trailDistances.has(dealId),
        };
    }

    /**
     * Write one ended position into the journal.
     *
     * Exact where this app closed it — the confirmation carried the fill price, and the
     * result follows from it arithmetically. Estimated otherwise, from the last price seen
     * and the last unrealized figure the venue gave: those are the closest honest answer
     * available between reads, and they are MARKED as estimates rather than presented as the
     * venue's own. A journal that quietly guesses is one nobody can audit later.
     */
    private record(gone: LivePosition): void {
        if (!this.onTradeClosed) return;
        const own = this.ownExits.get(gone.dealId);
        this.ownExits.delete(gone.dealId);

        const exitPrice = own?.price ?? this.price();
        const size = Math.abs(gone.size);
        const netPnl = own
            // Direction-aware: a short makes money as the price falls.
            ? (exitPrice - gone.entryPrice) * gone.size
            : gone.upl;

        this.onTradeClosed({
            id: gone.dealId,
            symbol: this.epic,
            side: gone.size > 0 ? 'long' : 'short',
            size,
            entryPrice: gone.entryPrice,
            exitPrice,
            openedAt: gone.openedAt,
            closedAt: own?.at ?? Date.now(),
            netPnl,
            /* Not known from anything the venue reports here. Zero is wrong for a CFD, which
             * is why it is stated as unknown-and-not-charged rather than dressed up: the
             * transaction history is where the real cost of a trade lives. */
            fees: 0,
            estimated: !own,
            live: this.isLive,
            exitTag: own ? 'manual' : null,
            currency: gone.currency,
        });
    }

    private toResting(row: MidoriCapitalWorkingOrder): RestingOrder {
        const { dealId, direction, orderSize, orderLevel, orderType } = row.workingOrderData;
        let id = this.orderIds.get(dealId);
        if (id == null) {
            id = this.nextId++;
            this.orderIds.set(dealId, id);
        }
        const plan = this.plans.get(dealId);
        return {
            id,
            dealId,
            side: direction === 'SELL' ? 'sell' : 'buy',
            price: orderLevel,
            size: orderSize,
            kind: orderType === 'STOP' ? 'stop' : 'limit',
            ...(plan?.stop != null ? { stopLoss: plan.stop } : {}),
            ...(plan?.target != null ? { takeProfit: plan.target } : {}),
            ...(plan ? { planned: true } : {}),
        };
    }

    private find(positionId?: number | null): LivePosition | null {
        if (positionId == null) return this.live[0] ?? null;
        return this.live.find((p) => p.id === positionId) ?? null;
    }

    /**
     * Send one instruction and put the venue's verdict in front of the person, whichever way
     * it went.
     *
     * This is the whole reason a live account needs a `notify` at all: the answer arrives
     * after the call that caused it has returned, so a refusal has nowhere else to go. It is
     * named after the action so a rejection landing seconds later is still attached to the
     * press that caused it.
     */
    private async send(
        run: () => Promise<MidoriCapitalConfirmation>,
        what: string,
        observe?: (confirmation: MidoriCapitalConfirmation) => void,
        onUnknownOutcome?: () => void,
    ): Promise<void> {
        try {
            if (this.revision != null) await this.requireConnection();
            const confirmation = await run();
            observe?.(confirmation);
            if (!confirmation.accepted) {
                this.notify(refusalMessage(confirmation.reason, what), 'error');
            } else if (confirmation.level != null) {
                this.notify(`${what} — filled at ${confirmation.level}`, 'success');
            } else {
                this.notify(`${what} — done`, 'success');
            }
        } catch (err: unknown) {
            onUnknownOutcome?.();
            // A request that never got a verdict, which is NOT a refusal: something may well
            // be open. The message from below says so, and it is the one to show.
            this.notify(err instanceof Error ? err.message : String(err), 'error');
        }
        // Either way, the venue is the truth — go and read it rather than assuming.
        await this.reconcile();
    }

    private async requireConnection(): Promise<void> {
        const environment = await window.midori.capital.environment();
        if (!environment.configured || environment.revision !== this.revision || environment.env !== this.ownedEnvironment) {
            throw new Error('The Capital.com connection changed. Stop and explicitly restart this bot on the current account.');
        }
    }

    /** Track one venue instruction so a bot can wait for all delivered work before its
     *  runtime state is considered safely stored. */
    private submit(
        run: () => Promise<MidoriCapitalConfirmation>,
        what: string,
        observe?: (confirmation: MidoriCapitalConfirmation) => void,
        onUnknownOutcome?: () => void,
    ): void {
        const action = this.send(run, what, observe, onUnknownOutcome);
        this.pendingActions.add(action);
        void action.then(
            () => this.pendingActions.delete(action),
            () => this.pendingActions.delete(action),
        );
    }

    /** Whether an instruction is still waiting for its verdict and the read that follows. */
    get busy(): boolean {
        return this.pendingActions.size > 0;
    }

    /** Wait until every instruction already sent has received its verdict and the venue
     *  account has been read back. No new instruction is created here. */
    async settle(): Promise<void> {
        while (this.pendingActions.size > 0) {
            await Promise.all([...this.pendingActions]);
        }
    }

    /** Resolve the uncertainty recorded before a create left for the venue. */
    private resolveCreatedDeal(
        confirmation: MidoriCapitalConfirmation,
        kind: 'position' | 'order',
    ): void {
        if (!this.ownership) return;
        if (!confirmation.accepted) {
            if (this.ownership.uncertain) {
                this.ownership.uncertain = false;
                this.publishOwnership();
            }
            return;
        }
        if (!confirmation.dealId) {
            this.markOwnershipUncertain();
            throw new Error(
                `Capital.com accepted the ${kind} but returned no deal id. `
                + 'The bot is blocked from new entries until the account can be checked safely.',
            );
        }
        const target = kind === 'position' ? this.ownership.positions : this.ownership.orders;
        const changed = !target.has(confirmation.dealId) || this.ownership.uncertain;
        target.add(confirmation.dealId);
        this.ownership.uncertain = false;
        if (changed) this.publishOwnership();
    }

    private markOwnershipUncertain(): void {
        if (!this.ownership || this.ownership.uncertain) return;
        this.ownership.uncertain = true;
        this.publishOwnership();
    }

    /**
     * A create ended without a verdict.
     *
     * Only a request that was handed to the venue client can have opened anything. One that
     * failed before that — the connection check, or the durable write that has to land
     * first — provably sent nothing, and the uncertainty recorded ahead of it is taken back.
     * `order` refuses while an earlier uncertainty stands, so the flag cleared here is
     * always this create's own.
     */
    private settleUnknownCreate(dispatched: boolean): void {
        if (dispatched) {
            this.markOwnershipUncertain();
            return;
        }
        if (!this.ownership?.uncertain) return;
        this.ownership.uncertain = false;
        this.publishOwnership();
    }

    /**
     * What one point of movement is worth on this position, in the ACCOUNT's money.
     *
     * Read off the venue's own arithmetic rather than computed. `upl` is what Capital.com
     * says the position is worth right now, in account currency; `(exit − entry) × size` is
     * how far it has travelled, in points. Their ratio is everything that sits between the
     * two — the contract size, and the rate between the instrument’s currency and the
     * account's — and neither has to be known here, fetched, or kept up to date. That is the
     * whole reason for doing it this way: this app has no FX feed and should not grow one to
     * put a number on a label.
     *
     * Only taken when the position has actually moved: near breakeven the division says
     * nothing. Kept once taken, because it does not change while a position is open — the
     * size is fixed and so is the contract. Null until then, and a level with no figure
     * beside it is the honest thing to draw; a figure from a division by nearly nothing is
     * not.
     *
     * One caveat, stated rather than buried: `upl` carries whatever financing the venue has
     * already charged, so a position held over several nights implies a slightly stale rate.
     * It is right to the cent on the day a trade is taken.
     */
    /**
     * Take what `p` can teach about the value of a point, if anything.
     *
     * The venue's own `upl` against the distance the position has travelled gives the factor
     * exactly, conversion included. A position that has not moved far enough to be measured
     * against teaches nothing and is left alone — a factor read off a rounding error would be
     * worse than no factor at all.
     */
    private learnPerPoint(p: LivePosition): void {
        const drift = p.exitPrice - p.entryPrice;
        if (p.exitPrice > 0 && p.upl !== 0 && Math.abs(drift) > p.entryPrice * 1e-5) {
            const factor = p.upl / (drift * p.size);
            if (Number.isFinite(factor) && factor > 0) this.learnedPerPoint = factor;
        }
    }

    private forgetPosition(dealId: string): void {
        this.seenOwnedPositions.delete(dealId);
        if (this.ownership?.positions.delete(dealId)) this.publishOwnership();
    }

    private forgetWorkingOrder(dealId: string): void {
        this.seenOwnedOrders.delete(dealId);
        if (this.ownership?.orders.delete(dealId)) this.publishOwnership();
    }

    private publishOwnership(): void {
        if (!this.ownership || !this.onOwnershipChange) return;
        this.onOwnershipChange({
            ...(this.ownedAccountId ? { accountId: this.ownedAccountId } : {}),
            ...(this.ownedEnvironment ? { environment: this.ownedEnvironment } : {}),
            initialized: this.ownership.initialized,
            positionDealIds: [...this.ownership.positions],
            workingOrderDealIds: [...this.ownership.orders],
            uncertain: this.ownership.uncertain,
        });
    }

    /**
     * A size the venue will accept: on its own increment grid, and not below its minimum.
     *
     * The ticket sizes a trade from risk and hands over whatever number that produces. A CFD
     * venue refuses anything off its grid, so rounding here is what turns a risk calculation
     * into a sendable order — and a size that rounds to below the minimum is refused with the
     * reason, rather than being quietly raised to a trade bigger than the one that was sized.
     */
    private venueSize(size: number): number {
        const step = this.dealing?.sizeIncrement;
        const min = this.dealing?.minSize;
        let out = size;
        if (step != null && step > 0) {
            // Eight decimals clears the dust a divide-and-multiply leaves behind.
            out = Number(((this.ownership ? Math.floor(size / step + 1e-10) : Math.round(size / step)) * step).toFixed(8));
        }
        if (min != null && out < min) {
            throw new Error(
                `${out} is below the smallest deal this instrument accepts (${min}). `
                + 'Raise the risk per trade, or move the stop closer, until the size reaches it.',
            );
        }
        if (!Number.isFinite(out) || !(out > 0)) throw new Error('That sizes to nothing or is not finite.');
        const max = this.dealing?.maxSize;
        if (max != null && out > max) {
            throw new Error(`${out} is above the largest deal this instrument accepts (${max}).`);
        }
        return out;
    }
}
