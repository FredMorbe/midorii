import { registerIcon, registerWidgetAction, type WidgetContext } from '../../../src/plugin';
import { Menu, type MenuItemDescriptor } from '../../../src/ui';
import type { VelaWorkspace } from '../../../src/workspace';
import { askConfirm } from '../shell/askConfirm';
import { askName } from '../shell/askName';
import { appEntries, withoutApp } from '../shell/sharedChartDoc';
import { forApplying, forSaving, NAME_MAX_LENGTH, type SavedLayout } from './layoutModel';
import { LayoutStore } from './layoutStore';

registerIcon('midorii-save', '<svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.5h8l2.5 2.5v8.5h-10.5z"/><path d="M5 2.5v3.5h5v-3.5"/><rect x="5" y="9" width="6" height="4.5"/></svg>');

export interface Layouts {
    store: LayoutStore;
    /** Ask for a name, then save the chart tab as it is now under it. */
    saveAs(host: HTMLElement): Promise<void>;
    /** Save the chart tab over the layout it is on; ask for a name where it is on none. */
    save(host: HTMLElement): Promise<void>;
    load(id: string): void;
}

/**
 * Wires the named layouts: a Layouts button in the chart's top bar listing what is saved,
 * with a trash button on each row. A layout is the whole Chart tab: the grid, every chart's
 * market and timeframe, its indicators and its drawings.
 */
export function installLayouts(
    workspace: VelaWorkspace,
    enabledFor: (ctx: WidgetContext) => boolean,
    /** Whether the Chart tab is the one on screen — Ctrl+S saves only there. */
    onChartTab: () => boolean = () => true,
): Layouts {
    const store = new LayoutStore();

    const report = (err: unknown): void => workspace.toast(err instanceof Error ? err.message : String(err), 'error');

    const load = (id: string): void => {
        const layout = store.find(id);
        if (!layout) return;
        try {
            workspace.applyState(forApplying(layout.state, workspace.getState(), appEntries));
            store.setCurrent(layout.id);
            workspace.toast(`Layout "${layout.name}" loaded`, 'success');
        } catch (err) {
            report(err);
        }
    };

    const saveAs = async (host: HTMLElement): Promise<void> => {
        const name = await askName(host, 'Save layout', '', NAME_MAX_LENGTH);
        if (!name) return;
        try {
            const { saved, replaced } = store.save(name, forSaving(workspace.getState(), withoutApp));
            workspace.toast(replaced ? `Layout "${saved.name}" updated` : `Layout "${saved.name}" saved`, 'success');
        } catch (err) {
            report(err);
        }
    };

    /**
     * One press, like saving a document: over the layout the chart is on, with every chart's
     * market, timeframe, style, colours, indicators and drawings. Asks for a name only the first
     * time, when there is no layout to save over.
     */
    const save = async (host: HTMLElement): Promise<void> => {
        try {
            const out = store.saveCurrent(forSaving(workspace.getState(), withoutApp));
            if (!out) {
                await saveAs(host);
                return;
            }
            workspace.toast(`Layout "${out.saved.name}" saved`, 'success');
        } catch (err) {
            report(err);
        }
    };

    const remove = async (host: HTMLElement, layout: SavedLayout): Promise<void> => {
        const yes = await askConfirm(host, 'Delete layout', `Delete the layout "${layout.name}"? This cannot be undone.`, 'Delete');
        if (!yes) return;
        try {
            store.remove(layout.id);
            workspace.toast(`Layout "${layout.name}" deleted`, 'info');
        } catch (err) {
            report(err);
        }
    };

    const open = (ctx: WidgetContext): void => {
        const rows: MenuItemDescriptor[] = store.layouts.length > 0
            ? store.layouts.map((l) => ({
                id: `load:${l.id}`,
                label: l.name,
                trailing: { icon: 'trash', label: `Delete ${l.name}` },
            }))
            : [{ id: 'none', label: 'No saved layouts yet', disabled: true }];
        const current = store.current;
        const menu = new Menu({
            host: ctx.host,
            items: [
                ...rows.map((row) => (current && row.id === `load:${current.id}` ? { ...row, label: `${row.label}  ✓` } : row)),
                ...(current ? [{ id: 'save-current', label: `Save "${current.name}"  (Ctrl+S)`, icon: 'midorii-save', separatorBefore: true }] : []),
                { id: 'save', label: current ? 'Save as new layout…' : 'Save current layout…', icon: 'plus', separatorBefore: !current },
            ],
            placement: 'bottom-end',
            onOpenChange: (isOpen) => { if (!isOpen) setTimeout(() => menu.destroy(), 0); },
            onSelect: (id) => {
                if (id === 'save-current') void save(ctx.host);
                else if (id === 'save') void saveAs(ctx.host);
                else if (id.startsWith('load:')) load(id.slice(5));
            },
            onTrailing: (id) => {
                const layout = store.find(id.slice(5));
                if (layout) void remove(ctx.host, layout);
            },
        });
        const rect = ctx.trigger?.getBoundingClientRect();
        if (rect) menu.openAt(rect.right, rect.bottom + 4);
        else menu.openAt(ctx.host.getBoundingClientRect().right - 8, 48);
    };

    /* The Save button, beside Layouts: one press saves the chart as it is. Its tooltip names the
     * layout it writes over, so it is re-registered whenever that changes. */
    const registerSave = (): void => {
        const current = store.current;
        registerWidgetAction({
            id: 'midorii.layout-save',
            target: 'topbar',
            align: 'right',
            order: 22.5,
            iconOnly: true,
            label: current ? `Save layout "${current.name}" (Ctrl+S)` : 'Save layout (Ctrl+S)',
            icon: 'midorii-save',
            when: (ctx) => enabledFor(ctx),
            run: (ctx) => void save(ctx.host),
        });
    };
    registerSave();
    let shownId = store.current?.id ?? null;
    store.onChange(() => {
        const id = store.current?.id ?? null;
        if (id === shownId) return;
        shownId = id;
        registerSave();
        workspace.refreshActions();
    });

    /* Ctrl+S (Cmd+S on macOS), on the Chart tab. Caught before the chart reads the key, and
     * kept from the browser, which would otherwise offer to save the page. */
    window.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return;
        if (!onChartTab()) return;
        e.preventDefault();
        e.stopPropagation();
        void save(workspace.root);
    }, { capture: true });

    registerWidgetAction({
        id: 'midorii.layouts',
        target: 'topbar',
        align: 'right',
        order: 23,
        iconOnly: true,
        label: 'Layouts',
        icon: 'midorii-layouts',
        when: (ctx) => enabledFor(ctx),
        run: open,
    });

    return { store, saveAs, save, load };
}
