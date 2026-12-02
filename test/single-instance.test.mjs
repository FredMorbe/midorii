import { describe, expect, it, vi } from 'vitest';
import { claimSingleInstance } from '../app/electron/singleInstance.js';

function fakeApp(granted) {
  const handlers = new Map();
  return {
    quit: vi.fn(),
    requestSingleInstanceLock: () => granted,
    on: (event, handler) => handlers.set(event, handler),
    emit: (event) => handlers.get(event)?.(),
  };
}

function fakeWindow({ minimized = false, destroyed = false } = {}) {
  return {
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
}

describe('starting the app a second time', () => {
  it('quits the second process and tells it not to start', () => {
    const app = fakeApp(false);
    expect(claimSingleInstance(app, () => null)).toBe(false);
    expect(app.quit).toHaveBeenCalledOnce();
  });

  it('brings the running window forward instead', () => {
    const app = fakeApp(true);
    const win = fakeWindow({ minimized: true });
    expect(claimSingleInstance(app, () => win)).toBe(true);
    expect(app.quit).not.toHaveBeenCalled();

    app.emit('second-instance');
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('leaves a window that is already gone alone', () => {
    const app = fakeApp(true);
    const win = fakeWindow({ destroyed: true });
    claimSingleInstance(app, () => win);
    app.emit('second-instance');
    expect(win.focus).not.toHaveBeenCalled();

    const none = fakeApp(true);
    claimSingleInstance(none, () => null);
    expect(() => none.emit('second-instance')).not.toThrow();
  });
});
