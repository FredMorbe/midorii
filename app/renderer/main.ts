// The app shell: Vela's workspace, wired to Midorii's own data layer.
//
// Two kinds of market sit side by side in one symbol picker. `local:` reads the
// bar store on this machine over IPC — the archive a replay or a backtest runs
// on — while the venue providers stream live from the exchange. Same chart,
// same tools; what differs is only where the bars come from.
import { BinanceProvider } from '../../src/data/providers/binance';
import { CoinbaseProvider } from '../../src/data/providers/coinbase';
import { HyperliquidProvider } from '../../src/data/providers/hyperliquid';
import { registerIcon, registerWidgetAction, type WidgetContext } from '../../src/plugin';
import { ensureUIHost, Menu, type MenuItemDescriptor } from '../../src/ui';
import type { VelaTheme } from '../../src/core/options';
import { VelaWorkspace } from '../../src/workspace';
import { withResampling } from '../../src/data/ResamplingProvider';
import { BRAND } from './about/brand';
import { mountAnalysisView, type AnalysisViewHandle } from './analysis/analysisView';
import { BotEngine } from './bot/BotEngine';
import { mountBotView, type BotViewHandle } from './bot/botView';
import { isBotContext } from './bot/botChart';
import { mountBacktestView, type BacktestViewHandle } from './backtest/backtestView';
import { mountPatternsView, type PatternsViewHandle } from './patterns/patternsView';
import { mountStrategiesView, type StrategiesViewHandle } from './strategies/strategiesView';
import { openDownloadDialog } from './data/downloadDialog';
import { BybitProvider } from './providers/BybitProvider';
import { CapitalProvider } from './providers/CapitalProvider';
import { ExperimentalFeedProvider } from './providers/ExperimentalFeedProvider';
import { ProjectXProvider } from './providers/ProjectXProvider';
import { LocalArchiveProvider } from './providers/LocalArchiveProvider';
import { isReplayContext } from './replay/replayActions';
import { resumeReplay, startReplay, type MountedReplay } from './replay/replayBootstrap';
import { mountReplayHub, type ReplayHub, type SetupChoice } from './replay/replayHub';
import { openRunsDialog } from './runs/runsDialog';
import { loadPrefs, savePrefs, type AppPrefs } from './settings/prefs';
import { mountSettingsView, type SettingsViewHandle } from './settings/settingsView';
import { wireRadialMenu } from './settings/radialMenuPrefs';
import { mountAppTopbar, type AppTab } from './shell/appTopbar';
import { mountCommandPalette, type PaletteCommand } from './shell/commandPalette';
import { forEachCell } from './shell/eachCell';
import { shareChartDoc } from './shell/sharedChartDoc';
import { paletteOf, type AppStyle, type AppThemeName } from './shell/themes';
import { installTradeMenu } from './trading/tradeMode';
import { closingQuestion } from './trading/accountMarkets';
import { askConfirm } from './shell/askConfirm';
import { installAlerts } from './alerts/installAlerts';
import { installQuotes } from './quotes/installQuotes';
import { registerKronosIndicator } from './forecast/kronosIndicator';
import { symbolProvider, symbolTicker } from './alerts/alertTypes';
import { installLayouts } from './layouts/installLayouts';
import { installSymbolOrder } from './watchlist/installSymbolOrder';
import { installWatchlist } from './watchlist/installWatchlist';
import { wireOverlaySettings } from './replay/overlaySettings';

/** Stable sources shared by charts, alerts, and bots, plus an optional chart-only source. */
function providers(opts: { experimental?: boolean } = {}) {
    const stable = {
        local: () => new LocalArchiveProvider(),
        binance: () => new BinanceProvider(),
        coinbase: () => new CoinbaseProvider(),
        hyperliquid: () => new HyperliquidProvider(),
        // Public market data, so it charts without a key; an account is only needed to
        // TRADE it. Spot pairs are BTCUSDT, USDT perpetuals BTCUSDT.P.
        bybit: () => new BybitProvider(),
        // Needs a Capital.com account — see .env.example. Registered either way (so
        // it shows up in the symbol picker's provider filter); getBars/subscribe
        // fail soft with a console warning until CAPITAL_* is set in .env.local.
        capital: () => new CapitalProvider(),
        // Futures through the ProjectX gateway — needs a platform account with the API
        // add-on (see .env.example). Contracts are named the venue's way (NQU6), with the
        // product root (NQ) resolving to whichever expiry is active.
        projectx: () => new ProjectXProvider(),
    };
    return opts.experimental
        ? { ...stable, experimental: () => new ExperimentalFeedProvider() }
        : stable;
}

/**
 * The sources a chart reads, each able to serve a timeframe its venue lacks, such as 7 minutes
 * or 3 hours, by building it from one the venue has. Alerts, the watchlist and bots keep the
 * plain sources: they run on a fixed timeframe, and a bot must not trade on candles a venue
 * never published.
 */
function chartProviders(opts: { experimental?: boolean } = {}) {
    return Object.fromEntries(
        Object.entries(providers(opts)).map(([name, make]) => [name, () => withResampling(make())]),
    ) as ReturnType<typeof providers>;
}

const THEME_STORAGE_KEY = 'midorii-theme';

/** The theme the last session left the app in, so a restart does not default back to
 *  dark under someone who switched to light. Falls back to dark — the app's own
 *  original default — if nothing was ever stored, or storage is unavailable. */
function loadStoredTheme(): AppThemeName {
    try {
        return localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
    } catch (err) {
        console.error('[midorii] could not read the stored theme', err);
        return 'dark';
    }
}

let currentTheme: AppThemeName = loadStoredTheme();

/**
 * The rest of the app's preferences, read once.
 *
 * The style lives here rather than beside the theme above because it is a different kind of
 * choice — which palette, not which lightness — and because it arrived with the Settings
 * tab, which is what writes it. Both are read before anything is built: a window that paints
 * one palette and then corrects itself is a window that flickers on every start.
 */
let prefs: AppPrefs = loadPrefs();
let currentStyle: AppStyle = prefs.style;

/** The colours the chart, the kit and the window are all dressed from. */
function palette(): VelaTheme {
    return paletteOf(currentStyle, currentTheme);
}

const appTopbarRoot = document.getElementById('app-topbar')!;
const chartRoot = document.getElementById('chart')!;
const replayRoot = document.getElementById('replay-root')!;
const backtestRoot = document.getElementById('backtest-root')!;
const patternsRoot = document.getElementById('patterns-root')!;
const analysisRoot = document.getElementById('analysis-root')!;
const strategiesRoot = document.getElementById('strategies-root')!;
const settingsRoot = document.getElementById('settings-root')!;
const botRoot = document.getElementById('bot-root')!;

/* The chart column, built whether or not anything is ever traded on it: the plot (and
 * the ticket beside it, once there is one) on top, the trade dock beneath. Empty it lays
 * out exactly as the bare chart did — a flex column with one item in it — so the cost of
 * having it here for the Trade menu to fill is nothing at all.
 *
 * Elements of our own rather than a restyled `#chart`, which showOnly toggles with
 * `hidden`: an inline `display` on that would override it and leave the chart on screen
 * over every other tab. */
const chartStack = document.createElement('div');
chartStack.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column';
const chartMain = document.createElement('div');
chartMain.style.cssText = 'flex:1 1 auto;min-height:0;display:flex';
const chartHost = document.createElement('div');
// `min-width:0` is what lets the plot give way when the ticket opens: without it a flex
// item refuses to shrink past its content and the panel is pushed off the edge instead.
chartHost.style.cssText = 'flex:1 1 auto;min-width:0;position:relative';
chartMain.appendChild(chartHost);
chartStack.appendChild(chartMain);
chartRoot.appendChild(chartStack);

/* The market this tab opens on when nothing is remembered for it. A venue symbol rather
 * than a local one so a fresh install charts something on first run; the picker lists
 * whatever has been downloaded beside it. */
const CHART_MARKET = { symbol: 'binance:BTCUSDT', timeframe: '60' };

/* One chart document for every mode: dress the chart here and the bot's and the replay's
 * are dressed with it. The market stays this tab's own — see shell/sharedChartDoc.ts. */
const chartDoc = shareChartDoc('chart', CHART_MARKET, { grid: true });

/* Before the workspace exists: a chart restored with this indicator on it looks the type
 * up while it is being built. */
registerKronosIndicator((request) => window.midori.forecast.kronos(request));

const workspace = new VelaWorkspace(chartHost, {
    layout: '1',
    live: true,
    theme: palette(),
    symbol: CHART_MARKET.symbol,
    timeframe: CHART_MARKET.timeframe,
    brand: BRAND,
    providers: chartProviders({ experimental: prefs.experimentalMarketFeed }),
    persist: chartDoc.key,
    storage: chartDoc.storage,
});
chartDoc.attach(workspace);
wireRadialMenu(workspace);

/* The kit's theme tokens live on the workspace's own root, and the dialogs below open on
 * document.body — outside it. Without this they render with every --vela-* unresolved:
 * no surface, no borders, the chart showing straight through the panel. */
ensureUIHost(document.body, palette());

(window as unknown as { __workspace: VelaWorkspace }).__workspace = workspace;

// ── app top bar ──────────────────────────────────────────────────────────
//
// Above Vela's own chart topbar, not instead of it: the brand mark, the app's
// top-level views as tabs, and (light/dark, window controls) on the right. Every
// one of them is a real view built below.

/** Only ONE root is ever visible — the tabs are mutually exclusive views. */
function showOnly(root: HTMLElement): void {
    for (const r of [chartRoot, replayRoot, backtestRoot, patternsRoot, analysisRoot, strategiesRoot, settingsRoot, botRoot]) {
        r.hidden = r !== root;
    }
}

/** The mounted replay's own workspace, once one exists — so the theme toggle can reach
 *  it too. A replay is a second, independent VelaWorkspace (see openReplay below). */
let mountedReplayWs: VelaWorkspace | null = null;

const appTopbar = mountAppTopbar(appTopbarRoot, {
    active: 'chart',
    theme: currentTheme,
    onSelectTab: (tab) => void selectTab(tab),
    onToggleTheme: () => applyTheme(currentTheme === 'dark' ? 'light' : 'dark'),
    onOpenSettings: () => void selectTab('settings'),
});

/** Switch the whole app's theme — the live chart, a mounted replay's chart, every
 *  dialog hosted on `document.body`, and the app topbar's own icon. */
function applyTheme(next: AppThemeName): void {
    if (next === currentTheme) return;
    currentTheme = next;
    repaint();
    try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch (err) {
        console.error('[midorii] could not persist the theme', err);
    }
}

/** Switch which palette the app is wearing, at whatever lightness it is currently at. */
function applyStyle(next: AppStyle): void {
    if (next === currentStyle) return;
    currentStyle = next;
    prefs = { ...prefs, style: next };
    savePrefs(prefs);
    repaint();
}

/**
 * Put the current palette on everything that is wearing one.
 *
 * One function for both switches because they answer to the same thing: neither the theme
 * nor the style is a colour anybody stores, they are two coordinates of the one palette
 * below, and half of the app repainted is worse than either.
 */
function repaint(): void {
    const t = palette();
    workspace.setTheme(t);
    mountedReplayWs?.setTheme(t);
    replayHub?.setTheme(t);
    backtestView?.setTheme(t);
    analysisView?.setTheme(t);
    ensureUIHost(document.body, t);
    // The Trading Bot tab builds a chart of its own, which is wearing the old palette until
    // it is told otherwise. Only if it has ever been opened — nothing is built before that.
    botView?.setTheme(t);
    appTopbar.setTheme(currentTheme);
    /* Only if it has ever been opened: the Settings tab shows which theme and style are on,
     * and the switch it would be disagreeing with is one row above it on the same screen. */
    settingsView?.refresh();
    // Cosmetic only (the OS window's paint colour, which shows during a resize and before
    // the page has painted) — a failure here must not undo the switch, which has happened.
    void window.midori.ui.setTheme(currentTheme, t.background).catch((err: unknown) => (
        console.error('[midorii] ui:set-theme failed', err)
    ));
}

/** Route a tab click to the view it names. Replay may ask the setup dialog first —
 *  dismissing it leaves the tab bar on Chart rather than on a view nothing opened. */
async function selectTab(tab: AppTab): Promise<void> {
    if (tab === 'chart') {
        showOnly(chartRoot);
        activateTopbar('chart');
        return;
    }
    if (tab === 'replay') {
        await openReplay();
        return;
    }
    if (tab === 'analysis') {
        showOnly(analysisRoot);
        activateTopbar('analysis');
        /* Read on the way in rather than kept live: a run that finished — or a paper
         * account that traded — while this tab was hidden is exactly what somebody opens
         * it to look at. The view reports its own failures in the panel. */
        await analysis().refresh();
        return;
    }
    if (tab === 'backtest') {
        showOnly(backtestRoot);
        activateTopbar('backtest');
        /* Read on the way in, like Analysis: a market downloaded while this tab was hidden
         * is exactly the one somebody opens it to run on — and so are settings changed on
         * the Strategies tab, which this one starts from. */
        await backtest().refresh();
        return;
    }
    if (tab === 'patterns') {
        showOnly(patternsRoot);
        activateTopbar('patterns');
        // Read on the way in: a market downloaded meanwhile is the one somebody came to search.
        await patterns().refresh();
        return;
    }
    if (tab === 'strategies') {
        showOnly(strategiesRoot);
        activateTopbar('strategies');
        // Same reason again: the settings on disk are what this screen is for.
        await strategies().refresh();
        return;
    }
    if (tab === 'settings') {
        showOnly(settingsRoot);
        activateTopbar('settings');
        /* Read on the way in, like the others: everything this screen shows is stored
         * somewhere else, and the chart's own settings dialog edits some of it. */
        settings().refresh();
        return;
    }
    showOnly(botRoot);
    activateTopbar('bot');
    /* Read on the way in, like the others. Unlike the others, what this screen shows may
     * already be RUNNING — the bots are started at launch (below) and keep running with the
     * tab shut, so this is the view catching up with them rather than the other way round. */
    await bots().refresh();
}

// ── topbar actions ───────────────────────────────────────────────────────
//
// Contributions rather than chrome of our own: they land in Vela's topbar next
// to the replay transport, and everything they act on comes from the context
// they are handed. Both are gated off the replay chart — a session has its own
// controls there, and neither downloading nor starting a second replay belongs
// in the middle of one.

registerIcon('midorii-download', '<svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v8"/><path d="M4.5 7 8 10.5 11.5 7"/><path d="M2.5 13.5h11"/></svg>');
registerIcon('midorii-layouts', '<svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>');
registerIcon('midorii-runs', '<svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M4.5 10.5 7 8l2 1.5 2.5-3.5"/></svg>');
registerIcon('midorii-replay', '<svg viewBox="0 0 16 16" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.9-4.2"/><path d="M13.5 2v3h-3"/></svg>');

/* The Trade menu, top-right in the chart's own topbar: which broker — if any — this
 * chart is wired to. Off by default, and off is a real state: nothing about trading is
 * on the chart until a broker is picked, and Just Watching takes it all back off.
 *
 * Gated off the replay chart, which has a session and a transport of its own — and off the
 * Trading Bot tab's, which is already being traded by a strategy. A second account wired to
 * that one would put a hand-placed trade in the same ledger as an automated one, where
 * neither could be told from the other afterwards. */
/**
 * Whether the chart behind `ctx` is on the experimental feed.
 *
 * Asks for the active cell before it touches `ctx.chart`: a workspace projects its topbar
 * while it is still being built, before it has a cell, and reading `ctx.chart` then throws.
 * From a `when()` that throw escapes the workspace's constructor — which is how every chart
 * built after the main one (the replay's, the Trading Bot's) failed to open at all. No cell
 * yet means no chart to be on any feed; the topbar is projected again once there is one.
 */
function onExperimentalFeed(ctx: WidgetContext & { readonly activeCellId?: string }): boolean {
    if (ctx.activeCellId === '') return false;
    return ctx.chart.data.resolve(ctx.symbol)?.provider === 'experimental';
}

const trading = installTradeMenu({
    workspace,
    stack: chartStack,
    main: chartMain,
    theme: palette,
    when: (ctx) => !isReplayContext(ctx)
        && !isBotContext(ctx)
        && !onExperimentalFeed(ctx),
});
/* Which actions the topbar offers depends on the market of the chart they act on, so a market
 * change on ANY chart re-projects them — and so does moving to another chart. */
forEachCell(workspace, (cell) => cell.chart.on('market:changed', () => workspace.refreshActions()));
workspace.on('cell:active', () => workspace.refreshActions());
(window as unknown as { __trading: typeof trading }).__trading = trading;

/* Price alerts: right-click the chart → "Add Alert" at the clicked level, watched
 * against the live feed regardless of what the chart is showing, and notified through
 * the OS even while the app is minimized. Its own provider instances (never the
 * workspace's) — it watches symbols independently of whichever one is on screen. */
installAlerts(workspace, providers());

/* The two-sided price, for venues that quote one. The candles are drawn from the bid, so
 * on a CFD market the chart alone never says what a buy costs — this does, and says what
 * the gap between the sides is costing. Absent on markets that quote a single price. */
installQuotes(workspace);

/* The watchlist: markets to follow with their price and day change, a click away from the
 * chart. Its prices are only streamed while its panel is open. A replay's or a bot's chart is
 * tied to a session, so the list does not drive those. */
const watchlist = installWatchlist(workspace, providers(), (ctx) => !isReplayContext(ctx) && !isBotContext(ctx));
(window as unknown as { __watchlist: typeof watchlist }).__watchlist = watchlist;

/* The symbol search opens on the markets that are on a watchlist, then the ones last opened. */
installSymbolOrder(workspace, watchlist.store);

/* Named layouts of the Chart tab — the grid, the markets, the indicators and the drawings,
 * saved under a name and loaded again from the top bar or the command palette. */
const layouts = installLayouts(
    workspace,
    (ctx) => !isReplayContext(ctx) && !isBotContext(ctx),
    () => currentTab === 'chart',
);

/* The command palette (Ctrl+K): every tab, the theme, the symbol search and the watchlist's
 * markets in one filter, and Ctrl+1..8 straight to a tab. What it lists is read as it opens. */
const PALETTE_TABS: ReadonlyArray<{ id: AppTab; title: string }> = [
    { id: 'chart', title: 'Chart' },
    { id: 'replay', title: 'Replay' },
    { id: 'backtest', title: 'Backtest' },
    { id: 'patterns', title: 'Patterns' },
    { id: 'analysis', title: 'Analysis' },
    { id: 'strategies', title: 'Strategies' },
    { id: 'bot', title: 'Trading Bot' },
    { id: 'settings', title: 'Settings' },
];
mountCommandPalette({
    host: document.body,
    commands: () => {
        const list: PaletteCommand[] = PALETTE_TABS.map((tab, i) => ({
            id: `tab.${tab.id}`,
            title: `Go to ${tab.title}`,
            group: 'Go to',
            keywords: tab.title,
            digit: String(i + 1),
            run: () => void selectTab(tab.id).catch((err: unknown) => console.error('[midorii] tab switch failed', err)),
        }));
        list.push({
            id: 'theme.toggle',
            title: currentTheme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme',
            group: 'App',
            keywords: 'theme appearance dark light',
            run: () => applyTheme(currentTheme === 'dark' ? 'light' : 'dark'),
        });
        /* Markets only drive the live chart: a replay or a bot chart is tied to a session. */
        if (currentTab === 'chart') {
            list.push({
                id: 'symbol.search',
                title: 'Change market…',
                group: 'Chart',
                keywords: 'symbol search ticker',
                run: () => void workspace.pickSymbol().then((symbol) => { if (symbol) workspace.active.setSymbol(symbol); }),
            });
            list.push({
                id: 'layout.save-current',
                title: layouts.store.current ? `Save layout "${layouts.store.current.name}"` : 'Save layout',
                group: 'Layouts',
                keywords: 'layout save chart settings ctrl+s',
                run: () => void layouts.save(workspace.root),
            });
            list.push({
                id: 'layout.save',
                title: 'Save layout as…',
                group: 'Layouts',
                keywords: 'layout save grid',
                run: () => void layouts.saveAs(workspace.root),
            });
            for (const layout of layouts.store.layouts) {
                list.push({
                    id: `layout.${layout.id}`,
                    title: `Load layout: ${layout.name}`,
                    group: 'Layouts',
                    keywords: 'layout open',
                    run: () => layouts.load(layout.id),
                });
            }
            for (const item of watchlist.store.active.items) {
                if (item.kind !== 'symbol') continue;
                list.push({
                    id: `market.${item.symbol}`,
                    title: symbolTicker(item.symbol),
                    hint: symbolProvider(item.symbol) ?? '',
                    group: watchlist.store.active.name,
                    run: () => workspace.active.setSymbol(item.symbol),
                });
            }
        }
        return list;
    },
});

/* Which cards this chart puts on its plot — behind the chart's own gear, with the rest of what
 * a chart looks like. A replay wires its own; this is the one every other account trades on. */
wireOverlaySettings(workspace);

/* The Analysis tab, built the first time it is opened rather than at startup: it reads
 * the run shelf and the paper account off disk, and neither of those is worth a round
 * trip on a chart nobody has asked to analyse yet. Kept afterwards — coming back to it
 * should be instant, the way the replay view is. */
let analysisView: AnalysisViewHandle | null = null;
function analysis(): AnalysisViewHandle {
    analysisView ??= mountAnalysisView(analysisRoot, { liveAccount: () => trading.account, theme: palette });
    return analysisView;
}

/* The Backtest tab, built the first time it is opened — same reasoning as Analysis: it
 * reads the data library off disk, which is not worth a round trip until somebody asks
 * for it. Kept afterwards, so a form half filled in survives a look at the chart. */
let backtestView: BacktestViewHandle | null = null;
function backtest(): BacktestViewHandle {
    backtestView ??= mountBacktestView(backtestRoot, { theme: palette });
    return backtestView;
}

/* The Patterns tab — the candlestick pattern search. Built on first open like the others, and
 * kept afterwards: a search that took a minute is worth coming back to after a look at the
 * chart. */
let patternsView: PatternsViewHandle | null = null;
function patterns(): PatternsViewHandle {
    patternsView ??= mountPatternsView(patternsRoot);
    return patternsView;
}

/** Keep the selected view and the view-specific account strip on the same switch. */
let currentTab: AppTab = 'chart';

function activateTopbar(tab: AppTab): void {
    currentTab = tab;
    appTopbar.setActiveTab(tab);
    syncAccountTopbar(tab);
}

/* The Strategies tab — what this app can trade on its own, and what each one is set to.
 * Built on first open like the others; it reads the settings file, which nothing else
 * needs until somebody asks to see it. */
let strategiesView: StrategiesViewHandle | null = null;
function strategies(): StrategiesViewHandle {
    strategiesView ??= mountStrategiesView(strategiesRoot);
    return strategiesView;
}

/* The trading-bot engine belongs to the app, not to its optional screen. It is built during
 * bootstrap so saved paper bots can resume without mounting a hidden chart and form. */
const botProviders = providers();
const botEngine = new BotEngine({
    providers: botProviders,
    notify: (message, kind) => workspace.toast(message, kind === 'success' ? 'success' : kind),
});

/* The Trading Bot tab.
 *
 * Built on first open like the others. The engine above is already running by then; this is
 * only its screen and subscribes to the app-owned state when it mounts. */
let botView: BotViewHandle | null = null;
function bots(): BotViewHandle {
    botView ??= mountBotView(botRoot, {
        providers: botProviders,
        engine: botEngine,
        theme: palette,
        // The bot screen has no toast host of its own — it is not a chart. The live chart's
        // is the app's, and it is on screen whichever tab is open.
        notify: (message, kind) => workspace.toast(message, kind === 'success' ? 'success' : kind),
    });
    return botView;
}

/* ── account strip in the app title bar ──────────────────────────────────
 *
 * The strip owns presentation only. Each view remains the one source of truth for its
 * figures, account choice and safety action; switching the app tab merely points the strip
 * at the matching reader. Views with no account story hide it altogether. */

const chartAccountSource = {
    read: () => {
        const account = trading.summary();
        return {
            context: 'live' as const,
            account: {
                label: account.label,
                detail: account.detail,
                accent: account.accent,
                live: account.live,
            },
            balance: account.balance,
            limit: {
                label: 'MLL' as const,
                value: account.mllRoom,
                title: 'What this account may still lose before its configured maximum loss limit.',
            },
            realised: account.realised,
            unrealised: account.unrealised,
            currency: account.currency,
            selectable: true,
            canLock: account.broker !== 'off',
            lockTitle: account.broker === 'off'
                ? 'Trading is locked — choose an account to arm it'
                : 'Lock trading and return this chart to Just Watching',
        };
    },
    openSelector: (trigger: HTMLElement): void => trading.openAccountMenu(trigger),
    lock: (): void => trading.stop(),
};

const backtestAccountSource = {
    read: () => {
        const result = backtest().summary();
        return {
            context: 'backtest' as const,
            balance: result.balance,
            limit: {
                label: 'MDD' as const,
                value: result.maxDrawdown,
                title: 'The largest peak-to-trough loss in the current backtest result.',
            },
            realised: result.realised,
            unrealised: result.unrealised,
        };
    },
};

let botAccountMenu: Menu | null = null;
let botAccountMenuOpen = false;
let botAccountMenuClosedAt = 0;

function selectedBotId(): string | null {
    return botView?.selectedBotId ?? botEngine.list()[0]?.id ?? null;
}

function botMenuItems(): MenuItemDescriptor[] {
    const selected = selectedBotId();
    const items = botEngine.list().map((bot) => ({
        id: bot.id,
        label: `${bot.name} — ${bot.venue === 'paper' ? 'Paper' : 'Capital.com'} · ${bot.symbol}`,
        checked: bot.id === selected,
    }));
    return items.length > 0 ? items : [{ id: 'empty', label: 'No bots yet', disabled: true }];
}

function openBotAccountMenu(trigger: HTMLElement): void {
    if (botAccountMenuOpen || Date.now() - botAccountMenuClosedAt < 200) {
        botAccountMenu?.close();
        return;
    }
    botAccountMenu ??= new Menu({
        host: botRoot,
        items: botMenuItems(),
        placement: 'bottom-end',
        checkmarks: true,
        onOpenChange: (open) => {
            botAccountMenuOpen = open;
            if (!open) botAccountMenuClosedAt = Date.now();
        },
        onSelect: (id) => {
            if (id === 'empty') return;
            bots().selectBot(id);
            appTopbar.account.refresh();
        },
    });
    botAccountMenu.setItems(botMenuItems());
    const rect = trigger.getBoundingClientRect();
    botAccountMenu.openAt(rect.right, rect.bottom + 4);
}

const botAccountSource = {
    read: () => {
        const id = selectedBotId();
        const bot = id ? botEngine.find(id) : undefined;
        const runner = id ? botEngine.displayRunner(id) : null;
        const account = runner?.accountSummary() ?? null;
        const status = id ? botEngine.status(id) : 'stopped';
        const running = status === 'running' || status === 'starting';
        return {
            context: 'bot' as const,
            account: {
                label: bot?.name ?? 'No bots',
                detail: bot ? `${bot.venue === 'paper' ? 'Paper' : 'Capital.com'} · ${bot.symbol}` : 'Create a bot',
                live: account?.live === true,
            },
            balance: account?.balance ?? null,
            limit: {
                label: 'DLL' as const,
                value: account?.dailyLossRoom ?? null,
                title: 'What the selected bot may still lose today before its daily loss guard stops new entries.',
            },
            realised: account?.realised ?? null,
            unrealised: account?.unrealised ?? null,
            currency: account?.currency ?? null,
            selectable: botEngine.list().length > 0,
            canLock: running,
            lockTitle: running
                ? 'Stop this bot without closing its positions or orders'
                : 'This bot is not running',
        };
    },
    openSelector: openBotAccountMenu,
    lock: async (): Promise<void> => {
        const id = selectedBotId();
        if (!id) return;
        await botEngine.stop(id);
        appTopbar.account.refresh();
    },
};

function syncAccountTopbar(tab: AppTab): void {
    if (tab === 'chart') appTopbar.account.setSource(chartAccountSource);
    else if (tab === 'backtest') appTopbar.account.setSource(backtestAccountSource);
    else if (tab === 'bot') appTopbar.account.setSource(botAccountSource);
    else appTopbar.account.setSource(null);
}

// `index.html` already opens on Chart, so point the initially empty presenter at the live
// account once trading and bots have both been composed.
syncAccountTopbar('chart');

/* The Settings tab — what the app is, as opposed to what it has done. Built on first open
 * like the others; until somebody asks for it there is nothing on it worth reading, and the
 * screens it edits for (the chart, the paper account) are already wired without it. */
let settingsView: SettingsViewHandle | null = null;
function settings(): SettingsViewHandle {
    settingsView ??= mountSettingsView(settingsRoot, {
        theme: () => currentTheme,
        setTheme: applyTheme,
        style: () => currentStyle,
        setStyle: applyStyle,
        trading,
    });
    return settingsView;
}

registerWidgetAction({
    id: 'midorii.download',
    target: 'topbar',
    align: 'right',
    order: 20,
    iconOnly: true,
    label: 'Download market data',
    icon: 'midorii-download',
    when: (ctx) => !isReplayContext(ctx) && !isBotContext(ctx),
    run: (ctx) => {
        void openDownloadDialog(document.body)
            .then((symbol) => {
                if (symbol) ctx.toast(`${symbol} is in the local archive`, 'success');
            })
            .catch((err: unknown) => ctx.toast(err instanceof Error ? err.message : String(err), 'error'));
    },
});

registerWidgetAction({
    id: 'midorii.runs',
    target: 'topbar',
    align: 'right',
    order: 22,
    iconOnly: true,
    label: 'Runs',
    icon: 'midorii-runs',
    when: (ctx) => !isReplayContext(ctx) && !isBotContext(ctx),
    run: (ctx) => void openRunsDialog(document.body).catch((err: unknown) => (
        ctx.toast(err instanceof Error ? err.message : String(err), 'error')
    )),
});

registerWidgetAction({
    id: 'midorii.replay',
    target: 'topbar',
    align: 'right',
    order: 21,
    iconOnly: true,
    label: 'Replay',
    icon: 'midorii-replay',
    when: (ctx) => !isReplayContext(ctx) && !isBotContext(ctx),
    // Routed through the same tab switch as the app topbar's own Replay tab, so
    // either entry point keeps it in sync with which one is highlighted.
    run: (ctx) => void selectTab('replay').catch((err: unknown) => (
        ctx.toast(err instanceof Error ? err.message : String(err), 'error')
    )),
});

/* The workspace built its topbar before any of the three actions above existed —
 * registering one does not tell a shell that has already rendered. Without this the
 * app's own buttons are simply absent, which is what replayActions does after every
 * re-registration of the transport controls. */
workspace.refreshActions();

// ── replay ───────────────────────────────────────────────────────────────
//
// A separate, dedicated VelaWorkspace mounted on demand into #replay-root: it
// runs against a provider that reveals bars one at a time, so it cannot share
// the live workspace's feed. The live chart is hidden rather than torn down —
// leaving the session is meant to be instant.

/** The session on screen, or null between sessions. */
let replay: MountedReplay | null = null;
/** A session is being built — a second press on the tab must not start another. */
let replayOpening = false;
/** What the Replay tab shows between sessions; built the first time the tab is opened. */
let replayHub: ReplayHub | null = null;

function hub(): ReplayHub {
    replayHub ??= mountReplayHub(replayRoot, palette(), (choice) => void beginReplay(choice));
    return replayHub;
}

/**
 * Take the session down and go back to the Replay tab, where it now appears — put down or filed
 * as a run — and where the next one is started.
 *
 * Deferred one turn: it is called from inside the session's own buttons, and destroying the
 * workspace that is still dispatching the click would pull the topbar out from under it.
 */
function leaveReplay(outcome: { message: string; kind: 'info' | 'success' }): void {
    setTimeout(() => {
        const session = replay;
        if (!session) return;
        replay = null;
        mountedReplayWs = null;
        delete (window as unknown as { __replay?: MountedReplay }).__replay;
        session.dispose();
        // Whatever a half-released part left behind must not sit under the next session.
        for (const child of [...replayRoot.children]) if (child !== hub().el) child.remove();
        hub().el.hidden = false;
        hub().notice(outcome.message, outcome.kind);
        showOnly(replayRoot);
        activateTopbar('replay');
        hub().refresh().catch((err: unknown) => console.error('[midorii] could not read the replay hub', err));
    }, 0);
}

/** Show the Replay tab: the running session if there is one, otherwise the hub. */
async function openReplay(): Promise<void> {
    showOnly(replayRoot);
    activateTopbar('replay');
    if (replay || replayOpening) return; // a session is on screen — the Chart tab may have hidden it
    const h = hub();
    h.el.hidden = false;
    await h.refresh();
}

/** Open what the hub chose. A session that cannot be opened is said so on the hub, not lost. */
async function beginReplay(choice: SetupChoice): Promise<void> {
    if (replay || replayOpening) return;
    const h = hub();
    replayOpening = true;
    h.setBusy(true);
    h.showError('');
    try {
        const mounted: MountedReplay = choice.kind === 'new'
            ? await startReplay(replayRoot, choice.setup, palette(), leaveReplay)
            : await resumeReplay(replayRoot, choice.sessionId, palette(), leaveReplay);
        replay = mounted;
        mountedReplayWs = mounted.ws;
        (window as unknown as { __replay: MountedReplay }).__replay = mounted;
        h.el.hidden = true;
    } catch (err) {
        console.error('[midorii] could not open the replay session', err);
        h.showError(`Could not open the session: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
        replayOpening = false;
        h.setBusy(false);
    }
}

// ── the view this machine opens on ───────────────────────────────────────
//
// Settings → General. Chart is the default and costs nothing to honour: it is what
// index.html already shows. Anything else is one tab switch, made through the same route a
// click takes — so a startup view builds and reads exactly as it would have on the click
// that is not being made. Last in the file because that switch may reach for anything above
// it (the trading handle, the workspace); a failure leaves the chart on screen, which is a
// working app rather than an empty panel.
const startupTab = prefs.startupTab;
if (startupTab !== 'chart') {
    void selectTab(startupTab).catch((err: unknown) => (
        console.error('[midorii] could not open the view this app was set to start on', err)
    ));
}

// ── the bots this machine was left running ───────────────────────────────
window.midori.research.onChanged((change) => {
    const update = change.view ? selectTab(change.view)
        : !strategiesRoot.hidden && strategiesView ? strategiesView.refresh()
        : !backtestRoot.hidden && backtestView ? backtestView.refresh()
        : !analysisRoot.hidden ? analysis().refresh() : Promise.resolve();
    void update.catch((error: unknown) => console.error('[midorii] could not refresh research results', error));
});

//
// Started without the tab being opened, which is the whole point of a bot: it keeps running
// while somebody looks at the chart, and it comes back when the app does. Paper bots only —
// a real account is armed by a person each time, the same rule the chart's Trade menu
// follows (see bot/BotEngine.ts's `resume`).
//
// The engine is app-owned, so this does not build the optional Trading Bot screen or its
// chart. Opening the tab later attaches the screen to the engine that is already running.
void botEngine.load()
    .then(() => botEngine.resume())
    .catch((err: unknown) => console.error('[midorii] could not resume the trading bots', err));

/* The main process holds the close until every bot runtime has been flushed. Definitions stay
 * enabled, and no position is closed: a running paper bot resumes on the next start. */
let closing = false;

/**
 * Whether to go on closing. Asked only where a real account still holds something: the chart's
 * armed account, and every bot on a venue. A paper account is the app's own and comes back.
 */
async function mayClose(): Promise<boolean> {
    const held = [];
    const chart = trading.held();
    if (chart) held.push(chart);
    for (const bot of botEngine.list()) {
        if (bot.venue === 'paper') continue;
        const runner = botEngine.displayRunner(bot.id);
        if (!runner) continue;
        held.push({ account: `Bot “${bot.name}”`, ticker: bot.symbol, positions: runner.openPositions(), orders: runner.restingOrders() });
    }
    const question = closingQuestion(held);
    if (!question) return true;
    window.midori.window.askingBeforeClose();
    return askConfirm(document.body, 'Close Midorii?', question, 'Close anyway');
}

window.midori.window.onCloseRequested(() => {
    if (closing) return;
    closing = true;
    void mayClose()
        .then((go) => {
            if (!go) {
                closing = false;
                window.midori.window.cancelClose();
                return undefined;
            }
            window.midori.window.confirmClose();
            return botEngine.shutdown()
                .catch((err: unknown) => console.error('[midorii] could not finish stopping the trading bots', err))
                .finally(() => window.midori.window.readyToClose());
        })
        .catch((err: unknown) => {
            /* A question that could not be asked must not leave a window that cannot be shut. */
            console.error('[midorii] could not ask before closing', err);
            window.midori.window.readyToClose();
        });
});
