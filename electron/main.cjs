'use strict';
/**
 * Guia do Exilado — Electron main process.
 *
 * Anti-cheat stance (see docs/SEGURANCA.md and docs/POLITICAS_GGG.md):
 *  - Only reads the Client.txt the game writes to disk.
 *  - Checks which window is in the foreground (class/title). As a LAST resort to recognize the game, reads the window's
 *    executable name with PROCESS_QUERY_LIMITED_INFORMATION only (no memory reads or writes; see win32.cjs).
 *  - Never reads memory, never injects code, never captures the screen.
 *  - The clipboard is only read because of a player action in the game (copying an item), with PoE2 focused.
 *  - Keys sent to the game, always from ONE player action and only with PoE2 focused (full list in docs/SEGURANCA.md):
 *    omnikey and price check (one Ctrl+Alt+C), chat macros/hideout (one message), quick regex menu (Ctrl+F and Ctrl+V
 *    to paste the search into the field) and the forwarded ESC (a short tap = one ESC).
 */
const { app, BrowserWindow, ipcMain, clipboard, powerMonitor, shell, dialog, screen, globalShortcut, Tray, Menu, nativeImage, protocol, net } = require('electron');
const { pathToFileURL } = require('url');
const path = require('node:path');
const fs = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const { LogWatcher } = require('./log-watcher.cjs');
const { setLang, tr } = require('./lang.cjs');
const { splashHtml } = require('./splash.cjs');
const { findClientLogs } = require('./poe-paths.cjs');
const { setExtraTitle, foregroundHandle, restoreForeground, copyItemForPrice, modifiersOf, foregroundInfo, gameWindowExists, sendAdvancedCopy, clipboardSequence, sendChatPaste, isKeyDown, sendKeyTap, sendCtrlTap } = require('./win32.cjs');
const { JsonStore } = require('./store.cjs');
const { Updater } = require('./updater.cjs');
const { ChannelWatcher } = require('./channel.cjs');
const { ObsServer } = require('./obs-server.cjs');
const { TradeClient } = require('./trade.cjs');

const DEV_URL = process.env.ELECTRON_DEV_URL || '';
const LINUX = process.platform === 'linux';

/*
 * No Linux, o Electron 45 usa Wayland por padrão. Overlays (HUD, popups) não podem ser posicionados no Wayland
 * nativo: o compositor ignora setPosition/setBounds. Como o jogo via Proton é XWayland, força X11.
 * Esta variável pode ser sobrescrita com GDE_OZONE_PLATFORM=wayland para testar o modo nativo.
 */
if (LINUX) {
  // Tela força X11 para overlays funcionarem. Sobreescreva com GDE_OZONE_PLATFORM=wayland para testar nativo.
  const ozone = process.env.GDE_OZONE_PLATFORM || (process.env.DISPLAY ? 'x11' : '');
  // Define a variável de ambiente cedo (lida pelo processo GPU antes do whenReady).
  if (ozone) process.env.ELECTRON_OZONE_PLATFORM = ozone;
  // Também passa como switch de comando (compatibilidade).
  if (ozone) app.commandLine.appendSwitch('ozone-platform', ozone);
}

/**
 * Overlays (HUD, item info, macros) scale with screen height, like Exile-UI:
 * 1080p = 100%, 1440p ≈ 133%, 4K ≈ 200%; the player can still adjust it in Settings → HUD.
 */
const BASE_SCALE = 0.8;
function overlayZoom() {
  const { bounds } = screen.getPrimaryDisplay();
  const user = Number(config?.hud?.scale) || 1;
  // Size 100% is what used to be 80%: BASE_SCALE makes the default smaller (author's request).
  return Math.max(0.4, Math.min(3, (bounds.height / 1080) * BASE_SCALE * user));
}
const BASE_HUD = { width: 440, height: 300 };
function hudSize() {
  const z = overlayZoom();
  return { width: Math.round(BASE_HUD.width * z), height: Math.round(BASE_HUD.height * z) };
}
/** Item/waystone popup: 30% smaller than the other overlays (players' request). */
const ITEM_SCALE = 0.7;
function itemZoom() {
  return overlayZoom() * ITEM_SCALE;
}
function itemWidth() {
  return Math.round(600 * itemZoom());
}
/** Quick regex menu: a bit smaller than the other overlays (compact dimensions). */
function regexZoom() {
  return overlayZoom() * 0.95;
}
/** Quick menus (regex and macros) share size and look. */
function regexWidth() {
  return Math.round(400 * regexZoom());
}
function macroWidth() {
  return regexWidth();
}
/** Price window: a bit smaller than the other overlays (it has a lot of content). */
function priceZoom() {
  // Font ~7% larger (text is small in game); the width in design px shrinks by the same ratio.
  return overlayZoom() * PRICE_FONT_BOOST;
}
const PRICE_FONT_BOOST = 1.07;
function priceWidth() {
  // Real window ~13% narrower than the old one (575 → 500 of the old zoom), then 16% more (420), then +5% (441): in design px, 441 / boost.
  return Math.round((441 / PRICE_FONT_BOOST) * priceZoom());
}
/** Text size of the main window (Settings → Language and text). */
function appZoom() {
  return Math.max(0.8, Math.min(1.6, Number(config?.ui?.appScale) || 1.1));
}
function applyZoom(win) {
  if (win && !win.isDestroyed()) win.webContents.setZoomFactor(win === itemWin ? itemZoom() : win === priceWin || win === priceTipWin ? priceZoom() : win === regexWin || win === macroWin ? regexZoom() : overlayZoom());
}

// Development/tests: separate data folder (does not touch the real settings).
if (process.env.GDE_USER_DATA) app.setPath('userData', process.env.GDE_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let mainWin = null;
let hudWin = null;
let itemWin = null;
let macroWin = null;
let regexWin = null;
let priceWin = null;
/** Preview of a listing's item (shows next to the price window and ignores the mouse). */
let priceTipWin = null;
const priceTip = { rowTop: 0, height: 200, hideTimer: null, shown: false };
let trade = null;
let updater = null;
// Main window over the game (holding ESC or "See route"); minimizes again on a click in the game.
let overGame = false;
let escTimer = null;
let updateTimer = null;
let channel = null;
let obs = null;
const macroState = { visible: false, shownAt: 0, height: 300 };
const regexState = { visible: false, shownAt: 0, height: 400 };
// While a chat macro is using the clipboard, item info ignores changes.
let suppressClipUntil = 0;
const MACRO_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
let configStore;
let stateStore;
let config = {};
let watcher;
let autoDetectTimer = null;
let envTimer = null;
let focusTimer = null;
let lastEnvKey = '';
// Game state as seen by the log: on the login/character selection screen or inside an area.
const game = { atLogin: false, hasArea: false, campaign: false };
let dragTimer = null;
/**
 * Step of the loop that drags the overlays (and the OBS cursor). On Windows the Node clock moves in ~15.6 ms steps:
 * asking for 16 ms becomes ~31 ms (about 30 fps); 8 ms gives ~64 (60 fps). The window only moves when the cursor does.
 */
const DRAG_MS = 8;
// Item info
let clipTimer = null;
let lastClip = '';
let lastSeq = null;
let forceShowUntil = 0;
// Hotkeys are only registered while PoE2 is in the foreground (CapsLock goes back to normal outside the game).
let hotkeysActive = false;
let linuxKeysWarned = false;

/* Diagnostic log (userData/debug.log), to investigate reported problems. */
let debugFile = null;
function dlog(...args) {
  try {
    if (!debugFile) debugFile = path.join(app.getPath('userData'), 'debug.log');
    if (fs.existsSync(debugFile) && fs.statSync(debugFile).size > 512 * 1024) fs.renameSync(debugFile, debugFile + '.old');
    fs.appendFileSync(debugFile, new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') + '\n');
  } catch {
    /* ignore */
  }
}
/** Hotkeys Windows refused (another program already uses the combination): shown in Settings. */
let hotkeyConflicts = new Set();
function tryRegister(accel, fn) {
  try {
    // register() returns false (without an error) when another program already uses the combination.
    if (globalShortcut.register(accel, fn)) return true;
    dlog('atalho NÃO registrado (outro programa usa a tecla?)', { key: accel });
  } catch (err) {
    dlog('atalho falhou', { key: accel, err: err.message });
  }
  hotkeyConflicts.add(accel);
  return false;
}
const priceState = { visible: false, locked: false, engaged: false, holdMods: [], anchor: { x: 0, y: 0 }, shownAt: 0, height: 400, pending: null, lastKey: 0, prevFg: null, gameHwnd: null, guardUntil: 0, pinned: false, moved: null };
let priceWatch = null;
let pricePoll = null;
const itemState = { visible: false, anchor: { x: 0, y: 0 }, shownAt: 0, height: 300 };
let lastFg = { available: false, poeFocused: false };

/** Campaign areas (Acts 1–4 and Interludes). Atlas, hideout and endgame towns are left out. */
function isCampaignArea(id) {
  return /^(g[1-4]|p[1-3])_/.test(id || '');
}

function exportsDir() {
  return path.join(app.getPath('documents'), 'Guia do Exilado');
}

/*
 * Overlays (HUD, item info, macros) load from another origin (gde://overlay) because Chromium zoom
 * is per origin: with everything on file://, the overlay zoom also enlarged the main window.
 */
/*
 * Hardware acceleration can be turned off (Settings → Behavior): with the game maxing out the graphics card,
 * a large app window competing for the same GPU froze both. Must be decided before the app opens.
 */
try {
  const cfgFile = path.join(app.getPath('userData'), 'config.json');
  if (fs.existsSync(cfgFile) && JSON.parse(fs.readFileSync(cfgFile, 'utf8'))?.window?.disableGpu === true) app.disableHardwareAcceleration();
} catch {
  /* no config yet: keep using the graphics card */
}
/* Network service inside the main process: one process fewer (~55 MB). The app only makes a few light requests (price, version, live). */
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
protocol.registerSchemesAsPrivileged([{ scheme: 'gde', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const RENDERER_DIR = path.join(__dirname, '..', 'dist', 'guia-do-exilado', 'browser');

function registerOverlayProtocol() {
  protocol.handle('gde', (req) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html';
    } catch {
      return new Response('', { status: 400 });
    }
    const file = path.normalize(path.join(RENDERER_DIR, rel));
    // With the trailing separator: a sibling folder with a similar name ("browser-x") does not pass the test.
    if (file !== RENDERER_DIR && !file.startsWith(RENDERER_DIR + path.sep)) return new Response('', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function overlayUrl(hash, host = 'overlay') {
  if (DEV_URL) return `${DEV_URL.replace('localhost', host === 'item' ? '[::1]' : '127.0.0.1')}/#/${hash}`;
  return `gde://${host}/index.html#/${hash}`;
}

function rendererUrl(hash) {
  if (DEV_URL) return `${DEV_URL}/#/${hash}`;
  const file = path.join(__dirname, '..', 'dist', 'guia-do-exilado', 'browser', 'index.html');
  return `file://${file.replace(/\\/g, '/')}#/${hash}`;
}

/** Whatever the overlay windows receive also goes to OBS (each overlay is redrawn there, live, with the same data). */
const OBS_CHANNELS = new Set(['hud:state', 'widgets:state', 'macros:show', 'regex:show', 'regex:key', 'item:show']);
function send(win, channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  if (OBS_CHANNELS.has(channel) && obs?.running && win && win !== mainWin && win !== priceWin) obs.publish(channel, payload);
}

/**
 * Tells every window that keeps a copy of the config that it changed. All of them must hear it: they follow the
 * interface language, and the ones that save a setting write the whole config back (an old copy would undo the change).
 */
function broadcastConfig(except) {
  for (const w of [mainWin, hudWin, itemWin, macroWin, regexWin, priceWin, priceTipWin, ...Object.values(widgetWins)]) {
    if (w && !w.isDestroyed() && w.webContents !== except) send(w, 'config:changed', config);
  }
}

/**
 * Rare overlays (macro and regex menus, price preview, widgets) are only created when they need to show up:
 * each window is a Chromium process (~80 MB). Waits for the page to mount (the component already registered its listeners)
 * before sending the first event. Returns false if the window is gone or the page was not ready within 6 s.
 */
function whenOverlayReady(win, selector) {
  return new Promise((resolve) => {
    if (win && win.__ready) return resolve(true);
    const t0 = Date.now();
    const check = () => {
      if (!win || win.isDestroyed() || Date.now() - t0 > 6000) return resolve(false);
      if (win.webContents.isLoading()) return void setTimeout(check, 40);
      win.webContents
        .executeJavaScript(`!!document.querySelector(${JSON.stringify(selector)})`)
        .then((ok) => (ok ? ((win.__ready = true), resolve(true)) : void setTimeout(check, 40)), () => setTimeout(check, 60));
    };
    check();
  });
}

/* ------------------------------------------------------------------ */
/* Log                                                                 */
/* ------------------------------------------------------------------ */

function resolveLogFile() {
  const manual = config?.log?.file;
  if (manual && fs.existsSync(manual)) return manual;
  const found = findClientLogs();
  return found.length ? found[0].file : null;
}

function startWatcher() {
  watcher.setCharacter(config?.log?.character || '');
  const file = resolveLogFile();
  watcher.start(file);
  if (autoDetectTimer) clearInterval(autoDetectTimer);
  if (!config?.log?.file) {
    // Automatic mode: if the game creates a newer log (e.g. LatestClient.txt), switch to it.
    autoDetectTimer = setInterval(() => {
      const found = findClientLogs();
      if (found.length && found[0].file !== watcher.file) watcher.start(found[0].file);
    }, 15000);
  }
}

/* ------------------------------------------------------------------ */
/* Environment: game focus and inactivity (AFK)                        */
/* ------------------------------------------------------------------ */

/** Turns global hotkeys on/off depending on whether the game (or the price window) is in the foreground. */
function syncHotkeys(fg = stableForeground()) {
  const priceFocused = !!priceWin && !priceWin.isDestroyed() && priceWin.isFocused();
  const want = !fg.available || fg.poeFocused || priceFocused;
  if (want !== hotkeysActive) {
    // Only the window class (never the title, which may hold personal data): used to find what steals focus from the game.
    dlog('foco', { jogo: want, via: fg.via || '', classe: fg.className || '(nenhuma)', nossa: BrowserWindow.getFocusedWindow() !== null });
    // Recognized by a tolerant strategy: logs the title (the game's, no personal data) to help tune detection.
    if (fg.via && fg.via !== 'classe+título') dlog('jogo reconhecido por estratégia alternativa', { via: fg.via, titulo: fg.title, classe: fg.className });
    hotkeysActive = want;
    registerHotkeys();
  }
  trackGameForOverlays(fg.available && fg.poeFocused);
}

/**
 * In-game overlays (item, price, macros, regex): kept ready (no delay on hotkey) only while playing.
 * Created when the game gains focus and closed after 3 min without the game (frees ~320 MB for people not playing).
 */
let overlayCoolTimer = null;
let overlaysWarm = false;
function trackGameForOverlays(inGame) {
  if (inGame) {
    if (overlayCoolTimer) clearTimeout(overlayCoolTimer);
    overlayCoolTimer = null;
    if (overlaysWarm) return;
    overlaysWarm = true;
    const hk = config?.hotkeys || {};
    if (hk.macroMenu && macroItems().length && !macroWin) createMacroWindow();
    if (hk.regexMenu && !regexWin) createRegexWindow();
    if (config?.itemInfo?.enabled !== false && !itemWin) createItemWindow();
    if (config?.price?.enabled !== false && !priceWin) createPriceWindow();
  } else if (overlaysWarm && !overlayCoolTimer) {
    overlayCoolTimer = setTimeout(() => {
      overlayCoolTimer = null;
      overlaysWarm = false;
      if (macroWin && !macroState.visible) macroWin.destroy();
      if (regexWin && !regexState.visible) regexWin.destroy();
      if (itemWin && !itemState.visible) itemWin.destroy();
      if (priceWin && !priceState.visible && !priceState.pending) {
        priceWin.destroy();
        if (priceTipWin) priceTipWin.destroy();
      }
    }, 3 * 60 * 1000);
  }
}

/* Last PoE2 window that was in the foreground: focus returns to it when the Guide goes away. */
let lastEnvSent = '';
let lastPoeHwnd = null;
let lastPoeAt = 0;
let returnHwnd = null;

/** Called when the Guide shows up: remembers the game (if it was focused recently) to give focus back on hide. */
function rememberGame() {
  returnHwnd = lastPoeHwnd && Date.now() - lastPoeAt < 3000 ? lastPoeHwnd : returnHwnd;
}

/** Gives focus back to the game when the Guide is hidden/minimized (otherwise the game stayed unfocused until a click). */
function giveBackToGame() {
  const h = returnHwnd;
  returnHwnd = null;
  if (!h) return;
  setTimeout(() => {
    const fg = foregroundInfo();
    if (fg.available && !fg.poeFocused && (BrowserWindow.getFocusedWindow() === null)) restoreForeground(h);
  }, 80);
}

/**
 * Tolerant game focus: between windows, Windows reports "none" (or a passing window,
 * such as the Steam overlay) for an instant. That dropped hotkeys, hid the HUD and paused the timer
 * ("game keeps losing focus"). It only counts as lost if it lasts more than 700 ms.
 */
let fgLostSince = 0;
function stableForeground() {
  const fg = foregroundInfo();
  if (!fg.available || fg.poeFocused) {
    fgLostSince = 0;
    return fg;
  }
  if (!lastFg?.poeFocused) return fg;
  if (!fgLostSince) fgLostSince = Date.now();
  return Date.now() - fgLostSince < 700 ? { ...fg, poeFocused: true } : fg;
}

let gameElevated = false;
// "Game not found": neither focused nor with an open window (PoE class) for more than 8 s. Checked every 3 s.
let gameMissing = false;
let gameSeenAt = Date.now();
let gameCheckAt = 0;
function updateGameMissing(fg) {
  const now = Date.now();
  if (!fg.available) {
    gameMissing = false;
    return;
  }
  if (fg.poeFocused) gameSeenAt = now;
  else if (now - gameCheckAt >= 3000) {
    gameCheckAt = now;
    if (gameWindowExists() !== false) gameSeenAt = now; // found the window (or could not check): no warning
  }
  const missing = now - gameSeenAt > 8000 && !process.env.GDE_SNAPSHOT_DIR;
  if (missing !== gameMissing) {
    gameMissing = missing;
    dlog('jogo não encontrado', { ausente: missing });
  }
}
function pollEnv() {
  setExtraTitle(config?.window?.gameTitle);
  const fg = stableForeground();
  lastFg = fg;
  if (fg.poeFocused && fg.available) {
    lastPoeHwnd = foregroundHandle();
    lastPoeAt = Date.now();
  }
  if (macroState.visible && !process.env.GDE_SNAPSHOT_DIR && (!fg.poeFocused || Date.now() - macroState.shownAt > 15000)) closeMacroMenu();
  if (regexState.visible && !process.env.GDE_SNAPSHOT_DIR && (!fg.poeFocused || Date.now() - regexState.shownAt > 30000)) closeRegexMenu();
  // Game running as administrator and the Guide not: Windows does not deliver global keys (only when the window really is the game).
  if (!fg.poeFocused && gameElevated && Date.now() - lastPoeAt > 10000 && !process.env.GDE_FAKE_ELEVATED) {
    gameElevated = false; // the game was closed: the (!) warning goes away
    dlog('jogo como administrador', { elevado: false });
  }
  if (fg.poeFocused && fg.via && fg.gameElevated !== gameElevated) {
    gameElevated = !!fg.gameElevated;
    dlog('jogo como administrador', { elevado: gameElevated });
  }
  if (process.env.GDE_FAKE_ELEVATED) gameElevated = true; // only to see the (!) warning on screen without the game
  updateGameMissing(fg);
  syncHotkeys(fg);
  evalWidgets(fg);
  // The game may put itself on top again (also "topmost") when focused: raise the overlays again without stealing focus.
  if (fg.poeFocused) {
    try {
      if (hudWin && !hudWin.isDestroyed() && hudWin.isVisible()) hudWin.moveTop();
      for (const k of WIDGET_KINDS) if (widgetShown[k] && widgetWins[k] && !widgetWins[k].isDestroyed()) widgetWins[k].moveTop();
    } catch {
      /* ignore */
    }
  }
  const ours = BrowserWindow.getFocusedWindow() !== null;
  const idleSec = powerMonitor.getSystemIdleTime();
  const env = { focusDetection: fg.available, poeFocused: fg.poeFocused, appFocused: ours, idleSec, hotkeyConflicts: [...hotkeyConflicts], gameElevated, gameMissing };
  // Only notifies the main window when something changed (AFK only matters per whole second).
  const envKey = `${env.focusDetection}|${env.poeFocused}|${env.appFocused}|${Math.floor(idleSec)}|${env.hotkeyConflicts.join(',')}|${gameElevated}|${gameMissing}`;
  if (envKey !== lastEnvSent) {
    lastEnvSent = envKey;
    send(mainWin, 'env:update', env);
  }

  // The HUD only shows inside the game: PoE2 in the foreground and the character in an area
  // (hidden on the login/character selection screen and when another window, the app included, is in front).
  if (hudWin && !hudWin.isDestroyed()) {
    const wanted = config?.hud?.enabled !== false;
    const onlyWithGame = config?.hud?.onlyWithGame !== false;
    // Character in the atlas/endgame (campaign done): the act tracker does not show.
    const hideOutside = config?.hud?.hideOutsideCampaign !== false;
    const inGame = game.hasArea && !game.atLogin && (!hideOutside || game.campaign);
    const focusOk = !onlyWithGame || !fg.available || fg.poeFocused || dragTimer !== null || (overGame && !!mainWin && mainWin.isVisible());
    const visible = wanted && inGame && focusOk;
    const key = String(visible);
    if (key !== lastEnvKey) {
      lastEnvKey = key;
      if (visible) hudWin.showInactive();
      else hudWin.hide();
    }
  }
}

/* ------------------------------------------------------------------ */
/* Windows                                                             */
/* ------------------------------------------------------------------ */

/** Shows the main window over the game (borderless fullscreen), like the Exile-UI menu. */
function showMainOverGame() {
  if (!mainWin) return;
  rememberGame();
  overGame = true;
  overGameAt = Date.now();
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
  mainWin.moveTop();
}

/** Shows the main window normally (tray, second instance, "See route"). */
function showMain() {
  if (!mainWin) return;
  rememberGame();
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

/** Hides the main window (the app keeps running, with a tray icon). */
function hideMain() {
  if (!mainWin || mainWin.isDestroyed()) return;
  overGame = false;
  mainWin.setAlwaysOnTop(false);
  mainWin.hide();
  giveBackToGame();
}

/**
 * ESC with PoE2 focused, like Exile-UI (Hotkeys_ESC):
 * - Held for 250 ms: opens the Guide over the game; the game does not receive ESC (no pause).
 * - Quick tap: first closes whatever is ours (macro menu, item info); if there is nothing,
 *   forwards ONE ESC to the game.
 */
let escWatch = null;
let escHeld = false;
let overGameAt = 0;
function onEscHotkey() {
  if (escWatch) return; // auto-repeat while the key is held down
  const started = Date.now();
  const holdMs = config?.window?.escHoldMs || 250;
  let opened = false;
  escHeld = true;
  escWatch = setInterval(() => {
    const down = isKeyDown(0x1b);
    if (down && !opened && Date.now() - started >= holdMs) {
      opened = true;
      hideItem();
      hidePrice();
      if (macroState.visible) closeMacroMenu();
      if (regexState.visible) closeRegexMenu();
      showMainOverGame();
    }
    if (!down || Date.now() - started > 10000) {
      clearInterval(escWatch);
      escWatch = null;
      escHeld = false;
      if (opened) return;
      if (macroState.visible) closeMacroMenu();
      else if (regexState.visible) closeRegexMenu();
      else if (itemState.visible) hideItem();
      else if (priceState.visible) hidePrice();
      else passEscToGame();
    }
  }, 20);
}

/** Forwards ESC to the game: releases the hotkey, sends the key and registers it again. */
function passEscToGame() {
  try {
    globalShortcut.unregister('Escape');
  } catch {
    /* ignore */
  }
  sendKeyTap(0x1b);
  setTimeout(() => {
    if (hotkeysActive && config?.window?.escMenu !== false) {
      try {
        globalShortcut.register('Escape', onEscHotkey);
      } catch {
        /* ignore */
      }
    }
  }, 60);
}

/* Tray icon (next to the clock): open, hide and quit. */
let tray = null;
let quitting = false;
/** Interface language in the main process (tray and messages): config.ui.lang, or the Windows language on first launch. */
function applyLang() {
  const l = config?.ui?.lang || (String(app.getLocale()).toLowerCase().startsWith('pt') ? 'pt-BR' : 'en');
  setLang(l);
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: tr('Abrir o Guia', 'Open the Guide'), click: () => showMain() },
      { type: 'separator' },
      {
        label: tr('Sair', 'Quit'),
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray() {
  const file = path.join(__dirname, '..', 'dist', 'guia-do-exilado', 'browser', 'favicon.png');
  let img = nativeImage.createFromPath(file);
  if (!img.isEmpty()) img = img.resize({ width: 16, height: 16, quality: 'best' });
  tray = new Tray(img);
  tray.setToolTip('Guia do Exilado');
  applyLang();
  tray.on('click', () => {
    if (mainWin?.isVisible() && !mainWin.isMinimized()) hideMain();
    else showMain();
  });
}

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1320,
    height: 820,
    minWidth: 1200,
    minHeight: 680,
    show: false,
    backgroundColor: '#181613',
    title: 'Guia do Exilado',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#c9a27a', height: 40 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false, // the timer runs in this window
    },
  });
  mainWin.loadURL(rendererUrl('campanha'));
  // Old zoom stored in the profile (from when overlays were also file://): the main window stays at 100%.
  mainWin.webContents.on('did-finish-load', () => {
    mainWin?.webContents.setZoomFactor(appZoom());
    finishSplash();
  });
  mainWin.once('ready-to-show', () => {
    // Starts hidden, tray icon only (Settings → Behavior); shows up when holding ESC in game.
    if (config?.window?.startMinimized === true && !process.env.GDE_SNAPSHOT_DIR) return;
    mainWin.show();
  });
  // ESC inside the Guide opened over the game: hide it and go back to the game.
  // Ignores the ESC still held since opening (and its auto-repeat).
  mainWin.webContents.on('before-input-event', (ev, input) => {
    if (input.key !== 'Escape' || input.type !== 'keyDown' || !overGame) return;
    if (escHeld || input.isAutoRepeat || Date.now() - overGameAt < 400) return;
    ev.preventDefault();
    hideMain();
  });
  // Closing with X only hides: the app keeps running in the tray (quit from the icon menu).
  mainWin.on('close', (ev) => {
    if (quitting || process.env.GDE_SNAPSHOT_DIR) return;
    ev.preventDefault();
    hideMain();
  });
  mainWin.on('minimize', () => giveBackToGame());
  mainWin.on('move', obsPushMain);
  mainWin.on('resize', obsPushMain);
  mainWin.on('blur', () => {
    if (!overGame) return;
    // Right after opening (ESC still held) the game may pull focus back: do not hide, take it again.
    if (escHeld || Date.now() - overGameAt < 800) {
      setTimeout(() => {
        if (overGame && mainWin && !mainWin.isFocused()) mainWin.focus();
      }, 30);
      return;
    }
    overGame = false;
    mainWin.setAlwaysOnTop(false);
    // Clicked on the game: the Guide goes away (still in the tray).
    setTimeout(() => {
      if (!overGame && foregroundInfo().poeFocused) mainWin?.hide();
    }, 50);
  });
  mainWin.on('closed', () => {
    mainWin = null;
    app.quit();
  });
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** Initial position: bottom middle of the screen (the game usually runs borderless fullscreen). */
function defaultHudPosition() {
  const { bounds } = screen.getPrimaryDisplay();
  return {
    x: Math.round(bounds.x + (bounds.width - hudSize().width) / 2),
    y: Math.round(bounds.y + bounds.height - hudSize().height),
  };
}

function saveHudPosition() {
  if (!hudWin) return;
  const [x, y] = hudWin.getPosition();
  config.hud = { ...(config.hud || {}), pos: { x, y }, posH: hudSize().height, posV: 3 };
  configStore.write(config);
}

function createHudWindow() {
  // posV 3: positions saved with the old HUD size are discarded.
  let pos = config?.hud?.posV === 3 && config?.hud?.pos ? config.hud.pos : defaultHudPosition();
  // If the HUD height changed since the position was saved, keep the bottom edge in the same place.
  if (config?.hud?.posV === 3 && config?.hud?.pos) {
    const savedH = config.hud.posH || 134;
    if (savedH !== hudSize().height) pos = { x: pos.x, y: pos.y - (hudSize().height - savedH) };
  }
  hudWin = new BrowserWindow({
    ...hudSize(),
    x: pos.x,
    y: pos.y,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    focusable: false, // clicking the HUD does not take focus from the game
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  hudWin.setAlwaysOnTop(true, 'screen-saver');
  hudWin.setVisibleOnAllWorkspaces(true);
  applyHudLock();
  hudWin.loadURL(overlayUrl('hud'));
  hudWin.webContents.on('did-finish-load', () => applyZoom(hudWin));
  hudWin.on('closed', () => (hudWin = null));
  // Keeps the fixed size even if Windows rescales the window.
  hudWin.on('resize', () => {
    const b = hudWin.getBounds();
    if (b.width !== hudSize().width || b.height !== hudSize().height) hudWin.setBounds({ x: b.x, y: b.y, ...hudSize() });
  });
  lastEnvKey = '';
}

function applyHudLock() {
  if (!hudWin) return;
  // Clicks always pass through the HUD; buttons and the drag handle release the mouse only while the cursor
  // is over them (see startHudHitTest). No "forward": forwarding mouse movement through the whole
  // transparent window made the game stutter when moving the mouse over the HUD.
  hudWin.setIgnoreMouseEvents(true);
  hudHit = false;
  startHudHitTest();
}

let hudRects = [];
let hudHit = false;
let hudHitTimer = null;

/** Releases the HUD mouse only while the cursor is over a button (rectangles sent by the HUD). */
function startHudHitTest() {
  if (hudHitTimer) return;
  hudHitTimer = true;
  const loop = () => {
    // Far from the HUD an occasional check is enough; close to it, 25 ms so the first click is not lost.
    const next = hudHitNear ? 25 : 100;
    setTimeout(loop, next);
    hudHitNear = false;
    hudHitTick();
  };
  loop();
}
let hudHitNear = false;
function hudHitTick() {
  {
    if (!hudWin || hudWin.isDestroyed() || dragTimer || !hudWin.isVisible()) return;
    const p = screen.getCursorScreenPoint();
    const b = hudWin.getBounds();
    // Outside the HUD window there is nothing to test (and the click is never ours).
    if (p.x < b.x - 20 || p.x > b.x + b.width + 20 || p.y < b.y - 20 || p.y > b.y + b.height + 20) {
      if (hudHit && !isKeyDown(0x01)) {
        hudHit = false;
        hudWin.setIgnoreMouseEvents(true);
      }
      return;
    }
    hudHitNear = true;
    const z = overlayZoom();
    // 8 px margin: the mouse is released a bit BEFORE reaching the button, so the first click is not lost.
    const m = 8;
    const inside = hudRects.some((r) => p.x >= b.x + r.x * z - m && p.x <= b.x + (r.x + r.w) * z + m && p.y >= b.y + r.y * z - m && p.y <= b.y + (r.y + r.h) * z + m);
    // While the mouse button is held it is not released (clicking and dragging slightly outside still completes the click).
    if (!inside && hudHit && isKeyDown(0x01)) return;
    if (inside !== hudHit) {
      hudHit = inside;
      hudWin.setIgnoreMouseEvents(!inside);
      if (inside) dlog('hud-mouse', { liberado: true });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Widgets (alarms and pinned notes): small windows over the game       */
/* ------------------------------------------------------------------ */

const WIDGET_KINDS = ['alarm', 'note'];
const WIDGET_WIDTH = { alarm: 300, note: 330 };
const widgetWins = {};
const widgetShown = {};
const widgetDrag = {};
const widgetSize = { alarm: 120, note: 140 };
let widgetStore = null;
let widgetPos = {};
let widgetState = null;

function widgetDefaultPosition(kind) {
  const { bounds } = screen.getPrimaryDisplay();
  const z = overlayZoom();
  return kind === 'alarm'
    ? { x: Math.round(bounds.x + bounds.width - (WIDGET_WIDTH.alarm + 24) * z), y: Math.round(bounds.y + 90 * z) }
    : { x: Math.round(bounds.x + 24 * z), y: Math.round(bounds.y + 140 * z) };
}

function createWidgetWindow(kind) {
  const z = overlayZoom();
  const pos = widgetPos[kind] || widgetDefaultPosition(kind);
  const win = new BrowserWindow({
    width: Math.round(WIDGET_WIDTH[kind] * z),
    height: Math.round(widgetSize[kind] * z),
    x: pos.x,
    y: pos.y,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false, // clicking the widget does not take focus from the game
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadURL(overlayUrl('widget/' + kind));
  win.webContents.on('did-finish-load', () => applyZoom(win));
  win.on('closed', () => {
    widgetWins[kind] = null;
    widgetShown[kind] = false;
  });
  widgetWins[kind] = win;
}

function saveWidgetPosition(kind) {
  const win = widgetWins[kind];
  if (!win || win.isDestroyed() || !widgetStore) return;
  const [x, y] = win.getPosition();
  widgetPos[kind] = { x, y };
  widgetStore.write(widgetPos);
}

/** Shows/hides widgets: only with the game (or the Guide) in the foreground; a ringing alarm always shows. */
function evalWidgets(fg = lastFg) {
  if (!widgetState) return;
  const inGame = !fg.available || fg.poeFocused || BrowserWindow.getFocusedWindow() !== null;
  const ringing = widgetState.alarms.some((a) => a.state === 'ringing');
  const want = {
    alarm: !!widgetState.alarmOverlay && widgetState.alarms.length > 0 && (inGame || ringing),
    note: widgetState.notes.length > 0 && inGame,
  };
  const hasContent = { alarm: !!widgetState.alarmOverlay && widgetState.alarms.length > 0, note: widgetState.notes.length > 0 };
  for (const kind of WIDGET_KINDS) {
    let win = widgetWins[kind];
    if (win && win.isDestroyed()) win = widgetWins[kind] = null;
    // Created only when there is something to show; with no alarms/notes the window (a whole process) is closed.
    if (!win) {
      if (!want[kind]) continue;
      createWidgetWindow(kind);
      win = widgetWins[kind];
    } else if (!hasContent[kind] && !want[kind] && !widgetDrag[kind]) {
      widgetWins[kind] = null;
      widgetShown[kind] = false;
      win.destroy();
      continue;
    }
    const visible = want[kind] || !!widgetDrag[kind];
    if (visible !== !!widgetShown[kind]) {
      widgetShown[kind] = visible;
      if (visible) win.showInactive();
      else win.hide();
    }
  }
}

function registerWidgetIpc() {
  ipcMain.on('widgets:state', (_e, state) => {
    widgetState = state && typeof state === 'object' ? state : null;
    for (const kind of WIDGET_KINDS) send(widgetWins[kind], 'widgets:state', widgetState);
    // Widgets are created on demand: OBS needs the state even when the window does not exist yet.
    if (obs?.running && WIDGET_KINDS.some((k) => !widgetWins[k] || widgetWins[k].isDestroyed())) obs.publish('widgets:state', widgetState);
    evalWidgets();
  });
  ipcMain.on('widgets:ready', (e) => {
    if (widgetState) e.sender.send('widgets:state', widgetState);
    send(mainWin, 'widgets:request-state', null);
  });
  ipcMain.on('widgets:command', (_e, cmd) => {
    dlog('widget-clique', { tipo: String(cmd?.type || '') });
    send(mainWin, 'widgets:command', cmd);
  });
  ipcMain.on('widget:size', (_e, kind, height) => {
    const win = widgetWins[kind];
    if (!win || win.isDestroyed()) return;
    const z = overlayZoom();
    widgetSize[kind] = Math.max(40, Math.min(900, Math.round(Number(height) || 120)));
    const b = win.getBounds();
    win.setBounds({ x: b.x, y: b.y, width: Math.round(WIDGET_WIDTH[kind] * z), height: Math.round(widgetSize[kind] * z) });
  });
  // Drag by the handle: the widget follows the cursor until the button is released.
  ipcMain.on('widget:drag-start', (_e, kind) => {
    const win = widgetWins[kind];
    if (!win || win.isDestroyed()) return;
    if (widgetDrag[kind]) {
      clearInterval(widgetDrag[kind]);
      widgetDrag[kind] = null;
    }
    const cur = screen.getCursorScreenPoint();
    const [wx, wy] = win.getPosition();
    const off = { x: cur.x - wx, y: cur.y - wy };
    let lx = null;
    let ly = null;
    const t0 = Date.now();
    const stop = () => {
      clearInterval(widgetDrag[kind]);
      widgetDrag[kind] = null;
      saveWidgetPosition(kind);
    };
    widgetDrag[kind] = setInterval(() => {
      if (win.isDestroyed()) return stop();
      if (Date.now() - t0 > 250 && !isKeyDown(0x01)) return stop();
      const p = screen.getCursorScreenPoint();
      const x = p.x - off.x;
      const y = p.y - off.y;
      if (x === lx && y === ly) return;
      lx = x;
      ly = y;
      // setBounds with a fixed size: setPosition on scaled monitors makes the window grow.
      const z = overlayZoom();
      win.setBounds({ x, y, width: Math.round(WIDGET_WIDTH[kind] * z), height: Math.round(widgetSize[kind] * z) });
      obsPushOverlay(kind);
    }, DRAG_MS);
  });
  ipcMain.on('widget:drag-end', (_e, kind) => {
    if (!widgetDrag[kind]) return;
    clearInterval(widgetDrag[kind]);
    widgetDrag[kind] = null;
    saveWidgetPosition(kind);
  });
}

/* ------------------------------------------------------------------ */
/* Item info: window near the cursor with the copied item data          */
/* ------------------------------------------------------------------ */

function createItemWindow() {
  itemWin = new BrowserWindow({
    width: itemWidth(),
    height: itemState.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  itemWin.setAlwaysOnTop(true, 'screen-saver');
  itemWin.setIgnoreMouseEvents(true, { forward: true });
  itemWin.loadURL(overlayUrl('item', 'item'));
  itemWin.webContents.on('did-finish-load', () => applyZoom(itemWin));
  itemWin.on('closed', () => {
    itemWin = null;
    itemHit = false;
  });
  startItemHitTest();
}

/*
 * No Linux o "forward" do setIgnoreMouseEvents não existe: a janela ficaria sempre atravessável e os botões
 * do popup (mais detalhes, links do item) nunca receberiam clique. Igual ao HUD, libera o mouse só enquanto o
 * cursor está sobre o popup.
 */
let itemHit = false;
let itemHitTimer = null;
function startItemHitTest() {
  if (!LINUX || itemHitTimer) return;
  itemHitTimer = setInterval(() => {
    if (!itemWin || itemWin.isDestroyed() || !itemState.visible) {
      itemHit = false;
      return;
    }
    const p = screen.getCursorScreenPoint();
    const b = itemWin.getBounds();
    const m = 6;
    const inside = p.x >= b.x - m && p.x <= b.x + b.width + m && p.y >= b.y - m && p.y <= b.y + b.height + m;
    if (inside === itemHit) return;
    itemHit = inside;
    itemWin.setIgnoreMouseEvents(!inside);
  }, 40);
}

/** Opens Craft of Exile (PoE2) with the item imported. Long URLs go through a local redirect page. */
function openCraftOfExile(text) {
  const clean = text
    .replace(/\r\n/g, '\n')
    // Items the character cannot use carry this warning, which breaks the import (same as Exile-UI).
    .replace(/-{8}\nYou cannot use this item[^\n]*\n?/g, '')
    .trim();
  const base = 'https://www.craftofexile.com/?game=poe2';
  if (!looksLikeItem(clean) || clean.length > 20000) {
    shell.openExternal(base);
    return;
  }
  const url = base + '&eimport=' + encodeURIComponent(clean);
  // Windows tends to truncate URLs above ~2000 characters when calling the browser: use a local redirect.
  if (url.length <= 1900) {
    shell.openExternal(url);
    return;
  }
  try {
    const file = path.join(app.getPath('temp'), `gde-craft-of-exile-${Date.now()}.html`);
    const target = JSON.stringify(url).replace(/</g, '\\u003c');
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Craft of Exile</title><body style="background:#111;color:#ccc;font:16px sans-serif">${tr('Abrindo o Craft of Exile...', 'Opening Craft of Exile...')}<script>location.replace(${target})</script>`);
    void shell.openPath(file);
    setTimeout(() => fs.rm(file, { force: true }, () => {}), 60000);
  } catch {
    shell.openExternal(base);
  }
}

/**
 * Game language, detected from the copied item ("Classe do Item:" = Portuguese client). Only switches to Portuguese and only if the player
 * never picked the game language by hand (Settings → Language); whoever prefers English names changes it by hand and it sticks.
 */
function detectGameLanguage(text) {
  if (!/^Classe do Item: /m.test(text)) return;
  const ui = config?.ui || {};
  if (!ui.lang || ui.gameNamesManual || ui.gameNames === 'pt') return; // no language stored yet: let the screen pick the first-launch one
  config.ui = { ...ui, gameNames: 'pt' };
  configStore.write(config);
  broadcastConfig();
  dlog('idioma do jogo detectado', { gameNames: 'pt' });
}

function looksLikeItem(text) {
  // English ("Item Class:" / "Rarity:") or Portuguese ("Classe do Item:" / "Raridade:").
  return (/^Item Class: /m.test(text) && /^Rarity: /m.test(text)) || (/^Classe do Item: /m.test(text) && /^Raridade: /m.test(text));
}

function placeItemWindow() {
  if (!itemWin) return;
  const c = itemState.anchor;
  const { bounds } = screen.getDisplayNearestPoint(c);
  const h = Math.min(itemState.height, bounds.height - 20);
  // To the right of the cursor; if it does not fit, to the left.
  let x = c.x + 28;
  if (x + itemWidth() > bounds.x + bounds.width) x = c.x - itemWidth() - 28;
  let y = c.y - Math.round(h / 3);
  y = Math.max(bounds.y + 10, Math.min(y, bounds.y + bounds.height - h - 10));
  itemWin.setBounds({ x: Math.round(x), y: Math.round(y), width: itemWidth(), height: h });
}

let itemBooting = false;
let pendingItemText = null;
function showItem(text) {
  if (itemWin && itemWin.__ready) return doShowItem(text);
  // Window not ready yet (the game just gained focus): create/wait and show right after.
  // If another text arrives while the window loads, only the last one counts (one press = one panel).
  pendingItemText = text;
  if (itemBooting) return;
  itemBooting = true;
  void (async () => {
    try {
      if (!itemWin) createItemWindow();
      if (await whenOverlayReady(itemWin, 'app-item-info') && pendingItemText !== null) doShowItem(pendingItemText);
    } catch (err) {
      dlog('erro ao abrir o item info', String(err?.message || err));
    } finally {
      itemBooting = false;
      pendingItemText = null;
    }
  })();
}

function doShowItem(text) {
  if (!itemWin) return;
  itemState.anchor = screen.getCursorScreenPoint();
  itemState.shownAt = Date.now();
  itemState.visible = true;
  send(itemWin, 'item:show', text);
  placeItemWindow();
  itemWin.showInactive();
}

function hideItem() {
  if (!itemWin || !itemState.visible) return;
  itemState.visible = false;
  itemWin.setIgnoreMouseEvents(true, { forward: true });
  itemWin.hide();
}

/* ------------------------------------------------------------------ */
/* Price check (modeled on Exiled Exchange 2)                          */
/* ------------------------------------------------------------------ */

function createPriceWindow() {
  priceWin = new BrowserWindow({
    width: priceWidth(),
    height: priceState.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  priceWin.setAlwaysOnTop(true, 'screen-saver');
  // When typing ends, give focus back to the game (the window becomes non-focusable again).
  priceWin.on('blur', () => {
    if (priceWin && !priceWin.isDestroyed()) priceWin.setFocusable(false);
  });
  priceWin.loadURL(overlayUrl('price', 'price'));
  priceWin.webContents.on('did-finish-load', () => applyZoom(priceWin));
  priceWin.on('move', () => obsPushOverlay('price'));
  priceWin.on('closed', () => (priceWin = null));
}

function priceTipWidth() {
  return Math.round(380 * priceZoom());
}

function createPriceTipWindow() {
  priceTipWin = new BrowserWindow({
    width: priceTipWidth(),
    height: priceTip.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  priceTipWin.setAlwaysOnTop(true, 'screen-saver');
  priceTipWin.setIgnoreMouseEvents(true);
  priceTipWin.loadURL(overlayUrl('price-tip', 'price'));
  priceTipWin.webContents.on('did-finish-load', () => applyZoom(priceTipWin));
  priceTipWin.on('move', () => obsPushOverlay('pricetip'));
  priceTipWin.on('closed', () => (priceTipWin = null));
}

/** The preview sits next to the price window (on the side with more room), aligned with the listing row. */
function placePriceTip() {
  if (!priceTipWin || priceTipWin.isDestroyed() || !priceWin || priceWin.isDestroyed()) return;
  const b = priceWin.getBounds();
  const { bounds } = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y + 10 });
  const w = priceTipWidth();
  const h = Math.min(Math.round(priceTip.height * priceZoom()), bounds.height - 12);
  const left = b.x - bounds.x >= w + 8;
  const x = left ? b.x - w - 4 : b.x + b.width + 4;
  let y = b.y + Math.round(priceTip.rowTop) - 8;
  y = Math.max(bounds.y + 6, Math.min(y, bounds.y + bounds.height - h - 6));
  priceTipWin.setBounds({ x: Math.round(Math.min(Math.max(bounds.x, x), bounds.x + bounds.width - w)), y: Math.round(y), width: w, height: h });
}

function hidePriceTip() {
  if (priceTip.hideTimer) clearTimeout(priceTip.hideTimer);
  priceTip.hideTimer = null;
  priceTip.shown = false;
  if (priceTipWin && !priceTipWin.isDestroyed() && priceTipWin.isVisible()) priceTipWin.hide();
}

/**
 * Same position as Exiled Exchange 2: next to the game's side panel, opposite the cursor
 * (cursor on the right half → window left of the right panel; otherwise right of the left panel).
 * The game panel is 986/1600 of the screen height.
 */
function placePriceWindow() {
  if (!priceWin) return;
  const c = priceState.anchor;
  const { bounds } = screen.getDisplayNearestPoint(c);
  const w = priceWidth();
  const h = Math.min(priceState.height, bounds.height - 12);
  const panel = Math.round(bounds.height * (986 / 1600));
  const x = c.x - bounds.x > bounds.width / 2 ? bounds.x + bounds.width - panel - w : bounds.x + panel;
  const y = bounds.y + 6;
  // Window dragged by the player: keeps its place (only the height changes) until the next check.
  if (priceState.moved) {
    const m = priceState.moved;
    const d = screen.getDisplayNearestPoint({ x: m.x, y: m.y }).bounds;
    const mh = Math.min(priceState.height, d.height - 12);
    return priceWin.setBounds({ x: Math.round(Math.min(Math.max(d.x, m.x), d.x + d.width - w)), y: Math.round(Math.min(Math.max(d.y, m.y), d.y + d.height - mh)), width: w, height: mh });
  }
  priceWin.setBounds({ x: Math.round(Math.max(bounds.x, x)), y, width: w, height: h });
}

/** Dragging the price window by the top bar: it follows the cursor until the button is released. */
let priceDragTimer = null;
function endPriceDrag() {
  if (!priceDragTimer) return;
  clearInterval(priceDragTimer);
  priceDragTimer = null;
}

let priceBooting = false;
let pendingPrice = null;
function showPrice(text, locked) {
  if (priceWin && priceWin.__ready) return doShowPrice(text, locked);
  pendingPrice = { text, locked };
  if (priceBooting) return;
  priceBooting = true;
  void (async () => {
    try {
      if (!priceWin) createPriceWindow();
      if (await whenOverlayReady(priceWin, 'app-price-check') && pendingPrice) doShowPrice(pendingPrice.text, pendingPrice.locked);
    } catch (err) {
      dlog('erro ao abrir a checagem de preço', String(err?.message || err));
    } finally {
      priceBooting = false;
      pendingPrice = null;
    }
  })();
}

function doShowPrice(text, locked) {
  if (!priceWin) return;
  // The listing preview is only created on the first check (when the player may hover a row).
  if (!priceTipWin) createPriceTipWindow();
  hideItem();
  priceState.anchor = screen.getCursorScreenPoint();
  priceState.shownAt = Date.now();
  priceState.visible = true;
  priceState.locked = !!locked;
  priceState.engaged = false;
  priceState.guardUntil = Date.now() + 1500;
  priceState.pinned = false;
  priceState.moved = null;
  endPriceDrag();
  priceState.holdMods = modifiersOf(locked ? config?.hotkeys?.priceLocked : config?.hotkeys?.priceCheck);
  startPriceWatch();
  send(priceWin, 'price:show', { text, locked: !!locked });
  placePriceWindow();
  priceWin.showInactive();
  if (obs?.running) obsMirrorTick();
}

function hidePrice() {
  endPriceDrag();
  if (!priceWin || !priceState.visible) return;
  priceState.visible = false;
  stopPriceWatch();
  hidePriceTip();
  priceWin.setFocusable(false);
  priceWin.hide();
}

/**
 * Two modes, like Exiled Exchange 2:
 *  - "auto-close" (default Ctrl+D): closes when the mouse moves away; holding Ctrl keeps it open;
 *  - "no auto-close" (default Ctrl+Alt+D): stays open until Esc, × or a click outside.
 * One press = one item copy and one search.
 */
function startPriceCheck(locked) {
  const now = Date.now();
  // Key auto-repeat (starts ~500 ms later): ignored while waiting for the item or right after opening.
  if (now - priceState.lastKey < 350 || priceState.pending || (priceState.visible && now - priceState.shownAt < 1200)) return;
  priceState.lastKey = now;
  const fg = foregroundInfo();
  const ours = !!priceWin && !priceWin.isDestroyed() && priceWin.isFocused();
  if (!fg.poeFocused && !ours) return;
  if (priceState.visible && priceState.locked && locked) {
    hidePrice();
    return;
  }
  // Remembers the game window: if something steals its focus right after the price window opens, focus goes back.
  if (fg.poeFocused) priceState.gameHwnd = foregroundHandle();
  const accel = locked ? config?.hotkeys?.priceLocked : config?.hotkeys?.priceCheck;
  priceState.pending = { locked, until: now + 1500 };
  copyItemForPrice(accel || '', !locked);
  // Checks the clipboard every 40 ms while waiting for the item (like Exiled Exchange 2: 48 ms).
  if (pricePoll) clearInterval(pricePoll);
  pricePoll = setInterval(() => {
    if (!priceState.pending || Date.now() > priceState.pending.until) {
      clearInterval(pricePoll);
      pricePoll = null;
      priceState.pending = null;
      return;
    }
    void clipboardTick();
  }, 40);
}

function startPriceWatch() {
  if (priceWatch) return;
  priceWatch = setInterval(priceTick, 60);
}
function stopPriceWatch() {
  if (priceWatch) clearInterval(priceWatch);
  priceWatch = null;
}

let priceKeyWasDown = false;
/** Closes on: Esc, click outside or (in "auto-close" mode) moving the mouse away without holding Ctrl. */
function priceTick() {
  if (!priceState.visible || !priceWin || priceWin.isDestroyed()) return stopPriceWatch();
  const p = screen.getCursorScreenPoint();
  const b = priceWin.getBounds();
  const inside = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
  const age = Date.now() - priceState.shownAt;
  // Safety net: if the game lost focus without the player asking (the price window must never take it), give it back.
  if (Date.now() < priceState.guardUntil && priceState.gameHwnd && !priceWin.isFocused() && !foregroundInfo().poeFocused) restoreForeground(priceState.gameHwnd);
  // Left click outside the window = the "hide-on-blur" of Exiled Exchange 2.
  const click = isKeyDown(0x01);
  // Pinned: only closes with ×, Esc or unpinning (like "Require using the close button" in PoE Overlay II).
  // Meant for screenshots: neither a click outside nor a distant mouse closes the window.
  if (priceState.pinned) {
    priceKeyWasDown = click;
    return;
  }
  if (click && !priceKeyWasDown && !inside && age > 500 && !priceWin.isFocused()) {
    priceKeyWasDown = true;
    return hidePrice();
  }
  priceKeyWasDown = click;
  if (priceState.locked) return;
  if (inside) {
    priceState.engaged = true;
    return;
  }
  const holding = priceState.holdMods.some((m) => isKeyDown(m === 'ctrl' ? 0x11 : m === 'alt' ? 0x12 : 0x10));
  if (holding || age < 600) return;
  // Before entering the window, distance is measured to the item spot; afterwards, to the window itself.
  const margin = Math.round(40 * priceZoom());
  let dist;
  if (priceState.engaged) {
    const dx = Math.max(b.x - p.x, 0, p.x - (b.x + b.width));
    const dy = Math.max(b.y - p.y, 0, p.y - (b.y + b.height));
    dist = Math.hypot(dx, dy);
  } else {
    dist = Math.hypot(p.x - priceState.anchor.x, p.y - priceState.anchor.y);
  }
  if (dist > margin) hidePrice();
}

let clipBusy = false;
async function clipboardTick() {
  if (clipBusy) return;
  clipBusy = true;
  try {
    await clipboardTickInner();
  } catch (err) {
    dlog('erro no item info', String(err && err.stack ? err.stack : err));
  } finally {
    clipBusy = false;
  }
}

/*
 * No Electron 45 a área de transferência pode não chegar ao sistema no Linux: readText pode voltar vazio e
 * writeText pode não alterar o que outros programas veem. Usa as ferramentas do desktop como reserva:
 * wl-paste/wl-copy (Wayland) e xclip/xsel (X11). Sem elas, continua valendo o clipboard do Electron.
 */
const CLIP_FALLBACK_MS = 700;
let clipFallbackCheckedAt = 0;
let clipFallbackValue = '';

function clipTools() {
  const read = [];
  const write = [];
  if (process.env.WAYLAND_DISPLAY) {
    read.push(['wl-paste', ['--no-newline']]);
    write.push(['wl-copy', []]);
  }
  read.push(['xclip', ['-o', '-selection', 'clipboard']], ['xsel', ['--clipboard', '--output']]);
  write.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
  return { read, write };
}

function runClipTool(cmd, args) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: 1200, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    } catch {
      resolve('');
    }
  });
}

/** Lê a área de transferência pela ferramenta do desktop (com cache curto: o item info chama a cada 200 ms). */
async function readClipboardFallback() {
  const now = Date.now();
  if (now - clipFallbackCheckedAt < CLIP_FALLBACK_MS) return clipFallbackValue;
  clipFallbackCheckedAt = now;
  let text = '';
  for (const [cmd, args] of clipTools().read) {
    text = await runClipTool(cmd, args);
    if (text) break;
  }
  clipFallbackValue = text;
  return text;
}

function writeClipboardFallback(text) {
  const [cmd, args] = clipTools().write[0];
  try {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => {});
    p.stdin.end(text);
  } catch {
    /* ferramenta ausente */
  }
}

/** No Electron 45 a leitura da área de transferência é assíncrona (Promise<string>). */
async function readClipboardText() {
  const t = await clipboard.readText();
  if (typeof t === 'string' && t) return t;
  if (!LINUX) return typeof t === 'string' ? t : '';
  return readClipboardFallback();
}

/** Escreve no clipboard pelo Electron e, no Linux, também pela ferramenta do desktop. */
async function writeClipboardText(text) {
  try {
    await clipboard.writeText(text);
  } catch {
    /* segue para a reserva */
  }
  if (LINUX) writeClipboardFallback(text);
}

async function clipboardTickInner() {
  // Detects each new copy by the Windows sequence number (or, without it, by the text changing).
  const seq = clipboardSequence();
  let changed = false;
  let text = null;
  if (Date.now() < suppressClipUntil) {
    lastSeq = seq;
    return;
  }
  // GGG policy (overlays): the clipboard is only read because of a player action in the game.
  // Copies made outside PoE2 (browser, password manager...) are never read, not even to be discarded later.
  const mayRead = () => {
    const fg = foregroundInfo();
    const priceWanted = !!priceState.pending && Date.now() < priceState.pending.until;
    return !fg.available || fg.poeFocused || priceWanted || Date.now() < forceShowUntil || !!process.env.GDE_SNAPSHOT_DIR;
  };
  if (seq !== null) {
    if (seq !== lastSeq) {
      lastSeq = seq;
      if (mayRead()) {
        changed = true;
        text = await readClipboardText();
      }
    }
  } else if (mayRead()) {
    text = await readClipboardText();
    if (text !== lastClip) changed = true;
  }
  if (changed) {
    lastClip = text;
    const isItem = looksLikeItem(text);
    // The game did not copy an item (cursor on an empty spot): do not let the price request pick up some later copy.
    if (!isItem) priceState.pending = null;
    if (isItem) {
      // Focus measured now (not the last second's): the player has just copied in the game.
      const fg = foregroundInfo();
      lastFg = fg;
      const priceWanted = !!priceState.pending && Date.now() < priceState.pending.until;
      const ok = !fg.available || fg.poeFocused || priceWanted || Date.now() < forceShowUntil || !!process.env.GDE_SNAPSHOT_DIR;
      dlog('item copiado', { ok, poeFocused: fg.poeFocused, cls: fg.className, firstLine: text.split(/\r?\n/)[0] });
      if (ok && fg.poeFocused) detectGameLanguage(text);
      if (ok) {
        const pend = priceState.pending;
        priceState.pending = null;
        if (pend && Date.now() < pend.until) {
          showPrice(text, pend.locked);
          return;
        }
        if (config?.itemInfo?.enabled !== false) {
          showItem(text);
          return;
        }
      }
    }
  }
  if (itemState.visible) {
    // Goes away when the mouse moves off, after a while or if the game loses focus.
    const p = screen.getCursorScreenPoint();
    const dist = Math.hypot(p.x - itemState.anchor.x, p.y - itemState.anchor.y);
    const tooOld = Date.now() - itemState.shownAt > 30000;
    // With the mouse over the panel (to click the links) it does not go away.
    const b = itemWin.getBounds();
    if (p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height) return;
    const lostFocus = lastFg.available && !lastFg.poeFocused && !process.env.GDE_SNAPSHOT_DIR;
    if (dist > 220 || tooOld || lostFocus) hideItem();
  }
}

function startClipboardWatch() {
  const enabled = config?.itemInfo?.enabled !== false || config?.price?.enabled !== false;
  if (enabled && !clipTimer) {
    // Does not read the clipboard content when starting (GGG policy: only on a player action in the game). The Windows
    // sequence number is enough to ignore what had been copied before.
    lastClip = '';
    lastSeq = clipboardSequence();
    dlog('item info ligado', { seq: lastSeq });
    clipTimer = setInterval(() => {
      void clipboardTick();
    }, 200);
  } else if (!enabled && clipTimer) {
    clearInterval(clipTimer);
    clipTimer = null;
    hideItem();
  }
}

/* ------------------------------------------------------------------ */
/* Chat macros                                                         */
/* ------------------------------------------------------------------ */

function macroItems() {
  return Array.isArray(config?.macros?.items) ? config.macros.items.filter((m) => m && m.command).slice(0, 9) : [];
}

function createMacroWindow() {
  macroWin = new BrowserWindow({
    width: macroWidth(),
    height: macroState.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  macroWin.setAlwaysOnTop(true, 'screen-saver');
  macroWin.loadURL(overlayUrl('macros'));
  macroWin.webContents.on('did-finish-load', () => applyZoom(macroWin));
  macroWin.on('closed', () => (macroWin = null));
}

function placeMacroWindow() {
  const c = screen.getCursorScreenPoint();
  const { bounds } = screen.getDisplayNearestPoint(c);
  const h = Math.min(macroState.height, bounds.height - 20);
  const x = Math.max(bounds.x + 10, Math.min(c.x - Math.round(macroWidth() / 2), bounds.x + bounds.width - macroWidth() - 10));
  const y = Math.max(bounds.y + 10, Math.min(c.y - Math.round(h / 2), bounds.y + bounds.height - h - 10));
  macroWin.setBounds({ x, y, width: macroWidth(), height: h });
}

let macroBooting = false;
async function openMacroMenu() {
  if (macroBooting || !foregroundInfo().poeFocused) return;
  const items = macroItems();
  if (!items.length) return;
  if (!macroWin || !macroWin.__ready) {
    macroBooting = true;
    let ok = false;
    try {
      if (!macroWin) createMacroWindow();
      ok = await whenOverlayReady(macroWin, '.menu');
    } finally {
      macroBooting = false;
    }
    if (!ok || !macroWin || !foregroundInfo().poeFocused) return;
  }
  // Both menus use the number keys: only one can be open.
  closeRegexMenu();
  send(macroWin, 'macros:show', items);
  placeMacroWindow();
  macroWin.showInactive();
  macroState.visible = true;
  macroState.shownAt = Date.now();
  // While the menu is open, 1–9 choose and Esc closes.
  MACRO_KEYS.forEach((k, i) => {
    try {
      globalShortcut.register(k, () => (k === 'Escape' ? closeMacroMenu() : void runMacro(i)));
    } catch {
      /* key already taken */
    }
  });
}

function closeMacroMenu() {
  if (!macroState.visible) return;
  macroState.visible = false;
  for (const k of MACRO_KEYS) {
    try {
      globalShortcut.unregister(k);
    } catch {
      /* ignore */
    }
  }
  macroWin?.hide();
}

/** Pending restore of the player's clipboard after a chat message. */
let clipRestore = null;

function cancelClipRestore() {
  if (clipRestore) clearTimeout(clipRestore.timer);
  clipRestore = null;
}

/** One player choice = one chat message (Enter, Ctrl+V, Enter). */
async function sendChatCommand(command) {
  // One key = one message: only the first line counts (a line break in the text would send more than one message).
  const text = String(command || '').split(/\r?\n/)[0].trim().slice(0, 256);
  if (!text || !foregroundInfo().poeFocused) return;
  suppressClipUntil = Date.now() + 2000;
  // A second message right after another: the clipboard still holds the first one, so keeps what was saved before it.
  const previous = clipRestore ? clipRestore.text : await readClipboardText();
  cancelClipRestore();
  await writeClipboardText(text);
  sendChatPaste();
  // A whisper starts with the other player's name, which does not go to the log.
  dlog('chat macro', { command: text.startsWith('@') ? 'whisper' : text.split(' ')[0] });
  // Restores what was in the clipboard.
  const timer = setTimeout(() => {
    clipRestore = null;
    void writeClipboardText(previous);
  }, 500);
  clipRestore = { text: previous, timer };
}

async function runMacro(index) {
  const item = macroItems()[index];
  closeMacroMenu();
  if (item) await sendChatCommand(item.command);
}

/* ------------------------------------------------------------------ */
/* Quick regex menu (F6): pick a search without opening the app         */
/* ------------------------------------------------------------------ */

const REGEX_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Up', 'Down', 'Return'];

function regexItems() {
  const q = config?.regex?.quick || {};
  const saved = Array.isArray(config?.regex?.saved) ? config.regex.saved : [];
  let list = saved.filter((s) => s && Array.isArray(s.variants) && s.variants.some((v) => typeof v === 'string' && v));
  if (q.onlyFavorites !== false) {
    const favs = list.filter((s) => s.fav);
    if (favs.length) list = favs;
  }
  return list.slice(0, 9).map((s) => ({
    id: String(s.id),
    name: String(s.name || '').slice(0, 60),
    variants: s.variants.filter((v) => typeof v === 'string' && v).slice(0, 10).map((v) => v.slice(0, 500)),
  }));
}

function createRegexWindow() {
  regexWin = new BrowserWindow({
    width: regexWidth(),
    height: regexState.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    fullscreenable: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  regexWin.setAlwaysOnTop(true, 'screen-saver');
  regexWin.loadURL(overlayUrl('regex-quick', 'regex'));
  regexWin.webContents.on('did-finish-load', () => applyZoom(regexWin));
  regexWin.on('closed', () => (regexWin = null));
}

function placeRegexWindow() {
  // Always next to the mouse.
  const c = screen.getCursorScreenPoint();
  const { bounds } = screen.getDisplayNearestPoint(c);
  const w = regexWidth();
  const h = Math.min(regexState.height, bounds.height - 20);
  let x = c.x + 24;
  if (x + w > bounds.x + bounds.width - 10) x = c.x - w - 24;
  let y = c.y - Math.round(h / 3);
  x = Math.max(bounds.x + 10, Math.min(x, bounds.x + bounds.width - w - 10));
  y = Math.max(bounds.y + 10, Math.min(y, bounds.y + bounds.height - h - 10));
  regexWin.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h });
}

let regexBooting = false;
async function openRegexMenu() {
  if (regexBooting || !foregroundInfo().poeFocused) return;
  if (!regexWin || !regexWin.__ready) {
    regexBooting = true;
    let ok = false;
    try {
      if (!regexWin) createRegexWindow();
      ok = await whenOverlayReady(regexWin, '.menu');
    } finally {
      regexBooting = false;
    }
    if (!ok || !regexWin || !foregroundInfo().poeFocused) return;
  }
  const items = regexItems();
  const q = config?.regex?.quick || {};
  closeMacroMenu();
  hideItem();
  send(regexWin, 'regex:show', { items, last: q.remember !== false ? q.lastId || null : null });
  placeRegexWindow();
  regexWin.showInactive();
  regexState.visible = true;
  regexState.shownAt = Date.now();
  // While the menu is open, 1–9, arrows and Enter choose; Esc closes.
  for (const k of REGEX_KEYS) {
    try {
      globalShortcut.register(k, () => send(regexWin, 'regex:key', k));
    } catch {
      /* key already taken */
    }
  }
}

function closeRegexMenu() {
  if (!regexState.visible) return;
  regexState.visible = false;
  for (const k of REGEX_KEYS) {
    try {
      globalShortcut.unregister(k);
    } catch {
      /* ignore */
    }
  }
  regexWin?.hide();
}

/** Waits (ms) before Ctrl+F and between Ctrl+F and Ctrl+V (tested by the author in game on 2026-11-30: 15 + 45 worked great). */
const PASTE_WAIT_BEFORE_FIND = 15;
const PASTE_WAIT_BEFORE_PASTE = 45;

/** One player choice = the search goes to the clipboard and into the search field. */
async function pickRegex(id, variantIndex) {
  const item = regexItems().find((s) => s.id === String(id));
  if (!item) return;
  const text = item.variants[Math.max(0, Math.min(item.variants.length - 1, Number(variantIndex) || 0))];
  const q = config?.regex?.quick || {};
  suppressClipUntil = Date.now() + 2000;
  // A chat message sent just before must not put the old clipboard back over the search.
  cancelClipRestore();
  try {
    // The paste only goes after the search really is in the clipboard (writing is asynchronous).
    await writeClipboardText(text);
  } catch (err) {
    dlog('regex rapida erro', String(err && err.message ? err.message : err));
    return;
  }
  if (q.remember !== false && q.lastId !== item.id) {
    config.regex = { ...(config.regex || {}), quick: { ...q, lastId: item.id } };
    configStore.write(config);
    broadcastConfig();
  }
  if (q.closeAfter !== false) closeRegexMenu();
  dlog('regex rapida', { id: item.id });
  // With PoE2 in the foreground: Ctrl+F (focuses the search field) and Ctrl+V (pastes the search).
  if (foregroundInfo().poeFocused) {
    // Waits: the 1st lets the chosen key be released; the 2nd gives the game time to focus the field before pasting.
    // They only change timing, not the number of keys: one player choice = Ctrl+F and Ctrl+V, as before.
    setTimeout(() => {
      sendCtrlTap(0x46);
      setTimeout(() => sendCtrlTap(0x56), PASTE_WAIT_BEFORE_PASTE);
    }, PASTE_WAIT_BEFORE_FIND);
  }
}

/* ------------------------------------------------------------------ */
/* Hotkeys (registered only while PoE2 is in the foreground)           */
/* ------------------------------------------------------------------ */

function registerHotkeys() {
  closeMacroMenu();
  closeRegexMenu();
  globalShortcut.unregisterAll();
  if (!hotkeysActive) return;
  hotkeyConflicts = new Set(); // only rebuilt on a real registration: the warning stays visible when the player opens the Guide
  const hk = config?.hotkeys || {};
  // Chat macros: only work after the player chooses a key.
  const bindFn = (accel, fn) => {
    if (accel) tryRegister(accel, fn);
  };
  // No Linux ainda não há envio de teclas (keybd_event). Esses atalhos ficariam "mortos" e, pior, roubariam
  // teclas do jogo (ESC, CapsLock, F5). O guia/HUD e o menu de regex (que só copia texto) continuam valendo.
  if (LINUX && !linuxKeysWarned) {
    linuxKeysWarned = true;
    dlog('linux: atalhos que enviam teclas desativados', { escMenu: true, omnikey: true, macros: true, preco: true });
  }
  if (!LINUX) {
    bindFn(hk.hideout, () => void sendChatCommand('/hideout'));
    if (config?.window?.escMenu !== false) bindFn('Escape', onEscHotkey);
    bindFn(hk.macroMenu, () => (macroState.visible ? closeMacroMenu() : openMacroMenu()));
  }
  bindFn(hk.regexMenu, () => (regexState.visible ? closeRegexMenu() : openRegexMenu()));
  if (!LINUX && config?.price?.enabled !== false) {
    if (hk.priceLocked && hk.priceLocked === hk.priceCheck) dlog('atalhos de preço iguais: só o primeiro vale', { key: hk.priceLocked });
    bindFn(hk.priceLocked, () => startPriceCheck(true));
    bindFn(hk.priceCheck, () => startPriceCheck(false));
  }
  const bind = (accel, cmd) => {
    if (accel) tryRegister(accel, () => send(mainWin, 'hud:command', cmd));
  };
  bind(hk.prev, { type: 'prev' });
  bind(hk.next, { type: 'next' });
  bind(hk.pause, { type: 'pause' });
  if (!LINUX) {
    const omnikey = hk.omnikey ?? 'Capslock';
    if (omnikey && config?.itemInfo?.omnikey !== false) {
      const ok = tryRegister(omnikey, () => {
        // Only acts with PoE2 in the foreground: one player key = one Ctrl+Alt+C.
        const fg = foregroundInfo();
        dlog('omnikey', { poeFocused: fg.poeFocused, cls: fg.className });
        if (!fg.poeFocused) return;
        forceShowUntil = Date.now() + 1500;
        sendAdvancedCopy();
      });
      dlog('omnikey registrada', { key: omnikey, ok });
    }
  }
  if (hk.toggleHud) {
    tryRegister(hk.toggleHud, () => {
      config.hud = { ...(config.hud || {}), enabled: config?.hud?.enabled === false };
      configStore.write(config);
      broadcastConfig();
      lastEnvKey = '';
      pollEnv();
    });
  }
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

/** Turns the OBS server on/off according to Settings → Streaming (OBS). */
function syncObsServer(prev) {
  const c = config?.obs;
  const want = !!(c?.enabled && c?.key);
  const port = Number(c?.port) || 47631;
  if (!obs) return;
  if (!want) {
    obs.stop();
    stopObsMirror();
    return;
  }
  if (!obs.running || obs.port !== port || prev?.obs?.key !== c.key || obs.error) obs.start(port);
  startObsMirror();
}

/*
 * OBS mirror: every 200 ms checks which overlays are visible and where (HUD, timer, notes, popups,
 * macros). The content is drawn by OBS itself from the same data: no image is generated.
 */
let obsTimer = null;
const obsPrev = new Map();

let obsAppView = false;
const obsPushAt = {};
/** Overlay window being dragged/resized: OBS follows the position right away (~60 times a second), not every 200 ms. */
function obsPushOverlay(name) {
  if (!obs?.running || !obs.hasClients) return;
  const ent = OBS_OVERLAYS.find((o) => o[0] === name);
  const win = ent && ent[1]();
  if (!win || win.isDestroyed() || (name === 'main' && !obsAppView) || (REC_WINS.includes(name) && !obsRecGot[name])) return;
  const now = Date.now();
  if (now - (obsPushAt[name] || 0) < DRAG_MS) return;
  obsPushAt[name] = now;
  const d = screen.getPrimaryDisplay().bounds;
  const b = win.getBounds();
  const rect = { x: b.x - d.x, y: b.y - d.y, w: b.width, h: b.height };
  const zoom = win.webContents.getZoomFactor();
  obs.setLayer(name, null, rect, ent[2], { live: true, zoom, route: ent[3] });
  obsPrev.set(name, JSON.stringify(rect) + '|' + zoom);
}
const obsPushMain = () => obsPushOverlay('main');

/** Windows cursor over the mirrored app: real mouse position (not the recorded one), sent only while the app is open. */
let obsCursorTimer = null;
let obsCursorLast = '';
function obsCursorTick() {
  if (!obs?.running || !obs.hasClients || !obsAppView || !mainWin || mainWin.isDestroyed()) return;
  const p = screen.getCursorScreenPoint();
  const b = mainWin.getBounds();
  const inside = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
  const down = inside && isKeyDown(0x01);
  const fx = Math.round(((p.x - b.x) / b.width) * 10000) / 10000;
  const fy = Math.round(((p.y - b.y) / b.height) * 10000) / 10000;
  const key = inside + '|' + fx + '|' + fy + '|' + down;
  if (key === obsCursorLast) return;
  obsCursorLast = key;
  obs.publishCursor({ i: inside, x: fx, y: fy, d: down });
}
function obsCursor(on) {
  if (on && !obsCursorTimer) obsCursorTimer = setInterval(obsCursorTick, DRAG_MS);
  else if (!on && obsCursorTimer) {
    clearInterval(obsCursorTimer);
    obsCursorTimer = null;
    obsCursorLast = '';
  }
}
/** Overlays mirrored in OBS: [name, window, layer, page route that OBS draws]. The main app is NOT mirrored. */
const OBS_OVERLAYS = [
  ['hud', () => hudWin, 1, 'hud'],
  ['alarm', () => widgetWins.alarm, 3, 'widget/alarm'],
  ['note', () => widgetWins.note, 3, 'widget/note'],
  ['item', () => itemWin, 4, 'item'],
  ['macros', () => macroWin, 5, 'macros'],
  ['regex', () => regexWin, 6, 'regex-quick'],
  ['main', () => mainWin, 2, 'app'],
  // Price check and listing preview: recorded windows (rrweb), like the open app, because they have their own state (search, filters).
  ['price', () => priceWin, 7, 'app'],
  ['pricetip', () => priceTipWin, 8, 'app'],
];
/** Recorded windows (besides the app): on only while visible and with OBS connected; "got" = the 1st full frame arrived. */
const REC_WINS = ['price', 'pricetip'];
const obsRec = { price: false, pricetip: false };
const obsRecGot = { price: false, pricetip: false };
const recWin = (name) => (name === 'main' ? mainWin : name === 'price' ? priceWin : priceTipWin);
function recName(wc) {
  for (const n of ['main', ...REC_WINS]) {
    const w = recWin(n);
    if (w && !w.isDestroyed() && w.webContents === wc) return n;
  }
  return '';
}
function setObsRec(name, on) {
  if (obsRec[name] === on) return;
  obsRec[name] = on;
  if (!on) obsRecGot[name] = false;
  const w = recWin(name);
  if (w && !w.isDestroyed()) send(w, 'obs:app-view', on);
}

function startObsMirror() {
  if (!obsTimer) obsTimer = setInterval(obsMirrorTick, 200);
}

function stopObsMirror() {
  obsCursor(false);
  for (const n of REC_WINS) setObsRec(n, false);
  if (obsAppView) {
    obsAppView = false;
    send(mainWin, 'obs:app-view', false);
  }
  if (obsTimer) clearInterval(obsTimer);
  obsTimer = null;
  obsPrev.clear();
}

/** Only position, size and visibility: OBS draws each overlay's content itself (no image capture). */
function obsMirrorTick() {
  if (!obs?.running) return;
  try {
    const d = screen.getPrimaryDisplay().bounds;
    if (obs.hasClients) obs.setScreen(d.width, d.height);
    // The big app only shows in OBS when it is open over the game (ESC); then the window records its own DOM.
    const appWanted = !!obs.hasClients && overGame && !!mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized();
    if (appWanted !== obsAppView) {
      obsAppView = appWanted;
      obsCursor(appWanted);
      dlog('obs-app', { ligado: appWanted });
      send(mainWin, 'obs:app-view', appWanted);
    }
    for (const [name, get, z, route] of OBS_OVERLAYS) {
      const win = get();
      const shown = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !(name === 'main' && !overGame);
      if (REC_WINS.includes(name)) setObsRec(name, shown && !!obs.hasClients);
      if (!shown) {
        obs.hideLayer(name);
        obsPrev.delete(name);
        continue;
      }
      if (!obs.hasClients) continue;
      // Only shows after the first new frame (otherwise the previous check flashes for an instant).
      if (REC_WINS.includes(name) && !obsRecGot[name]) continue;
      const b = win.getBounds();
      const rect = { x: b.x - d.x, y: b.y - d.y, w: b.width, h: b.height };
      const zoom = win.webContents.getZoomFactor();
      const key = JSON.stringify(rect) + '|' + zoom;
      if (obsPrev.get(name) === key) continue;
      obs.setLayer(name, null, rect, z, { live: true, zoom, route });
      obsPrev.set(name, key);
    }
  } catch (err) {
    dlog('obs-mirror', { error: String(err?.message || err).slice(0, 120) });
  }
}

function registerIpc() {
  ipcMain.handle('config:get', () => config);
  ipcMain.handle('config:set', (e, next) => {
    const prev = config;
    // Only accepts a plain object (a null or a string coming from a UI bug must not wipe the settings).
    if (!next || typeof next !== 'object' || Array.isArray(next)) return false;
    // The HUD position is saved here (when the drag ends) and the UI does not receive this change: without this, the next setting changed
    // in the UI restored the old position and the HUD jumped back on the next launch.
    if (prev?.hud?.pos && next.hud && typeof next.hud === 'object') {
      next.hud = { ...next.hud, pos: prev.hud.pos, posH: prev.hud.posH, posV: prev.hud.posV };
    }
    config = next;
    configStore.write(config);
    if (prev?.ui?.lang !== config?.ui?.lang) applyLang();
    if (prev?.log?.file !== config?.log?.file || prev?.log?.character !== config?.log?.character) startWatcher();
    if (JSON.stringify(prev?.hotkeys) !== JSON.stringify(config?.hotkeys) || prev?.itemInfo?.omnikey !== config?.itemInfo?.omnikey || prev?.price?.enabled !== config?.price?.enabled) registerHotkeys();
    startClipboardWatch();
    if (prev?.hud?.scale !== config?.hud?.scale) {
      for (const w of [hudWin, itemWin, macroWin, regexWin, priceWin, priceTipWin]) applyZoom(w);
      if (hudWin) {
        const b = hudWin.getBounds();
        const size = hudSize();
        hudWin.setBounds({ x: b.x, y: b.y + b.height - size.height, ...size });
        saveHudPosition();
      }
    }
    syncObsServer(prev);
    if (prev?.ui?.appScale !== config?.ui?.appScale && mainWin && !mainWin.isDestroyed()) mainWin.webContents.setZoomFactor(appZoom());
    applyHudLock();
    lastEnvKey = '';
    pollEnv();
    broadcastConfig(e.sender);
    return true;
  });

  ipcMain.handle('state:get', () => stateStore.read());
  ipcMain.handle('state:set', (_e, data) => {
    stateStore.write(data);
    return true;
  });

  ipcMain.handle('log:status', () => ({ file: watcher.file }));
  ipcMain.handle('log:restart', () => {
    startWatcher();
    return { file: watcher.file };
  });
  ipcMain.handle('log:candidates', () => findClientLogs());
  ipcMain.handle('log:pick', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: tr('Selecione o Client.txt do Path of Exile 2', 'Select the Path of Exile 2 Client.txt'),
      filters: [{ name: tr('Log do PoE', 'PoE log'), extensions: ['txt'] }],
      properties: ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle('clipboard:write', async (_e, text) => {
    await writeClipboardText(String(text ?? ''));
    return true;
  });

  ipcMain.handle('csv:save', (_e, { fileName, content }) => {
    const dir = exportsDir();
    fs.mkdirSync(dir, { recursive: true });
    let safe = String(fileName || 'campanhas-poe2.csv').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '');
    if (!safe || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe)) safe = 'campanhas-poe2.csv';
    const file = path.join(dir, safe);
    if (path.dirname(file) !== dir) throw new Error('nome de arquivo invalido');
    fs.writeFileSync(file, '\ufeff' + String(content ?? ''), 'utf8'); // BOM so Excel opens it as UTF-8
    return file;
  });
  ipcMain.handle('shell:openExports', () => {
    fs.mkdirSync(exportsDir(), { recursive: true });
    return shell.openPath(exportsDir());
  });
  ipcMain.handle('shell:openExternal', (_e, url) => {
    if (typeof url === 'string' && /^https:\/\//.test(url)) shell.openExternal(url);
    return true;
  });

  ipcMain.on('item:size', (_e, height) => {
    // The window measures in CSS px; with zoom the real size is larger.
    itemState.height = Math.max(60, Math.min(1600, Math.round((Number(height) || 300) * itemZoom())));
    if (itemState.visible) placeItemWindow();
  });
  ipcMain.on('item:hide', () => hideItem());
  // "Craft of Exile" button: opens the site with the item already imported (eimport parameter, text copied from the game).
  // Only runs on a player click; the item text goes to the browser and from there to craftofexile.com.
  ipcMain.on('item:craft', (_e, text) => openCraftOfExile(String(text ?? '')));
  ipcMain.on('price:size', (_e, height) => {
    priceState.height = Math.max(120, Math.min(1600, Math.round((Number(height) || 400) * priceZoom())));
    if (priceState.visible) placePriceWindow();
  });
  ipcMain.on('price:close', () => hidePrice());
  ipcMain.on('price:drag-start', () => {
    if (!priceWin || priceWin.isDestroyed() || !priceState.visible) return;
    endPriceDrag();
    hidePriceTip();
    const cur = screen.getCursorScreenPoint();
    const b0 = priceWin.getBounds();
    const off = { x: cur.x - b0.x, y: cur.y - b0.y };
    let lx = null;
    let ly = null;
    const t0 = Date.now();
    priceDragTimer = setInterval(() => {
      if (!priceWin || priceWin.isDestroyed() || !priceState.visible) return endPriceDrag();
      if (Date.now() - t0 > 250 && !isKeyDown(0x01)) return endPriceDrag();
      const p = screen.getCursorScreenPoint();
      const x = p.x - off.x;
      const y = p.y - off.y;
      if (x === lx && y === ly) return;
      lx = x;
      ly = y;
      // Only counts as "dragged" once the cursor really moves (a plain click does not move it).
      if (!priceState.moved && Math.hypot(p.x - cur.x, p.y - cur.y) < 4) return;
      priceState.moved = { x, y };
      priceState.engaged = true;
      const w = priceWin.getBounds();
      priceWin.setBounds({ x: Math.round(x), y: Math.round(y), width: w.width, height: w.height });
    }, DRAG_MS);
  });
  ipcMain.on('price:drag-end', () => endPriceDrag());
  ipcMain.on('price:pin', (_e, on) => {
    priceState.pinned = !!on;
  });
  // Preview of the hovered listing: item = plain object; null = mouse left the row.
  ipcMain.on('price:tip', (_e, item, rowTop) => {
    if (!priceTipWin || priceTipWin.isDestroyed() || !priceState.visible) return;
    if (!item || typeof item !== 'object') {
      if (priceTip.hideTimer) clearTimeout(priceTip.hideTimer);
      priceTip.hideTimer = setTimeout(hidePriceTip, 80);
      return;
    }
    if (priceTip.hideTimer) clearTimeout(priceTip.hideTimer);
    priceTip.hideTimer = null;
    priceTip.rowTop = Math.max(0, Number(rowTop) || 0) * priceZoom();
    send(priceTipWin, 'price:tip', item);
    placePriceTip();
    if (!priceTip.shown) {
      priceTip.shown = true;
      priceTipWin.showInactive();
    }
  });
  ipcMain.on('price:tip-size', (_e, height) => {
    priceTip.height = Math.max(60, Math.min(1400, Math.round(Number(height) || 200)));
    if (priceTip.shown) placePriceTip();
  });
  ipcMain.on('price:focus', () => {
    // Only when the player clicks a number field: the window becomes focusable to receive the keyboard.
    if (!priceWin || priceWin.isDestroyed() || !priceState.visible) return;
    priceState.engaged = true;
    if (!priceWin.isFocused()) priceState.prevFg = foregroundHandle();
    priceWin.setFocusable(true);
    priceWin.focus();
  });
  ipcMain.on('price:blur', () => {
    if (!priceWin || priceWin.isDestroyed()) return;
    priceWin.blur();
    priceWin.setFocusable(false);
    // Gives focus back to the game, otherwise hotkeys only return after a click on it.
    if (priceState.prevFg) restoreForeground(priceState.prevFg);
    priceState.prevFg = null;
    priceState.guardUntil = Date.now() + 1500;
  });
  const priceCall = (fn) => async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      dlog('preço: erro', { msg: err.message, status: err.status, network: err.network, detail: err.detail });
      return { ok: false, error: String(err.message || err), retry: err.retry || 0 };
    }
  };
  // Whisper to the seller: one chat message per player click, only with PoE2 focused (same rule as /hideout).
  // Only the text the trade site provides is accepted ('@account ...'); never '/' commands.
  let lastWhisperAt = 0;
  ipcMain.on('price:whisper', (_e, text) => {
    const msg = String(text || '').split(/\r?\n/)[0].trim();
    if (!/^@\S+ \S/.test(msg) || msg.length > 256 || Date.now() - lastWhisperAt < 3000) return;
    lastWhisperAt = Date.now();
    void sendChatCommand(msg);
  });
  ipcMain.handle('price:leagues', priceCall((force) => trade.leagues(force === true)));
  ipcMain.handle('price:data', priceCall(() => trade.data()));
  ipcMain.handle('price:stats-pt', priceCall(() => trade.statsPt()));
  ipcMain.handle('price:search', priceCall((league, query) => trade.search(String(league), query)));
  ipcMain.handle('price:fetch', priceCall((ids, queryId) => trade.fetchListings(ids, String(queryId))));
  ipcMain.handle('price:exchange', priceCall((league, query) => trade.exchange(String(league), query)));
  ipcMain.handle('price:ninja', priceCall((league, type, force) => trade.ninja(String(league), String(type), force === true)));
  ipcMain.handle('channel:get', () => channel?.status ?? null);
  ipcMain.handle('channel:refresh', () => channel?.check());
  ipcMain.handle('update:get', () => updater?.status ?? null);
  ipcMain.handle('update:check', () => updater?.check());
  ipcMain.handle('update:install', () => updater?.install());
  ipcMain.on('macros:run', (_e, index) => void runMacro(Number(index)));
  ipcMain.on('macros:close', () => closeMacroMenu());
  ipcMain.on('regex:pick', (_e, id, variant) => pickRegex(id, variant));
  ipcMain.on('regex:close', () => closeRegexMenu());
  ipcMain.on('regex:size', (_e, height) => {
    regexState.height = Math.max(80, Math.min(900, Math.ceil(Number(height) || 400)));
    if (regexWin && regexState.visible) placeRegexWindow();
  });
  ipcMain.on('macros:size', (_e, height) => {
    macroState.height = Math.max(60, Math.min(1200, Math.round((Number(height) || 300) * overlayZoom())));
    if (macroState.visible) placeMacroWindow();
  });
  ipcMain.on('item:interactive', (_e, on) => {
    if (itemWin) itemWin.setIgnoreMouseEvents(!on, { forward: true });
  });

  // Relay between the main window (owner of the state) and the HUD.
  registerWidgetIpc();
  ipcMain.on('hud:state', (_e, snapshot) => {
    send(hudWin, 'hud:state', snapshot);
  });
  ipcMain.on('obs:app-event', (_e, payload) => {
    if (!obs?.running || !payload || typeof payload !== 'object') return;
    const name = recName(_e.sender);
    if (!name || (name !== 'main' && !obsRec[name])) return;
    if (name !== 'main' && payload.event?.type === 2) obsRecGot[name] = true;
    obs.publishApp(name, String(payload.base || ''), payload.event);
  });
  ipcMain.handle('obs:status', () => ({ running: !!obs?.running, port: obs?.port || 0, error: obs?.error || '' }));
  ipcMain.on('hud:ready', () => {
    send(mainWin, 'hud:request-state', null);
  });
  ipcMain.on('hud:command', (_e, cmd) => {
    dlog('hud-clique', { tipo: String(cmd?.type || '') });
    if (cmd?.type === 'openRoute' && mainWin) showMainOverGame();
    send(mainWin, 'hud:command', cmd);
  });
  ipcMain.on('hud:rects', (_e, rects) => {
    hudRects = (Array.isArray(rects) ? rects : [])
      .slice(0, 20)
      .map((r) => ({ x: Number(r?.x) || 0, y: Number(r?.y) || 0, w: Number(r?.w) || 0, h: Number(r?.h) || 0 }));
  });
  ipcMain.on('hud:reset-position', () => {
    if (!hudWin) return;
    const p = defaultHudPosition();
    hudWin.setBounds({ ...p, ...hudSize() });
    saveHudPosition();
  });
  // Drag by the handle: the HUD follows the cursor until the button is released.
  function endHudDrag() {
    if (!dragTimer) return;
    clearInterval(dragTimer);
    dragTimer = null;
    saveHudPosition();
  }
  ipcMain.on('hud:drag-start', () => {
    if (!hudWin) return;
    endHudDrag(); // a stuck drag (button released outside the window) never locks the HUD
    const cur = screen.getCursorScreenPoint();
    const [wx, wy] = hudWin.getPosition();
    const off = { x: cur.x - wx, y: cur.y - wy };
    hudWin.setIgnoreMouseEvents(false);
    hudHit = true;
    let lx = null;
    let ly = null;
    const t0 = Date.now();
    dragTimer = setInterval(() => {
      if (!hudWin) return endHudDrag();
      // Left button released (the pointerup event may get lost): end the drag.
      // No Linux não há isKeyDown do botão; o renderer manda hud:drag-end. A rede de segurança evita arrasto preso.
      const elapsed = Date.now() - t0;
      if (LINUX && elapsed > 15000) return endHudDrag();
      if (!LINUX && elapsed > 250 && !isKeyDown(0x01)) return endHudDrag();
      const p = screen.getCursorScreenPoint();
      const x = p.x - off.x;
      const y = p.y - off.y;
      if (x === lx && y === ly) return; // idle: nothing to move
      lx = x;
      ly = y;
      // setBounds with a fixed size: setPosition on scaled monitors (125%, 150%) makes the window grow.
      hudWin.setBounds({ x, y, ...hudSize() });
      obsPushOverlay('hud');
    }, DRAG_MS);
  });
  ipcMain.on('hud:drag-end', () => endHudDrag());
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

app.on('second-instance', () => showMain());
app.on('before-quit', () => {
  quitting = true;
});

/**
 * Splash screen (electron/splash.cjs), in a transparent window (only the banner and the glow, no background): as soon as the app
 * starts it shows the still banner; when the UI finishes loading, the compass rose spins, the name appears and everything fades
 * before the app opens. The app may start hidden in the tray, in which case this screen is the only sign it opened. Safety timeout: 15 s.
 */
let splashWin = null;
let splashAt = 0;
let splashShown = false;
let splashFinishWanted = false;
const SPLASH_HOLD_MS = 600; // the still banner stays on screen at least this long before the name animation starts
const SPLASH_PLAY_MS = 2200; // duration of the name animation
function showSplash() {
  if (process.env.GDE_SNAPSHOT_DIR) return;
  try {
    splashWin = new BrowserWindow({
      width: 520, height: 330, frame: false, transparent: true, resizable: false, movable: false, skipTaskbar: true, alwaysOnTop: true,
      show: false, focusable: false, backgroundColor: '#00000000', center: true, hasShadow: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
    });
    splashWin.once('ready-to-show', () => {
      if (!splashWin || splashWin.isDestroyed()) return;
      splashWin.showInactive();
      splashShown = true;
      splashAt = Date.now();
      if (splashFinishWanted) finishSplash();
    });
    void splashWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(splashHtml()));
    setTimeout(closeSplash, 15000);
  } catch {
    splashWin = null;
  }
}
/** The UI has loaded: play the name animation, fade and close. */
function finishSplash() {
  if (!splashWin || splashWin.isDestroyed()) return;
  if (!splashShown) {
    splashFinishWanted = true; // the UI loaded before the splash appeared: wait for it to appear
    return;
  }
  splashFinishWanted = false;
  const wait = Math.max(0, SPLASH_HOLD_MS - (Date.now() - splashAt));
  setTimeout(() => {
    if (!splashWin || splashWin.isDestroyed()) return;
    void splashWin.webContents.executeJavaScript("document.body.classList.add('go')").catch(() => undefined);
    setTimeout(() => {
      if (!splashWin || splashWin.isDestroyed()) return;
      void splashWin.webContents.executeJavaScript("document.body.classList.add('out')").catch(() => undefined);
      setTimeout(closeSplash, 340);
    }, SPLASH_PLAY_MS);
  }, wait);
}
function closeSplash() {
  if (splashWin && !splashWin.isDestroyed()) splashWin.destroy();
  splashWin = null;
}

app.whenReady().then(() => {
  showSplash();
  const dataDir = app.getPath('userData');
  configStore = new JsonStore(dataDir, 'config');
  stateStore = new JsonStore(dataDir, 'state');
  widgetStore = new JsonStore(dataDir, 'widgets');
  widgetPos = widgetStore.read() || {};
  config = configStore.read() || {};
  applyLang();
  dlog('inicio', { version: app.getVersion(), focus: foregroundInfo().available });

  watcher = new LogWatcher((ev) => {
    if (ev.type === 'area') {
      game.hasArea = true;
      game.atLogin = false;
      game.campaign = isCampaignArea(ev.areaId);
    } else if (ev.type === 'login') {
      game.atLogin = true;
    } else if (ev.type === 'status' && !ev.ok) {
      game.hasArea = false;
    }
    send(mainWin, 'log:event', ev);
    lastEnvKey = '';
  });

  registerIpc();
  registerOverlayProtocol();
  createMainWindow();
  createTray();
  createHudWindow();
  trade = new TradeClient(dlog);
  // Warms the cache (site data and league) so the first check is fast.
  if (config?.price?.enabled !== false) setTimeout(() => void trade.warmUp(config?.price?.league || '', config?.ui?.gameNames === 'pt'), 4000);
  registerHotkeys();

  // Updater: checks the latest GitHub Release on launch and every 6 hours.
  updater = new Updater((st) => send(mainWin, 'update:status', st), dlog);
  const autoCheck = () => {
    if (config?.updates?.autoCheck !== false) void updater.check();
  };
  setTimeout(autoCheck, 8000);
  updateTimer = setInterval(autoCheck, 6 * 60 * 60 * 1000);
  // Live badge in the footer (always visible): only reads a public JSON from GitHub.
  channel = new ChannelWatcher((st) => send(mainWin, 'channel:status', st), dlog, () => true);
  channel.start();
  // OBS Browser Source: local server on 127.0.0.1 only, off by default.
  obs = new ObsServer(() => config, dlog);
  obs.rendererDir = RENDERER_DIR;
  // New OBS client while the app is open: ask for a full frame of the page (later events are only changes).
  obs.onConnect = () => {
    if (obsAppView) send(mainWin, 'obs:app-snapshot', null);
    for (const n of REC_WINS) if (obsRec[n]) send(recWin(n), 'obs:app-snapshot', null);
  };
  syncObsServer(null);
  startClipboardWatch();

  // Log reading starts when the UI calls `log:restart` (ready to receive events).
  envTimer = setInterval(pollEnv, 1000);
  // Game focus is checked every 250 ms so hotkeys apply as soon as the game gains focus.
  focusTimer = setInterval(() => syncHotkeys(), 250);


  // Development only: captures both windows as PNG and quits (GDE_SNAPSHOT_DIR=folder).
  if (process.env.GDE_SNAPSHOT_DIR) {
    setTimeout(async () => {
      const dir = process.env.GDE_SNAPSHOT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ hudVisible: hudWin?.isVisible(), game, hudBounds: hudWin?.getBounds() }));
      if (process.env.GDE_SNAPSHOT_ITEM) {
        showItem(fs.readFileSync(process.env.GDE_SNAPSHOT_ITEM, 'utf8'));
        await new Promise((r) => setTimeout(r, 2500));
      }
      if (process.env.GDE_SNAPSHOT_PRICE) {
        showPrice(fs.readFileSync(process.env.GDE_SNAPSHOT_PRICE, 'utf8'), true);
        await new Promise((r) => setTimeout(r, Number(process.env.GDE_SNAPSHOT_PRICE_WAIT || 9000)));
      }
      if (process.env.GDE_SNAPSHOT_TIP && priceWin) {
        // Visual test of the listing preview: simulates the mouse over a list row.
        const tip = fs.readFileSync(process.env.GDE_SNAPSHOT_TIP, 'utf8');
        await priceWin.webContents.executeJavaScript(`window.exilado.price.tip(${tip}, 260)`);
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (process.env.GDE_SNAPSHOT_MACROS) {
        if (!macroWin) createMacroWindow();
        await whenOverlayReady(macroWin, '.menu');
        macroState.visible = true;
        send(macroWin, 'macros:show', macroItems());
        placeMacroWindow();
        macroWin.showInactive();
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (process.env.GDE_SNAPSHOT_REGEX) {
        // Visual test of the quick regex menu (GDE_SNAPSHOT_REGEX=list|sub).
        if (!regexWin) createRegexWindow();
        await whenOverlayReady(regexWin, '.menu');
        regexState.visible = true;
        regexWin.setSize(regexWidth(), 420);
        applyZoom(regexWin);
        send(regexWin, 'regex:show', { items: regexItems(), last: null });
        if (process.env.GDE_SNAPSHOT_REGEX === 'sub') {
          await new Promise((r) => setTimeout(r, 600));
          send(regexWin, 'regex:key', '2');
        }
        regexWin.setPosition(200, 200);
        regexWin.showInactive();
        await new Promise((r) => setTimeout(r, 1500));
      }
      for (const [name, win] of [['main', mainWin], ['hud', hudWin], ['item', itemWin], ['macros', macroWin], ['regex', regexWin], ['price', priceWin], ['price-tip', priceTipWin]]) {
        if (!win) continue;
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(dir, name + '.png'), img.toPNG());
        } catch (err) {
          fs.writeFileSync(path.join(dir, name + '.err.txt'), String(err));
        }
      }
      for (const route of (process.env.GDE_SNAPSHOT_ROUTES || '').split(',').filter(Boolean)) {
        await mainWin.webContents.executeJavaScript(`location.hash = '#/${route}'`);
        await new Promise((r) => setTimeout(r, 1500));
        const img = await mainWin.webContents.capturePage();
        fs.writeFileSync(path.join(dir, 'main-' + route.replace(/[^a-z0-9]+/gi, '-') + '.png'), img.toPNG());
      }
      app.quit();
    }, Number(process.env.GDE_SNAPSHOT_DELAY || 5000));
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (envTimer) clearInterval(envTimer);
  if (focusTimer) clearInterval(focusTimer);
  if (autoDetectTimer) clearInterval(autoDetectTimer);
  if (clipTimer) clearInterval(clipTimer);
  if (updateTimer) clearInterval(updateTimer);
  channel?.stop();
  obs?.stop();
  stopObsMirror();
  if (escTimer) clearInterval(escTimer);
  watcher?.stop();
});

app.on('window-all-closed', () => app.quit());
