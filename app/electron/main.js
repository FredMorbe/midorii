import { app, BrowserWindow, dialog, nativeTheme } from 'electron';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyStoredBinanceSpotCredentials, applyStoredBybitCredentials, applyStoredCapitalCredentials, applyStoredProjectXCredentials, registerIpc, stopRecording } from './ipc.js';
import { loadEnvLocal } from './loadEnv.js';
import { TITLEBAR } from './titlebar.js';
import { guardWindowClose } from './windowCloseGuard.js';
import { claimSingleInstance } from './singleInstance.js';
import { createErrorLog } from './errorLog.js';
import { restrictWindowNavigation } from './windowSecurity.js';
import { registerSearchIpc } from './search/ipc.js';
import { registerForecastIpc } from './forecast/ipc.js';
import { createResearchService } from '../mcp/service.mjs';
import { startResearchBridge } from '../mcp/bridge.mjs';
import { loadRules } from '../mcp/store.mjs';
import { ipcMain } from 'electron';

// TODO Phase 4: remove. Keeps userData pointed at the data already downloaded
// under the old "project-midori" name, so the walking skeleton shows real
// local bars instead of an empty library on the first run.
app.setName('project-midori');
// Windows otherwise groups a development Electron window under Electron's own app ID
// and picks Electron's taskbar icon instead of the BrowserWindow icon below.
app.setAppUserModelId('com.midorii.app');

/* Asked for before anything reads or writes the data folder. A second start ends here; the
 * handlers below still register in it, and find nothing to do. */
const primaryInstance = claimSingleInstance(app, () => win);

/* Where failures are written down — see errorLog.js. A rejection nobody handled is logged
 * and the app goes on; an exception nobody caught is logged and then shown, because the
 * process is in a state nothing vouches for and the person has to know. */
const logError = createErrorLog(path.join(app.getPath('userData'), 'logs', 'errors.log'));
process.on('unhandledRejection', (reason) => {
  console.error('[midorii] unhandled rejection in the main process', reason);
  logError('unhandled rejection', reason);
});
process.on('uncaughtException', (error) => {
  console.error('[midorii] uncaught error in the main process', error);
  logError('uncaught error', error);
  dialog.showErrorBox('Midorii hit an unexpected error', `${error?.stack ?? error}\n\nIt was written to logs/errors.log in the app's data folder.`);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_URL = 'http://localhost:5301';
const isDev = !app.isPackaged;
/* Whether the renderer comes from the dev server. Running from a checkout it does, unless
 * `--use-build` asks for the built one in app/dist (`npm run start:build`) — what a packaged
 * app loads, without packaging it first. */
const useDevServer = isDev && !process.argv.includes('--use-build');

// Project-root .env.local — broker credentials (see .env.example). Loaded before anything
// reads process.env.
loadEnvLocal(path.join(__dirname, '..', '..'));
/* Credentials stored through the app take effect over the file. Awaited nowhere: the read
 * is a few milliseconds and everything that needs them is behind a user action, so the
 * window is not held up for it. */
void applyStoredCapitalCredentials();
void applyStoredBinanceSpotCredentials();
void applyStoredBybitCredentials();
void applyStoredProjectXCredentials();

let win = null;
let researchBridge = null;
let researchStart = null;
let forecast = null;

function createWindow() {
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';

  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: TITLEBAR[theme],
    // No native overlay: the app draws its own title bar (app-topbar) with its own
    // minimize/maximize/close, so the window is fully frameless on Windows/Linux.
    // macOS still paints its traffic lights over 'hidden' regardless — the topbar
    // leaves them room instead of drawing its own there.
    titleBarStyle: 'hidden',
    // Frameless leaves the window no title bar of its own to draw a mark in, but the
    // taskbar and the Alt+Tab switcher still ask for one; without this they show
    // Electron's default. It sits with the renderer's own assets because that is the
    // one place both the dev server and the build reach (vite.config.ts roots there).
    icon: path.join(__dirname, '..', 'renderer', 'assets', 'midorii-icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Price alerts watch the live feed in the renderer and must keep checking while
      // the window is minimized — the default throttles timers or animation frames
      // once the page is not visible, which a minimized-but-still-watching alert must
      // not be subject to.
      backgroundThrottling: false,
    },
  });
  restrictWindowNavigation(win.webContents, useDevServer ? `${DEV_URL}/` : pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href);
  guardWindowClose(win);

  win.once('ready-to-show', () => win.show());
  // The custom maximize/restore glyph has no other way to learn about a state
  // change Windows itself makes (Aero Snap, a double-click on the drag region).
  win.on('maximize', () => win.webContents.send('window:maximized-changed', true));
  win.on('unmaximize', () => win.webContents.send('window:maximized-changed', false));

  // A renderer error that only appears in DevTools is an error nobody sees when
  // the app is started from a script. Mirror warnings and errors to the terminal.
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error' || details.level === 'warning') {
      const where = details.sourceId ? ` (${details.sourceId}:${details.lineNumber})` : '';
      console.error(`[renderer:${details.level}] ${details.message}${where}`);
    }
  });
  win.webContents.on('did-fail-load', (_e, code, description, url) => {
    console.error(`[renderer] failed to load ${url}: ${description} (${code})`);
    logError('renderer failed to load', `${url}: ${description} (${code})`);
  });
  win.webContents.on('render-process-gone', (_e, gone) => {
    console.error(`[renderer] process gone: ${gone.reason} (exit ${gone.exitCode})`);
    logError('renderer gone', `${gone.reason} (exit ${gone.exitCode})`);
  });

  if (useDevServer) {
    win.loadURL(DEV_URL);
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

app.whenReady().then(() => {
  if (!primaryInstance) return;
  registerIpc();
  registerSearchIpc(app);
  forecast = registerForecastIpc(app);
  createWindow();
  ipcMain.handle('research:strategies', () => loadRules(path.join(app.getPath('userData'), 'strategies')));
  const service = createResearchService({ userData: app.getPath('userData'), notify: (change = {}) => {
    if (win && !win.isDestroyed()) win.webContents.send('research:changed', change);
  } });
  researchStart = startResearchBridge({ service, connectionFile: isDev
    ? path.join(__dirname, '..', '..', '.midorii', 'mcp.json')
    : path.join(app.getPath('userData'), 'mcp.json') })
    .then((bridge) => { researchBridge = bridge; })
    .catch((error) => console.error('[midorii] research connector failed to start', error));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// The forecast worker is a child process with a model in memory; it must not outlive the app.
app.on('will-quit', () => forecast?.dispose());

/* The recorder buffers a few seconds of feed at a time. Quitting waits for it once, so the
 * last seconds of a recorded session are on disk rather than lost with the process. */
let recordingStopped = false;
app.on('before-quit', (event) => {
  if (recordingStopped) return;
  event.preventDefault();
  recordingStopped = true;
  void Promise.all([stopRecording(), (researchStart ?? Promise.resolve()).then(() => researchBridge?.close())])
    .catch((err) => console.error('[midorii] could not write out the recording before quitting', err))
    .finally(() => app.quit());
});
