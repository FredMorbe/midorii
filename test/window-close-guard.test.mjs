import { describe, expect, it, vi } from 'vitest';
import {
  approveWindowClose, cancelWindowClose, guardWindowClose, holdWindowClose, resumeWindowClose,
} from '../app/electron/windowCloseGuard.js';

class FakeWindow {
  handlers = new Map();
  closeCalls = 0;
  destroyed = false;
  webContents = {
    isDestroyed: () => false,
    send: vi.fn(),
  };

  on(event, handler) {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  close() {
    this.closeCalls += 1;
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    for (const handler of this.handlers.get('close') ?? []) handler(event);
    if (!event.prevented) {
      this.destroyed = true;
      for (const handler of this.handlers.get('closed') ?? []) handler();
    }
  }

  isDestroyed() {
    return this.destroyed;
  }
}

describe('the renderer shutdown handshake', () => {
  it('holds the first close and releases it after the renderer is ready', () => {
    const win = new FakeWindow();
    guardWindowClose(win);

    win.close();

    expect(win.destroyed).toBe(false);
    expect(win.webContents.send).toHaveBeenCalledOnce();
    expect(win.webContents.send).toHaveBeenCalledWith('window:close-requested');

    approveWindowClose(win);

    expect(win.closeCalls).toBe(2);
    expect(win.destroyed).toBe(true);
  });

  it('waits for as long as the person takes to answer a question about closing', async () => {
    vi.useFakeTimers();
    try {
      const win = new FakeWindow();
      guardWindowClose(win, 25);
      win.close();
      holdWindowClose(win);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(win.destroyed).toBe(false);

      // Answered yes: the shutdown work gets the usual time, and no more.
      resumeWindowClose(win);
      await vi.advanceTimersByTimeAsync(25);
      expect(win.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays open when the close is called off, and asks again on the next close', async () => {
    vi.useFakeTimers();
    try {
      const win = new FakeWindow();
      guardWindowClose(win, 25);
      win.close();
      holdWindowClose(win);
      cancelWindowClose(win);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(win.destroyed).toBe(false);

      win.close();
      expect(win.webContents.send).toHaveBeenCalledTimes(2);
      approveWindowClose(win);
      expect(win.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the window after the fallback timeout if the renderer never answers', async () => {
    vi.useFakeTimers();
    try {
      const win = new FakeWindow();
      guardWindowClose(win, 25);

      win.close();
      await vi.advanceTimersByTimeAsync(25);

      expect(win.closeCalls).toBe(2);
      expect(win.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
