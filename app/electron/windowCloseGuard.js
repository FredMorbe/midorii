/** Windows whose renderer has finished its asynchronous shutdown work. */
const closeApproved = new WeakSet();

/** What each guarded window's pending close is waiting on. */
const guards = new WeakMap();

/**
 * Hold a window close long enough for the renderer to flush bot accounts.
 *
 * BrowserWindow's `close` event is the one path shared by the title-bar button, Alt+F4 and
 * app shutdown. The timeout is a crash escape hatch: a renderer that never answers must not
 * make the desktop process impossible to close.
 */
export function guardWindowClose(win, timeoutMs = 10_000) {
  const guard = {
    requested: false,
    fallback: null,
    arm() {
      guard.disarm();
      guard.fallback = setTimeout(() => {
        if (win.isDestroyed()) return;
        approveWindowClose(win);
      }, timeoutMs);
    },
    disarm() {
      if (guard.fallback != null) clearTimeout(guard.fallback);
      guard.fallback = null;
    },
  };
  guards.set(win, guard);
  win.on('close', (event) => {
    if (closeApproved.has(win) || win.webContents.isDestroyed()) return;
    event.preventDefault();
    if (guard.requested) return;
    guard.requested = true;
    win.webContents.send('window:close-requested');
    guard.arm();
  });
  win.on('closed', () => guard.disarm());
}

/**
 * Stop the clock while the renderer asks the person something.
 *
 * The fallback exists for a renderer that does not answer. One that has just said it is
 * asking a question has answered, and closing under the question would be answering it.
 */
export function holdWindowClose(win) {
  const guard = guards.get(win);
  if (guard?.requested) guard.disarm();
}

/** The person said yes: the shutdown work gets its usual time from here. */
export function resumeWindowClose(win) {
  const guard = guards.get(win);
  if (guard?.requested) guard.arm();
}

/** The person said no: the window stays, and the next close asks again. */
export function cancelWindowClose(win) {
  const guard = guards.get(win);
  if (!guard) return;
  guard.disarm();
  guard.requested = false;
}

/** Release a guarded window once its renderer has completed shutdown. */
export function approveWindowClose(win) {
  closeApproved.add(win);
  win.close();
}
