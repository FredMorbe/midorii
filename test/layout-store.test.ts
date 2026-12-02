import { describe, expect, it } from 'vitest';
import type { WorkspaceState } from '../src/workspace';
import { LayoutStore } from '../app/renderer/layouts/layoutStore';

const doc: WorkspaceState = { version: 1, layout: '1', charts: [{ id: 'c1', symbol: 'binance:BTCUSDT', timeframe: '1h' }] };
const memory = (initial?: string): { storage: Pick<Storage, 'getItem' | 'setItem'>; data: Map<string, string> } => {
    const data = new Map<string, string>();
    if (initial) data.set('midorii-layouts', initial);
    return { data, storage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } } };
};
let n = 0;
const make = (m = memory()): LayoutStore => new LayoutStore(m.storage, () => `id${++n}`, () => 10);

describe('LayoutStore', () => {
    it('saves, persists and reloads a layout', () => {
        const m = memory();
        const store = make(m);
        const { saved, replaced } = store.save('Majors', doc);
        expect(replaced).toBe(false);
        expect(make(m).layouts.map((l) => l.name)).toEqual(['Majors']);
        expect(make(m).find(saved.id)?.state.charts[0]?.symbol).toBe('binance:BTCUSDT');
    });

    it('removes a layout and tells its listeners', () => {
        const store = make();
        const { saved } = store.save('A', doc);
        let calls = 0;
        store.onChange(() => { calls++; });
        store.remove(saved.id);
        expect(store.layouts).toHaveLength(0);
        expect(calls).toBe(1);
    });

    it('answers a damaged stored value with an empty list', () => {
        const errors: unknown[] = [];
        const original = console.error;
        console.error = (...a: unknown[]) => { errors.push(a); };
        try {
            expect(make(memory('{not json')).layouts).toEqual([]);
        } finally {
            console.error = original;
        }
        expect(errors).toHaveLength(1);
    });

    it('throws on a failed write and keeps the list as it was', () => {
        const store = new LayoutStore({ getItem: () => null, setItem: () => { throw new Error('quota'); } }, () => 'x', () => 1);
        expect(() => store.save('A', doc)).toThrow('quota');
        expect(store.layouts).toHaveLength(0);
    });
});

describe('the layout the chart is on', () => {
    it('is the one saved or loaded last, and survives a restart', () => {
        const m = memory();
        const store = make(m);
        expect(store.current).toBeUndefined();
        const { saved } = store.save('Majors', doc);
        expect(store.current?.id).toBe(saved.id);

        const other = store.save('Futures', doc).saved;
        store.setCurrent(saved.id);
        expect(make(m).current?.name).toBe('Majors');
        expect(other.id).not.toBe(saved.id);
    });

    it('saves over itself in place, under its own name', () => {
        const store = make();
        const { saved } = store.save('Majors', doc);
        const moved: WorkspaceState = { ...doc, charts: [{ id: 'c1', symbol: 'binance:ETHUSDT', timeframe: '5' }] };
        const again = store.saveCurrent(moved);
        expect(again).toMatchObject({ replaced: true, saved: { id: saved.id, name: 'Majors' } });
        expect(store.layouts).toHaveLength(1);
        expect(store.find(saved.id)?.state.charts[0]?.symbol).toBe('binance:ETHUSDT');
    });

    it('answers null to saving over itself when there is no layout to save over', () => {
        const store = make();
        expect(store.saveCurrent(doc)).toBeNull();
        const { saved } = store.save('A', doc);
        store.remove(saved.id);
        expect(store.current).toBeUndefined();
        expect(store.saveCurrent(doc)).toBeNull();
    });

    it('forgets a current layout that is no longer stored', () => {
        const m = memory();
        m.data.set('midorii-layout-current', 'gone');
        expect(make(m).current).toBeUndefined();
    });
});
