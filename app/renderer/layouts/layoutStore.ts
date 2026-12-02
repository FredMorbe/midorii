import type { WorkspaceState } from '../../../src/workspace';
import { deleteLayout, normalizeLayouts, saveLayout, type SavedLayout } from './layoutModel';

/**
 * The named layouts this machine keeps, and the one place they are changed.
 *
 * localStorage, like the watchlists. A read that fails is reported and answered with an empty
 * list. A write that fails THROWS and leaves the list as it was: a layout somebody just saved
 * and cannot reload tomorrow is worse than an error today.
 */
const STORAGE_KEY = 'midorii-layouts';
/** Which saved layout the Chart tab is on — what a plain Save writes over. */
const CURRENT_KEY = 'midorii-layout-current';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

export class LayoutStore {
    private all: SavedLayout[];
    private currentId: string | null;
    private readonly listeners = new Set<() => void>();

    constructor(
        private readonly storage: StorageLike = localStorage,
        private readonly newId: () => string = () => crypto.randomUUID(),
        private readonly now: () => number = () => Date.now(),
    ) {
        this.all = this.read();
        this.currentId = this.readCurrent();
    }

    /** The layout the Chart tab is on: the one saved or loaded last, while it is still stored. */
    get current(): SavedLayout | undefined {
        return this.currentId == null ? undefined : this.find(this.currentId);
    }

    /** Say which layout the Chart tab is on now, or that it is on none. */
    setCurrent(id: string | null): void {
        this.rememberCurrent(id);
        for (const listener of this.listeners) listener();
    }

    private rememberCurrent(id: string | null): void {
        this.currentId = id;
        try {
            if (id == null) this.storage.removeItem?.(CURRENT_KEY);
            else this.storage.setItem(CURRENT_KEY, id);
        } catch (err) {
            /* Only which layout a plain Save writes over: losing it costs one question for a name. */
            console.error('[midorii] could not remember the current layout', err);
        }
    }

    /**
     * Save `state` over the layout the Chart tab is on, under its own name. Null where it is on
     * none — the caller asks for a name then.
     */
    saveCurrent(state: WorkspaceState): { saved: SavedLayout; replaced: boolean } | null {
        const layout = this.current;
        return layout ? this.save(layout.name, state) : null;
    }

    get layouts(): readonly SavedLayout[] {
        return this.all;
    }

    find(id: string): SavedLayout | undefined {
        return this.all.find((l) => l.id === id);
    }

    onChange(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** Save `state` as `name`; a name already in use is replaced. */
    save(name: string, state: WorkspaceState): { saved: SavedLayout; replaced: boolean } {
        const out = saveLayout(this.all, name, state, this.now(), this.newId);
        this.rememberCurrent(out.saved.id);
        this.commit(out.layouts);
        return { saved: out.saved, replaced: out.replaced };
    }

    remove(id: string): void {
        const next = deleteLayout(this.all, id);
        if (this.currentId === id) this.rememberCurrent(null);
        this.commit(next);
    }

    private commit(next: SavedLayout[]): void {
        this.storage.setItem(STORAGE_KEY, JSON.stringify(next));
        this.all = next;
        for (const listener of this.listeners) listener();
    }

    private readCurrent(): string | null {
        try {
            return this.storage.getItem(CURRENT_KEY);
        } catch {
            return null;
        }
    }

    private read(): SavedLayout[] {
        try {
            const raw = this.storage.getItem(STORAGE_KEY);
            return raw ? normalizeLayouts(JSON.parse(raw)) : [];
        } catch (err) {
            console.error('[midorii] could not read the saved layouts', err);
            return [];
        }
    }
}
