// A dataset name becomes a file name. One that climbs out of the data folder must be refused
// by the store itself, whoever is asking — the app's own screens, or a research client.
// See app/electron/data/store/barStore.js.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deleteDataset, mergeBars, readBars, readMeta } from '../app/electron/data/store/barStore.js';

const bar = (time) => ({ time, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });

describe('dataset names', () => {
    let root;
    let dir;
    beforeEach(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'midorii-names-'));
        dir = path.join(root, 'market-data');
        await mkdir(dir);
    });
    afterEach(async () => { await rm(root, { recursive: true, force: true }); });

    it.each(['../outside', '..\\outside', 'sub/inner', 'C:evil', 'a\0b', '..'])('refuses %j', async (name) => {
        await expect(readMeta(dir, name)).rejects.toThrow(/not a dataset name/);
        await expect(readBars(dir, name, '1', 0, 60_000)).rejects.toThrow(/not a dataset name/);
        await expect(mergeBars(dir, name, [bar(0)])).rejects.toThrow(/not a dataset name/);
        await expect(deleteDataset(dir, name)).rejects.toThrow(/not a dataset name/);
    });

    it('does not read a file beside the data folder', async () => {
        await writeFile(path.join(root, 'secret-1m.meta.json'), JSON.stringify({ symbol: 'secret', count: 1 }));
        await expect(readMeta(dir, '../secret')).rejects.toThrow(/not a dataset name/);
    });

    it('still takes the names datasets really have', async () => {
        for (const name of ['BTCUSDT', 'BTC-USD', 'NQU6.REC', 'US100_m5']) {
            await mergeBars(dir, name, [bar(0), bar(60_000)]);
            expect((await readMeta(dir, name)).count).toBe(2);
        }
    });
});
