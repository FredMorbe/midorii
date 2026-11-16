import { readLineId, readOrderLevelLineId, readOrderLineId } from './replayIndicator';
import type { Vela } from '../../../src';
import type { TradingController } from '../trading/TradingController';

/**
 * The levels on the chart, taken hold of — a position's, and the orders waiting under it.
 *
 * Typing a stop into a field works, but it is not how anyone moves a stop: you look at the
 * chart, see where the level should be, and put it there. So the two lines a position draws are
 * draggable, and dropping one re-protects the position — through the same `protect` call a
 * typed level goes through, so a level moved by hand is the same order as a level typed in.
 *
 * A RESTING ORDER is the same gesture about the same kind of thing, so it works the same way:
 * drag its line to move it, press the ✕ on its tag to cancel it. The one difference is that
 * there is no losing side to hold it to — an order may wait wherever it was put, and what the
 * venue makes of a limit dragged through the market is the venue's to say.
 *
 * A position with no protection has no such lines, which is exactly when one is needed most.
 * There its ENTRY is the handle: a drag off it pulls a level out (`priceline:spawned`), and
 * which one that is comes from the direction alone — see {@link levelFromDrop}.
 *
 * Nothing is decided here. The chart reports where a line was dropped; the account decides
 * whether it goes there, and the next state push is what actually moves the line. A rejected
 * drop therefore snaps back on its own — there is no second copy of the truth to correct.
 */

export interface LevelWiringOptions {
    chart: Vela;
    controller: TradingController;
    /** Feedback for a drop the account refuses. */
    notify?: (message: string, kind: 'info' | 'error') => void;
}

/**
 * Whether a level may go where it was dropped.
 *
 * A stop belongs on the losing side of the entry and a target on the winning side; crossing
 * over turns one into the other, which is never what a drag meant — it is a slip, or a
 * misjudged scale. Refused rather than reinterpreted, because "your stop is now a target" is
 * not something to discover from a position that closed.
 */
export function levelAllowed(level: 'stop' | 'target', side: 'buy' | 'sell', entryPrice: number, price: number): boolean {
    if (!Number.isFinite(price) || price === entryPrice) return false;
    const above = price > entryPrice;
    return level === 'stop' ? above === (side === 'sell') : above === (side === 'buy');
}

/**
 * Why a level dragged on an OPEN position may not go where it was dropped, or null if it may.
 *
 * Differs from {@link levelAllowed}, which holds a level to the entry of a trade that has not
 * happened yet. Once a position is open its stop may sit on either side of the entry: a stop
 * moved past it locks in profit, and refusing that would forbid the one thing a trailing or
 * break-even stop is for. What a stop must still do is stay on the far side of the MARKET — a
 * long's below the price, a short's above — because one past it is not protection but an
 * instant exit. A target keeps its place on the winning side of the entry.
 *
 * `mark` is the account's newest price, 0 or absent when it has none; the check is skipped
 * then and the venue gives its own answer.
 */
export function positionLevelRefusal(
    level: 'stop' | 'target',
    side: 'buy' | 'sell',
    entryPrice: number,
    price: number,
    mark?: number,
): string | null {
    if (!Number.isFinite(price)) return 'That is not a price.';
    if (level === 'target') {
        return levelAllowed('target', side, entryPrice, price) ? null : 'A target belongs on the winning side of the entry.';
    }
    if (mark != null && mark > 0 && (side === 'buy' ? price >= mark : price <= mark)) {
        return side === 'buy'
            ? 'A stop on a long has to stay below the current price — above it, it would close the position at once.'
            : 'A stop on a short has to stay above the current price — below it, it would close the position at once.';
    }
    return null;
}

/**
 * Refuses, in the words {@link levelAllowed} is explained in, a level on the wrong side of the
 * price an order waits at.
 *
 * For an account answering a drag on a resting order's stop or target: the order has not filled,
 * so its side and its own price stand in for a position's, and the rule is the same one.
 */
export function assertOrderLevel(level: 'stop' | 'target', side: 'buy' | 'sell', entryPrice: number, price: number): void {
    if (levelAllowed(level, side, entryPrice, price)) return;
    throw new Error(level === 'stop'
        ? 'A stop belongs on the losing side of the entry.'
        : 'A target belongs on the winning side of the entry.');
}

/**
 * Which level a drag off the entry just drew, from nothing but the side it landed on.
 *
 * The same rule as {@link levelAllowed}, read the other way round. Nobody pulling a line off a
 * position is choosing between a stop and a target — they are pointing at where the trade is
 * wrong or where it is done, and which of the two that is follows from the direction. So the
 * gesture asks no question, and there is nothing to get wrong: a drop on the losing side can
 * only be a stop, and one on the winning side can only be a target.
 *
 * Null for a drop on the entry itself, which names neither.
 */
export function levelFromDrop(side: 'buy' | 'sell', entryPrice: number, price: number): 'stop' | 'target' | null {
    if (!Number.isFinite(price) || price === entryPrice) return null;
    return (price > entryPrice) === (side === 'buy') ? 'target' : 'stop';
}

/** Wire chart-level drags and the close button to the account. Returns an unsubscribe. */
export function wirePositionLevels(opts: LevelWiringOptions): () => void {
    const { chart, controller } = opts;
    const notify = opts.notify ?? (() => {});

    const positionOf = (id: number) => controller.positions().find((p) => p.id === id) ?? null;

    const offMoved = chart.on('priceline:moved', ({ id, price }) => {
        /* The stop or target planned on a resting order. Handed to the account, which knows the
         * order's side and price and holds the level to them — a refusal comes back as a thrown
         * sentence, and the redraw puts the line back where the account says it is. */
        const orderLevel = readOrderLevelLineId(id);
        if (orderLevel) {
            if (!controller.protectOrder) {
                notify('This account cannot change the stop or target of a resting order from the chart.', 'error');
                controller.refreshVisuals();
                return;
            }
            try {
                controller.protectOrder(
                    orderLevel.orderId,
                    orderLevel.level === 'stop' ? { stopLoss: price } : { takeProfit: price },
                );
            } catch (e) {
                notify(e instanceof Error ? e.message : String(e), 'error');
                controller.refreshVisuals();
            }
            return;
        }
        /* A resting order first: it is the same gesture as a stop and reaches the same kind of
         * answer, but it belongs to the working book rather than to a position, so there is no
         * losing side to hold it to — an order may wait wherever it was put. What the VENUE
         * makes of a limit dragged through the market is the venue's to say, and it says it
         * the same way it says everything else: by refusing, out loud. */
        const orderId = readOrderLineId(id);
        if (orderId != null) {
            /* Unreachable through the chart: an account that cannot move an order does not draw
             * a draggable line in the first place (`ordersMovable` on the state). Kept because
             * the two facts live in different files, and the failure if they ever disagree
             * should be a sentence rather than a silent no-op. */
            if (!controller.moveOrder) {
                notify('This account cannot move a resting order from the chart.', 'error');
                controller.refreshVisuals();
                return;
            }
            controller.moveOrder(orderId, price);
            return;
        }
        const target = readLineId(id);
        if (!target || target.level === 'entry') return;
        const position = positionOf(target.positionId);
        if (!position) return;
        const side = position.size > 0 ? 'buy' : 'sell';
        const refusal = positionLevelRefusal(target.level, side, position.entryPrice, price, controller.price());
        if (refusal) {
            notify(refusal, 'error');
            controller.refreshVisuals(); // the line is still where it was; redraw says so
            return;
        }
        controller.protect(target.level === 'stop' ? { stopLoss: price } : { takeProfit: price }, position.id);
    });

    /* A level dragged OUT of the entry line — the way a position that opened with no
     * protection gets some. It goes through the same `protect` call a moved level does: what
     * arrives here is a price and a direction, and past this point there is no difference
     * between a stop that was pulled off an entry and one that was typed into the panel. */
    const offSpawned = chart.on('priceline:spawned', ({ id, price }) => {
        const target = readLineId(id);
        if (!target || target.level !== 'entry') return;
        const position = positionOf(target.positionId);
        if (!position) return;
        const side = position.size > 0 ? 'buy' : 'sell';
        const level = levelFromDrop(side, position.entryPrice, price);
        // Only a drop exactly on the entry, which the renderer's travel floor already all but
        // rules out. Nothing was created, so there is nothing to undo and nothing to say.
        if (!level) return;
        controller.protect(level === 'stop' ? { stopLoss: price } : { takeProfit: price }, position.id);
    });

    const offAction = chart.on('priceline:action', ({ id }) => {
        const orderId = readOrderLineId(id);
        if (orderId != null) {
            controller.cancelOrder?.(orderId);
            return;
        }
        const target = readLineId(id);
        if (!target) return;
        controller.closeOne(target.positionId);
    });

    return () => {
        offMoved();
        offSpawned();
        offAction();
    };
}
