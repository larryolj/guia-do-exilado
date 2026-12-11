'use strict';
// Reads only class/title of the foreground window (exe name as a last resort); no memory reads or injection.
// Keys are sent only from ONE player action and only with PoE2 focused.

let api = null;
const { execFile } = require('node:child_process');
const x11keys = require('./x11-keys.cjs');
const IS_LINUX = process.platform === 'linux';

function load() {
  if (api !== null) return api;
  api = false;
  if (process.platform !== 'win32') return api;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    api = {
      koffi,
      GetForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(void* hWnd, _Out_ uint16_t* buf, int max)'),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void* hWnd, _Out_ uint16_t* buf, int max)'),
      SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(void* hWnd)'),
      GetClipboardSequenceNumber: user32.func('uint32_t __stdcall GetClipboardSequenceNumber()'),
      GetAsyncKeyState: user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)'),
      keybd_event: user32.func('void __stdcall keybd_event(uint8_t vk, uint8_t scan, uint32_t flags, uintptr_t extra)'),
      MapVirtualKeyW: user32.func('uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t mapType)'),
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32_t* pid)'),
      FindWindowW: user32.func('void* __stdcall FindWindowW(str16 cls, str16 title)'),
      SystemParametersInfoW: user32.func('bool __stdcall SystemParametersInfoW(uint32_t action, uint32_t param, _Out_ uint32_t* pv, uint32_t winIni)'),
      // Read only: draws the app's windows in OBS in the same order.
      GetTopWindow: user32.func('void* __stdcall GetTopWindow(void* hWnd)'),
      GetWindow: user32.func('void* __stdcall GetWindow(void* hWnd, uint32_t cmd)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void* hWnd)'),
    };
    // Read only: places overlays next to the game's own panels.
    try {
      koffi.struct('GdeRect', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
      koffi.struct('GdePoint', { x: 'int32_t', y: 'int32_t' });
      api.GetClientRect = user32.func('bool __stdcall GetClientRect(void* hWnd, _Out_ GdeRect* rect)');
      api.ClientToScreen = user32.func('bool __stdcall ClientToScreen(void* hWnd, _Inout_ GdePoint* point)');
      api.IsIconic = user32.func('bool __stdcall IsIconic(void* hWnd)');
      api.GetWindowRect = user32.func('bool __stdcall GetWindowRect(void* hWnd, _Out_ GdeRect* rect)');
      api.GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(void* hWnd, int nIndex)');
    } catch (err) {
      console.warn('[win32] tamanho da janela do jogo indisponível:', err.message);
    }
    // Hidden app windows (other desktops, suspended apps) still report as visible.
    try {
      api.DwmGetWindowAttribute = koffi.load('dwmapi.dll').func('int32_t __stdcall DwmGetWindowAttribute(void* hWnd, uint32_t attr, _Out_ uint32_t* value, uint32_t size)');
    } catch (err) {
      console.warn('[win32] estado das janelas indisponível:', err.message);
    }
    try {
      const kernel32 = koffi.load('kernel32.dll');
      api.OpenProcess = kernel32.func('void* __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
      api.CloseHandle = kernel32.func('bool __stdcall CloseHandle(void* h)');
      api.GetCurrentProcess = kernel32.func('void* __stdcall GetCurrentProcess()');
      api.QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(void* h, uint32_t flags, _Out_ uint16_t* buf, _Inout_ uint32_t* size)');
    } catch (err) {
      console.warn('[win32] consulta do executável indisponível:', err.message);
    }
    // Only to warn "the game runs as administrator": reads the token elevation bit (TOKEN_QUERY), nothing else.
    try {
      const advapi32 = koffi.load('advapi32.dll');
      api.OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(void* process, uint32_t access, _Out_ uintptr_t* token)');
      api.GetTokenInformation = advapi32.func('bool __stdcall GetTokenInformation(uintptr_t token, int cls, _Out_ uint32_t* info, uint32_t len, _Out_ uint32_t* ret)');
      api.CloseHandleN = koffi.load('kernel32.dll').func('bool __stdcall CloseHandle(uintptr_t h)');
    } catch (err) {
      console.warn('[win32] consulta de elevação indisponível:', err.message);
    }
  } catch (err) {
    console.warn('[win32] koffi indisponível, detecção de foco desativada:', err.message);
  }
  return api;
}

/** Presses/releases a key sending the virtual code AND the scancode (like a real keyboard). */
function kb(a, vk, flags) {
  let scan = 0;
  try {
    scan = a.MapVirtualKeyW(vk, 0) & 0xff;
  } catch {
    scan = 0;
  }
  a.keybd_event(vk, scan, flags, 0);
}

const KEYUP = 0x0002;

/** One key event: Win32 keybd_event or, on Linux, XTest through libX11/libXtst. False when the platform cannot send. */
function keyEvent(vk, down) {
  const a = load();
  if (a) {
    kb(a, vk, down ? 0 : KEYUP);
    return true;
  }
  if (IS_LINUX) return x11keys.press(vk, down);
  return false;
}

/**
 * The app can type into the game: Win32 or X11 backend. On Linux focus detection must also work (xprop/EWMH):
 * without it the game would only be "probably" in front, and the keys that send something stay unregistered.
 */
function canSendKeys() {
  if (!IS_LINUX) return !!load();
  if (X11_OFF) return false;
  return x11keys.available();
}

// What why the X11 keys backend is unavailable (for Linux logging).
function keysUnavailableWhy() {
  if (!IS_LINUX) return 'não é Linux';
  if (X11_OFF) return 'desligado (GDE_X11_KEYS=0)';
  if (!x11keys.available()) return 'dependência X11 ausente (libX11/libXtst)';
  return '';
}

function available() {
  return !!load();
}

function readWide(fn, hwnd) {
  const buf = new Uint16Array(256);
  const len = fn(hwnd, buf, buf.length);
  return len > 0 ? String.fromCharCode(...buf.subarray(0, len)) : '';
}

let extraTitle = '';
function setExtraTitle(text) {
  extraTitle = String(text || '').trim().toLowerCase();
}

// Browser and chat windows whose title may name the game.
const BROWSER_TITLE = /(google chrome|microsoft.{0,2}edge|mozilla firefox|brave|opera|vivaldi|chromium|\barc\b|youtube|twitch|discord|reddit|\bpáginas?\b|\bpages?\b)/i;

function matchGame(className, title) {
  const t = String(title || '');
  const isPoeClass = className === 'POEWindowClass';
  if (isPoeClass && /path of exile 2/i.test(t)) return 'classe+título';
  if (extraTitle && t.toLowerCase().includes(extraTitle) && !BROWSER_TITLE.test(t)) return 'título do jogador';
  // A browser tab with the game name in its title is not the game (the real title is short, no browser brand).
  if (/^path of exile 2\b/i.test(t.trim()) && t.length <= 60 && !BROWSER_TITLE.test(t)) return 'só título';
  // PoE class with an unexpected title (e.g. translated or empty). PoE1 is called just "Path of Exile".
  if (isPoeClass && !/^path of exile\s*$/i.test(t.trim())) return 'só classe';
  return '';
}

// Standalone, Steam, Epic.
const POE_EXE = /^pathofexile(_x64)?(steam|egs)?(_kg)?\.exe$/i;
const exeCache = new Map();

// Last resort: opens the process once with PROCESS_QUERY_LIMITED_INFORMATION (no memory access) and closes it.
function exePathOf(a, hwnd) {
  if (!a.OpenProcess || !a.QueryFullProcessImageNameW) return '';
  const pidBuf = [0];
  a.GetWindowThreadProcessId(hwnd, pidBuf);
  const pid = pidBuf[0];
  if (!pid) return '';
  const key = String(pid);
  if (exeCache.has(key)) return exeCache.get(key);
  let out = '';
  const h = a.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (h) {
    try {
      const buf = new Uint16Array(520);
      const size = [buf.length];
      if (a.QueryFullProcessImageNameW(h, 0, buf, size)) out = String.fromCharCode(...buf.subarray(0, size[0]));
    } catch {
      out = '';
    } finally {
      a.CloseHandle(h);
    }
  }
  if (exeCache.size > 200) exeCache.clear();
  exeCache.set(key, out);
  return out;
}

const elevCache = new Map();
let selfElev = null;

function tokenElevated(a, proc) {
  const tok = [0];
  if (!a.OpenProcessToken(proc, 0x0008, tok) || !tok[0]) return null; // TOKEN_QUERY
  try {
    const info = [0];
    const ret = [0];
    return a.GetTokenInformation(tok[0], 20, info, 4, ret) ? info[0] !== 0 : null; // TokenElevation
  } finally {
    a.CloseHandleN(tok[0]);
  }
}

// Windows does not deliver global keys to the Guide when the game runs elevated; reads only the token bit.
function gameElevatedOver(a, hwnd) {
  if (!a.OpenProcess || !a.OpenProcessToken || !a.GetTokenInformation || !a.CloseHandleN || !a.GetCurrentProcess) return false;
  const pidBuf = [0];
  a.GetWindowThreadProcessId(hwnd, pidBuf);
  const pid = pidBuf[0];
  if (!pid) return false;
  if (elevCache.has(pid)) return elevCache.get(pid);
  let out = false;
  let decided = false;
  try {
    if (selfElev === null) selfElev = tokenElevated(a, a.GetCurrentProcess()) === true;
    if (!selfElev) {
      const h = a.OpenProcess(0x1000, false, pid);
      if (h) {
        try {
          const e = tokenElevated(a, h);
          out = e === null ? true : e; // denied when reading the token = more privileged than the Guide
          decided = true;
        } finally {
          a.CloseHandle(h);
        }
      }
    }
  } catch {
    out = false;
  }
  if (selfElev || decided) {
    // A transient error when opening the process does not stay cached.
    if (elevCache.size > 50) elevCache.clear();
    elevCache.set(pid, out);
  }
  return out;
}

// Only called when the game is in front and none of the Guide's hotkeys has arrived for a while.
function foregroundGameElevated() {
  const a = load();
  if (!a) return false;
  try {
    const hwnd = a.GetForegroundWindow();
    return !!hwnd && gameElevatedOver(a, hwnd);
  } catch {
    return false;
  }
}

// PoE1 is excluded by the "Path of Exile" title or by the folder.
// Other programs' processes are only looked at when no window has the game class (game with an unknown class).
function matchByExe(a, hwnd, className, title) {
  if (className !== 'POEWindowClass' && (BROWSER_TITLE.test(String(title)) || gameWindowExists() !== false)) return '';
  const full = exePathOf(a, hwnd);
  if (!full) return '';
  const name = full.split(/[\\/]/).pop();
  if (!POE_EXE.test(name)) return '';
  if (/path of exile 2/i.test(full) || /path of exile 2/i.test(title)) return 'executável';
  return /^path of exile\s*$/i.test(String(title).trim()) ? '' : 'executável';
}

// Finds the window by class only (the process is not opened); null = could not check.
function gameWindowExists() {
  if (IS_LINUX) {
    if (x11.gameWin) return true;
    if (X11_OFF) return null;
    if (!x11.scanned && !x11.scanBusy) scanX11GameWindow();
    return x11.scanned ? false : null;
  }
  const a = load();
  if (!a || !a.FindWindowW) return null;
  try {
    return !!a.FindWindowW('POEWindowClass', null);
  } catch {
    return null;
  }
}

// Install folder of the open game, from its executable path (the process is only queried, never read): finds installs
// outside the usual folders. PoE1 (title "Path of Exile", no "2" in the path) is left out.
function runningGameFolder() {
  const a = load();
  if (!a || !a.FindWindowW) return '';
  try {
    const hwnd = a.FindWindowW('POEWindowClass', null);
    if (!hwnd) return '';
    const full = exePathOf(a, hwnd);
    const name = full.split(/[\\/]/).pop() || '';
    if (!POE_EXE.test(name)) return '';
    const title = readWide(a.GetWindowTextW, hwnd);
    if (/^path of exile\s*$/i.test(title.trim()) && !/path ?of ?exile ?2/i.test(full)) return '';
    return full.slice(0, full.length - name.length).replace(/[\\/]+$/, '');
  } catch {
    return '';
  }
}

// Windows only allows this right after a player click in the Guide.
function focusGameWindow() {
  if (IS_LINUX) return linuxFocusGame();
  const a = load();
  if (!a || !a.FindWindowW) return false;
  try {
    const hwnd = a.FindWindowW('POEWindowClass', null);
    return !!hwnd && !!a.SetForegroundWindow(hwnd);
  } catch {
    return false;
  }
}

// Client area in physical screen pixels, or null.
function gameClientRect() {
  const a = load();
  if (!a || !a.GetClientRect || !a.ClientToScreen) return null;
  try {
    const fg = a.GetForegroundWindow();
    const fgClass = fg ? readWide(a.GetClassNameW, fg) : '';
    const fgTitle = fg ? readWide(a.GetWindowTextW, fg) : '';
    const fgIsGame = !!fg && !!(matchGame(fgClass, fgTitle) || matchByExe(a, fg, fgClass, fgTitle));
    const hwnd = fgIsGame ? fg : a.FindWindowW('POEWindowClass', null);
    if (!hwnd || a.IsIconic(hwnd)) return null;
    const rect = {};
    if (!a.GetClientRect(hwnd, rect)) return null;
    const origin = { x: 0, y: 0 };
    if (!a.ClientToScreen(hwnd, origin)) return null;
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    return width > 0 && height > 0 ? { x: origin.x, y: origin.y, width, height } : null;
  } catch {
    return null;
  }
}

function foregroundInfo() {
  const a = load();
  // Fails closed on Windows: without focus detection nothing counts as the game (no keys sent, no clipboard read outside PoE2).
  // On Linux the active window comes from X11 (see linuxForeground below); without xprop/EWMH it falls back to the
  // 0.6 beta behavior: the game counts as focused, and the keys that would be sent to the game are never registered.
  if (!a) return IS_LINUX ? linuxForeground() : { available: false, poeFocused: false, title: '', className: '' };
  try {
    const hwnd = a.GetForegroundWindow();
    if (!hwnd) return { available: true, poeFocused: false, title: '', className: '' };
    const className = readWide(a.GetClassNameW, hwnd);
    const title = readWide(a.GetWindowTextW, hwnd);
    const via = matchGame(className, title) || matchByExe(a, hwnd, className, title);
    return { available: true, poeFocused: !!via, via: via || '', title, className };
  } catch {
    return { available: true, poeFocused: false, title: '', className: '' };
  }
}

// OMNIKEY: ONE Ctrl+Alt+C per key press, only with PoE2 in front.
let copyBusy = false;
function sendAdvancedCopy() {
  if (!canSendKeys()) return false;
  // A held key repeats the hotkey: ignored while the previous copy is still finishing (overlapping sequences leave Alt stuck).
  if (copyBusy) return false;
  copyBusy = true;
  // Scheduled first: a key call that throws must not leave the omnikey locked until restart.
  setTimeout(() => {
    copyBusy = false;
  }, 260);
  const VK_CONTROL = 0x11;
  const VK_MENU = 0x12;
  const VK_C = 0x43;
  keyEvent(VK_CONTROL, true);
  setTimeout(() => keyEvent(VK_MENU, true), 8);
  setTimeout(() => keyEvent(VK_C, true), 16);
  setTimeout(() => keyEvent(VK_C, false), 28);
  setTimeout(() => keyEvent(VK_MENU, false), 48);
  setTimeout(() => keyEvent(VK_CONTROL, false), 58);
  // Safety: if the player is not holding Ctrl/Alt, release again (does nothing if they were already up).
  setTimeout(() => {
    if (!isKeyDown(VK_MENU)) keyEvent(VK_MENU, false);
    if (!isKeyDown(VK_CONTROL)) keyEvent(VK_CONTROL, false);
  }, 110);
  return true;
}

const MOD_VK = { ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10 };
const VK_SHIFT = 0x10;
const VK_CTRL = 0x11;

function vkOf(token) {
  const t = String(token).trim();
  const low = t.toLowerCase();
  if (MOD_VK[low]) return MOD_VK[low];
  if (/^[a-z]$/i.test(t)) return t.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(t)) return t.charCodeAt(0);
  const f = /^f(\d{1,2})$/i.exec(t);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return 0x70 + Number(f[1]) - 1;
  const num = /^num([0-9])$/.exec(low);
  if (num) return 0x60 + Number(num[1]);
  const map = { space: 0x20, tab: 0x09, enter: 0x0d, return: 0x0d, backspace: 0x08, delete: 0x2e, insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27, capslock: 0x14 };
  const extra = { '=': 0xbb, plus: 0xbb, '-': 0xbd, minus: 0xbd, numadd: 0x6b, numsub: 0x6d };
  return map[low] || extra[low] || 0;
}

function modifiersOf(accelerator) {
  return String(accelerator || '')
    .split('+')
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x === 'ctrl' || x === 'control' || x === 'alt' || x === 'shift')
    .map((x) => (x === 'control' ? 'ctrl' : x));
}

// The game reads Ctrl/Alt when its frame runs, not when C arrives: pressed ones stay down as long as the omnikey's.
const COPY_MODS_HOLD_MS = 50;

// Presses only the Ctrl/Alt not already held and releases only those. Held Ctrl/Alt are never released (the next press
// would reach the game as "C"). A held Shift is lifted and never pressed back: it could stay stuck down after the player
// lets go (hotkeys with Shift use copyItemAfterRelease).
function copyItemForPrice(accelerator) {
  if (!canSendKeys()) return false;
  const tokens = String(accelerator || '').split('+').map((x) => x.trim()).filter(Boolean);
  for (const t of tokens) {
    if (MOD_VK[t.toLowerCase()]) continue;
    const vk = vkOf(t);
    if (vk) keyEvent(vk, false);
  }
  if (isKeyDown(VK_SHIFT)) keyEvent(VK_SHIFT, false);
  const need = [VK_CTRL, 0x12].filter((vk) => !isKeyDown(vk));
  for (const vk of need) keyEvent(vk, true);
  keyEvent(0x43, true);
  keyEvent(0x43, false);
  if (need.length) setTimeout(() => {
    for (const vk of [...need].reverse()) keyEvent(vk, false);
  }, COPY_MODS_HOLD_MS);
  return true;
}

// Hotkeys with Shift (Ctrl+Shift+C): while the chord is held the game did not copy. The copy waits until the player lets go
// of the letter, then, like Exiled Exchange 2, lifts the hotkey's remaining keys and sends one clean Ctrl+Alt+C.
const RELEASE_POLL_MS = 10;
// A copy still finishing (sendAdvancedCopy busy for 260 ms) is waited for, not dropped.
const BUSY_RETRY_MS = 400;
let releaseWait = null;
let releaseId = 0;

// With an id, only that wait is cancelled (price and compare share the waiter).
function cancelCopyAfterRelease(id) {
  if (id !== undefined && id !== releaseId) return;
  if (releaseWait) clearInterval(releaseWait);
  releaseWait = null;
}

// canSend is asked at release time: the game may have lost focus meanwhile.
function copyItemAfterRelease(accelerator, onSent, canSend = () => true) {
  if (!canSendKeys()) return 0;
  const tokens = String(accelerator || '').split('+').map((x) => x.trim()).filter(Boolean);
  const letter = vkOf(tokens.filter((t) => !MOD_VK[t.toLowerCase()]).pop() || '');
  const mods = modifiersOf(accelerator).map((m) => MOD_VK[m]);
  cancelCopyAfterRelease();
  const id = ++releaseId;
  const started = Date.now();
  let releasedAt = 0;
  releaseWait = setInterval(() => {
    const now = Date.now();
    if (!releasedAt) {
      if (letter && isKeyDown(letter) && now - started < COPY_HOLD_MAX_MS) return;
      releasedAt = now;
    }
    if (!canSend()) return cancelCopyAfterRelease();
    for (const vk of [...mods].reverse()) if (isKeyDown(vk)) keyEvent(vk, false);
    if (sendAdvancedCopy()) {
      cancelCopyAfterRelease();
      if (onSent) onSent();
    } else if (now - releasedAt > BUSY_RETRY_MS) cancelCopyAfterRelease();
  }, RELEASE_POLL_MS);
  return id;
}

function foregroundHandle() {
  if (IS_LINUX) return x11.active || null;
  const a = load();
  if (!a) return null;
  try {
    return a.GetForegroundWindow() || null;
  } catch {
    return null;
  }
}

// Handles come back as pointer objects on Windows: compared by address. On Linux they are X11 window ids.
function sameWindow(h1, h2) {
  if (IS_LINUX) return !!h1 && !!h2 && Number(h1) === Number(h2);
  const a = load();
  if (!a || !h1 || !h2) return false;
  try {
    return BigInt(a.koffi.address(h1)) === BigInt(a.koffi.address(h2));
  } catch {
    return false;
  }
}

function restoreForeground(hwnd) {
  if (IS_LINUX) {
    if (!hwnd || !x11keys.activate(hwnd)) return false;
    x11.at = 0; // the next poll must see the new window in front
    return true;
  }
  const a = load();
  if (!a || !hwnd) return false;
  try {
    return !!a.SetForegroundWindow(hwnd);
  } catch {
    return false;
  }
}

// CHAT MACRO: Enter, Ctrl+V, Enter. One player key = one message, only with PoE2 in front.
function sendChatPaste(heldAccelerator = '') {
  if (!canSendKeys()) return false;
  const VK_RETURN = 0x0d;
  const VK_CONTROL = 0x11;
  const VK_V = 0x56;
  // The hotkey's own modifiers may still be held: release them first, or the game gets Alt+Enter / Ctrl+Alt+V.
  for (const m of modifiersOf(heldAccelerator)) keyEvent(MOD_VK[m], false);
  keyEvent(VK_RETURN, true);
  keyEvent(VK_RETURN, false);
  keyEvent(VK_CONTROL, true);
  keyEvent(VK_V, true);
  keyEvent(VK_V, false);
  keyEvent(VK_CONTROL, false);
  keyEvent(VK_RETURN, true);
  keyEvent(VK_RETURN, false);
  return true;
}

// Increments on each copy, even a repeated one.
function clipboardSequence() {
  const a = load();
  if (!a) return null;
  try {
    return a.GetClipboardSequenceNumber();
  } catch {
    return null;
  }
}

const COPY_WAIT_MS = 1500;
/** Upper limit while the hotkey stays held (a stuck key must not keep the wait open forever). */
const COPY_HOLD_MAX_MS = 10000;

// The game may only copy once held modifiers are let go, so the wait starts after the release.
function copyDeadline(pending, accelerator, now = Date.now()) {
  const keys = String(accelerator || '').split('+').map((t) => vkOf(t)).filter(Boolean);
  const held = keys.some((vk) => isKeyDown(vk));
  if (held && now - pending.since < COPY_HOLD_MAX_MS) return Math.max(pending.until, now + COPY_WAIT_MS);
  return pending.until;
}

/** Windows "repeat delay" setting (0 to 3) is 250 ms steps from 250 to 1000 ms; unknown = the longest. */
const SPI_GETKEYBOARDDELAY = 0x0016;
const REPEAT_DELAY_STEP_MS = 250;

function keyRepeatDelayMs() {
  // X11 auto-repeat delay (the X server default; there is no per-process setting to read).
  if (IS_LINUX && !load()) return 660;
  const a = load();
  const out = new Uint32Array(1);
  try {
    if (a && a.SystemParametersInfoW(SPI_GETKEYBOARDDELAY, 0, out, 0)) return (Math.min(out[0], 3) + 1) * REPEAT_DELAY_STEP_MS;
  } catch {
    /* falls through to the longest delay */
  }
  return 4 * REPEAT_DELAY_STEP_MS;
}

// Only reads the key state; the game still receives the key.
function isKeyDown(vk) {
  const a = load();
  if (a) {
    try {
      return (a.GetAsyncKeyState(vk) & 0x8000) !== 0;
    } catch {
      return false;
    }
  }
  if (IS_LINUX) return x11keys.isDown(vk);
  return false;
}

// Forwards ONE key the player pressed (ESC tap); creates no new game action.
function sendKeyTap(vk) {
  if (!canSendKeys()) return false;
  keyEvent(vk, true);
  keyEvent(vk, false);
  return true;
}

// Only after the player picks a search in the quick menu: one choice = one key pair.
function sendCtrlTap(vk) {
  if (!canSendKeys()) return false;
  keyEvent(VK_CTRL, true);
  keyEvent(vk, true);
  keyEvent(vk, false);
  keyEvent(VK_CTRL, false);
  return true;
}

// Without this hook, hotkeys came back 0-400 ms after the game got focus and the first key was lost.
// Out of context: Windows only notifies this process; nothing is injected.
let fgHook = null;
function watchForeground(onChange) {
  const a = load();
  if (!a || fgHook) return !!fgHook;
  try {
    const { koffi } = a;
    const user32 = koffi.load('user32.dll');
    const WinEventProc = koffi.proto('void __stdcall GdeWinEventProc(void* hook, uint32_t event, void* hwnd, int32_t idObject, int32_t idChild, uint32_t thread, uint32_t time)');
    const SetWinEventHook = user32.func('void* __stdcall SetWinEventHook(uint32_t min, uint32_t max, void* mod, GdeWinEventProc* cb, uint32_t pid, uint32_t tid, uint32_t flags)');
    const EVENT_SYSTEM_FOREGROUND = 0x0003;
    const WINEVENT_OUTOFCONTEXT = 0x0000;
    // Runs on the main thread's message loop: the work is deferred so the notice returns right away.
    const cb = koffi.register(() => setImmediate(onChange), koffi.pointer(WinEventProc));
    const hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, null, cb, 0, 0, WINEVENT_OUTOFCONTEXT);
    if (!hook) {
      koffi.unregister(cb);
      return false;
    }
    fgHook = { hook, cb }; // kept referenced for the whole run (a collected callback would crash the process)
    return true;
  } catch (err) {
    console.warn('[win32] aviso de troca de janela indisponível:', err.message);
    return false;
  }
}

const GW_HWNDNEXT = 2;
/** Safety limit when walking the desktop windows (a normal desktop has a few hundred). */
const MAX_WINDOWS = 20000;

// Rank from the top (0 = front), -1 when not found, null without Windows.
function windowZOrder(handles) {
  const a = load();
  if (!a || !handles.length) return null;
  try {
    const want = new Map(handles.map((b, i) => [b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0)), i]));
    const rank = handles.map(() => -1);
    let found = 0;
    for (let h = a.GetTopWindow(null), n = 0; h && n < MAX_WINDOWS && found < handles.length; h = a.GetWindow(h, GW_HWNDNEXT), n++) {
      const i = want.get(BigInt(a.koffi.address(h)));
      if (i !== undefined && rank[i] < 0) rank[i] = found++;
    }
    return rank;
  } catch {
    return null;
  }
}

const DWMWA_CLOAKED = 14;
const GWL_EXSTYLE = -20;
const WS_EX_TOPMOST = 0x8;

function shownOnScreen(a, h) {
  if (!a.IsWindowVisible(h) || a.IsIconic(h)) return false;
  const cloaked = [0];
  if (a.DwmGetWindowAttribute && a.DwmGetWindowAttribute(h, DWMWA_CLOAKED, cloaked, 4) === 0 && cloaked[0]) return false;
  const r = {};
  return !!a.GetWindowRect(h, r) && r.right > r.left && r.bottom > r.top;
}

// The game, only when it is the first window on screen under ours (never pulled over another program); null otherwise.
function gameWindowBelow(handle) {
  if (IS_LINUX) {
    // X11 cannot be walked like the Win32 z-order: the game is the last window seen in front, if it was recent.
    return x11.gameWin && Date.now() - x11.gameSeenAt < X11_GAME_ID_MS ? x11.gameWin : null;
  }
  const a = load();
  if (!a || !a.IsIconic || !a.GetWindowRect || !handle) return null;
  try {
    const start = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
    let passed = false;
    for (let h = a.GetTopWindow(null), n = 0; h && n < MAX_WINDOWS; h = a.GetWindow(h, GW_HWNDNEXT), n++) {
      if (!passed) {
        passed = BigInt(a.koffi.address(h)) === start;
        continue;
      }
      const pid = [0];
      a.GetWindowThreadProcessId(h, pid);
      if (pid[0] === process.pid || !shownOnScreen(a, h)) continue;
      const title = readWide(a.GetWindowTextW, h);
      const cls = readWide(a.GetClassNameW, h);
      if (matchGame(cls, title) || matchByExe(a, h, cls, title)) return h;
      // Always-on-top overlays (GPU, other tools) may sit between the Guide and the game; a normal window stops the search.
      if (a.GetWindowLongPtrW && Number(a.GetWindowLongPtrW(h, GWL_EXSTYLE)) & WS_EX_TOPMOST) continue;
      return null;
    }
  } catch {
    /* not found */
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Linux/X11: the game (Proton) runs on XWayland, so the window in front comes from X11 (EWMH) through xprop, which
// ships with Xorg/XWayland on the usual distros. No xprop, no DISPLAY or no _NET_ACTIVE_WINDOW (e.g. a compositor
// without EWMH): detection stays off and the guide behaves like the 0.6 beta (game always in front); the keys that
// would go to the game are never registered on Linux (shortcuts/hotkeys.cjs), so nothing is stolen.
// GDE_X11_FOCUS=0 turns detection off, for a game on native Wayland (which X11 cannot see).
const X11_FOCUS_MS = 500;
const X11_TIMEOUT_MS = 1000;
const X11_OFF = process.env.GDE_X11_FOCUS === '0' || process.env.GDE_X11_FOCUS === 'off';
// A window id is only reused after the game closes: a remembered one is trusted for a couple of minutes.
const X11_GAME_ID_MS = 120000;
// Steam/Proton uses "steam_app_2694490"; outside Steam the window class is the exe name. Titles go through
// matchGame (same rules as Windows: the player's own title, browsers and chats with the game name are ignored).
const X11_GAME_CLASS = /(steam_app_2694490|pathofexile2|path.of.exile.2|poe2)/i;

const x11 = {
  at: 0,
  busy: false,
  info: { available: false, poeFocused: true, via: '', title: '', className: '' },
  /** Window in front (0 = nothing in X11 has focus, e.g. a native Wayland window). */
  active: 0,
  /** Last window recognized as the game, and when it was seen in front. */
  gameWin: 0,
  gameSeenAt: 0,
  scanBusy: null,
  scanned: false,
};

function xprop(args) {
  return new Promise((resolve) => {
    try {
      execFile('xprop', args, { timeout: X11_TIMEOUT_MS, maxBuffer: 256 * 1024, encoding: 'utf8' }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
    } catch {
      resolve('');
    }
  });
}

// 'WM_CLASS = "window", "Class"' -> 'window Class' (the exe name and the readable name are both matched).
function parseWmClass(text) {
  const m = /^WM_CLASS\s*=\s*(.*)$/m.exec(text);
  return m ? m[1].replace(/["',]/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

function parseWmTitle(text) {
  const m = /^(?:_NET_WM_NAME|WM_NAME)\s*=\s*"(.*)"\s*$/m.exec(text);
  return m ? m[1] : '';
}

async function refreshX11Focus() {
  if (!IS_LINUX || X11_OFF || x11.busy || Date.now() - x11.at < X11_FOCUS_MS) return;
  x11.busy = true;
  x11.at = Date.now();
  try {
    const root = await xprop(['-root', '-notype', '_NET_ACTIVE_WINDOW']);
    const m = /_NET_ACTIVE_WINDOW:\s*window id #\s*(0x[0-9a-fA-F]+)/.exec(root);
    if (!m) {
      // xprop missing or the compositor does not implement EWMH: back to "the game is always in front".
      x11.active = 0;
      x11.info = { available: false, poeFocused: true, via: '', title: '', className: '' };
      return;
    }
    if (/^0x0+$/.test(m[1])) {
      // Nothing in X11 has focus (a native Wayland window is in front): the game is not the window in front.
      x11.active = 0;
      x11.info = { available: true, poeFocused: false, via: '', title: '', className: '' };
      return;
    }
    const id = parseInt(m[1], 16) || 0;
    const win = await xprop(['-id', m[1], '-notype', 'WM_CLASS', '_NET_WM_NAME', 'WM_NAME']);
    const className = parseWmClass(win);
    const title = parseWmTitle(win);
    // The X11 game class is treated as POEWindowClass, so both platforms agree on titles and on the custom title.
    const via = matchGame(X11_GAME_CLASS.test(className) ? 'POEWindowClass' : '', title);
    x11.active = id;
    if (via && id) {
      x11.gameWin = id;
      x11.gameSeenAt = Date.now();
    }
    x11.info = { available: true, poeFocused: !!via, via, title, className };
  } finally {
    x11.busy = false;
  }
}

/** Last known X11 foreground (refreshed in the background): never blocks the caller. */
function linuxForeground() {
  if (!X11_OFF) refreshX11Focus().catch(() => {});
  return x11.info;
}

// Lists the managed windows (bottom to top) and keeps the topmost one that matches the game.
// Only used when no game window was seen yet (or the remembered one is too old).
function scanX11GameWindow() {
  if (X11_OFF) return Promise.resolve(0);
  if (x11.scanBusy) return x11.scanBusy;
  x11.scanBusy = (async () => {
    const list = await xprop(['-root', '-notype', '_NET_CLIENT_LIST']);
    const ids = [...list.matchAll(/0x[0-9a-fA-F]+/g)].map((m) => m[0]);
    let found = 0;
    for (const id of ids) {
      const win = await xprop(['-id', id, '-notype', 'WM_CLASS', '_NET_WM_NAME', 'WM_NAME']);
      const className = parseWmClass(win);
      const title = parseWmTitle(win);
      if (matchGame(X11_GAME_CLASS.test(className) ? 'POEWindowClass' : '', title)) found = parseInt(id, 16) || 0;
    }
    x11.scanned = true;
    if (found) {
      x11.gameWin = found;
      x11.gameSeenAt = Date.now();
    }
    return found;
  })()
    .catch(() => 0)
    .finally(() => {
      x11.scanBusy = null;
    });
  return x11.scanBusy;
}

// Brings the game back: the window remembered from when the player was in it, or (unknown/stale) a scan of the
// X11 client list finish later, and the caller's foreground poll sees it.
function linuxFocusGame() {
  if (X11_OFF) return false;
  const id = x11.gameWin;
  if (id && Date.now() - x11.gameSeenAt < X11_GAME_ID_MS && x11keys.activate(id)) {
    x11.at = 0;
    return true;
  }
  scanX11GameWindow().then((found) => {
    if (found && x11keys.activate(found)) x11.at = 0;
  });
  return false;
}

module.exports = { runningGameFolder, copyItemAfterRelease, cancelCopyAfterRelease, sameWindow, gameWindowBelow, gameClientRect, windowZOrder, watchForeground, setExtraTitle, foregroundHandle, restoreForeground, focusGameWindow, copyItemForPrice, copyDeadline, COPY_WAIT_MS, modifiersOf, foregroundInfo, foregroundGameElevated, gameWindowExists, sendAdvancedCopy, clipboardSequence, sendChatPaste, isKeyDown, keyRepeatDelayMs, vkOf, sendKeyTap, sendCtrlTap, canSendKeys, keysUnavailableWhy };
