/**
 * Let one process own the app's data, and send a second start to the window already open.
 *
 * Two processes on the same data folder run every saved paper bot twice, record the same feed
 * into the same files, and rewrite each other's accounts. The lock is keyed on that folder, so
 * it has to be asked for after the app's name is set.
 *
 * Answers whether this process may start. A process that may not has already been told to quit.
 */
export function claimSingleInstance(app, currentWindow) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on('second-instance', () => {
    const win = currentWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  return true;
}
