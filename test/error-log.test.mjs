import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createErrorLog } from '../app/electron/errorLog.js';

describe('the main process error log', () => {
  let dir;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'midorii-log-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('writes each failure on its own entry, with what failed and the stack', async () => {
    const file = path.join(dir, 'logs', 'errors.log');
    const log = createErrorLog(file);
    log('unhandled rejection', new Error('the feed is gone'));
    log('renderer gone', 'crashed (exit 5)');
    const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => /^\d{4}-/.test(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\S+Z unhandled rejection: Error: the feed is gone$/);
    expect(lines[1]).toMatch(/renderer gone: crashed \(exit 5\)$/);
  });

  it('does not throw when it cannot write', async () => {
    // A file where the folder should be: the folder cannot be created.
    const blocker = path.join(dir, 'logs');
    await writeFile(blocker, 'x');
    const log = createErrorLog(path.join(blocker, 'errors.log'));
    expect(() => log('anything', new Error('x'))).not.toThrow();
  });
});
