'use strict';
// Linux/X11: sends keys and brings the game window to the front through libX11/libXtst (koffi), the equivalent of the
// Win32 keybd_event()/SetForegroundWindow(). The game (Steam/Proton) is an X11 client on XWayland, so XTest reaches it;
// a game on native Wayland does not receive these keys. Without libXtst/DISPLAY everything stays off, and the shortcuts
// that send keys are never registered (shortcuts/hotkeys.cjs).
// GDE_X11_KEYS=0 turns it off.

const OFF = process.env.GDE_X11_KEYS === '0' || process.env.GDE_X11_KEYS === 'off';
// The press guards read the keyboard every 25 ms: one keymap/pointer read serves all of them.
const STATE_MS = 8;

// Virtual-key code (the same ones Win32 uses) -> X keysym: the key *name*, independent of the layout.
const VK_SYMBOL = {
  0x08: 0xff08, // BackSpace
  0x09: 0xff09, // Tab
  0x0d: 0xff0d, // Return
  0x10: 0xffe1, // Shift_L
  0x11: 0xffe3, // Control_L
  0x12: 0xffe9, // Alt_L
  0x13: 0xff13, // Pause
  0x14: 0xffe5, // Caps_Lock
  0x1b: 0xff1b, // Escape
  0x20: 0x0020, // space
  0x21: 0xff55, // Prior (PageUp)
  0x22: 0xff56, // Next (PageDown)
  0x23: 0xff57, // End
  0x24: 0xff50, // Home
  0x25: 0xff51, // Left
  0x26: 0xff52, // Up
  0x27: 0xff53, // Right
  0x28: 0xff54, // Down
  0x2c: 0xff61, // Print
  0x2d: 0xff63, // Insert
  0x2e: 0xffff, // Delete
  0x5b: 0xffeb, // Super_L
  0x6a: 0xffaa, // KP_Multiply
  0x6b: 0xffab, // KP_Add
  0x6d: 0xffad, // KP_Subtract
  0x6f: 0xffaf, // KP_Divide
  0xba: 0x003b, // semicolon
  0xbb: 0x003d, // equal
  0xbc: 0x002c, // comma
  0xbd: 0x002d, // minus
  0xbe: 0x002e, // period
  0xbf: 0x002f, // slash
  0xc0: 0x0060, // grave
  0xdb: 0x005b, // bracketleft
  0xdc: 0x005c, // backslash
  0xdd: 0x005d, // bracketright
  0xde: 0x0027, // apostrophe
};

// Mouse buttons are read from the pointer, not from the keymap.
const VK_BUTTONS = { 0x01: 1 << 8, 0x02: 1 << 10, 0x04: 1 << 9 }; // left, right, middle

function keysymOfVk(vk) {
  const v = Number(vk) || 0;
  if (v >= 0x41 && v <= 0x5a) return 0x61 + (v - 0x41); // A-Z -> a-z
  if (v >= 0x30 && v <= 0x39) return v; // 0-9
  if (v >= 0x70 && v <= 0x87) return 0xffbe + (v - 0x70); // F1-F24
  if (v >= 0x60 && v <= 0x69) return 0xffb0 + (v - 0x60); // KP_0-KP_9
  return VK_SYMBOL[v] || 0;
}

let api = null; // null = not loaded yet, false = unavailable
let unavailableWhy = '';

function openLibrary(names) {
  let last = null;
  for (const name of names) {
    try {
      return require('koffi').load(name);
    } catch (err) {
      last = err;
    }
  }
  throw last || new Error('biblioteca não encontrada');
}

function load() {
  if (api !== null) return api;
  api = false;
  if (process.platform !== 'linux') {
    unavailableWhy = 'não é Linux';
    return api;
  }
  if (OFF) {
    unavailableWhy = 'desligado (GDE_X11_KEYS=0)';
    return api;
  }
  try {
    const koffi = require('koffi');
    // XEvent is an union: a ClientMessage is the first 96 bytes of it (LP64), which is all XSendEvent reads.
    koffi.struct('GdeXClientMessage', {
      type: 'int',
      serial: 'unsigned long',
      send_event: 'int',
      display: 'void *',
      window: 'unsigned long',
      message_type: 'unsigned long',
      format: 'int',
      data: 'uint8_t[40]',
    });
    const x11 = openLibrary(['libX11.so.6', 'libX11.so', 'libX11.so.5']);
    const xtst = openLibrary(['libXtst.so.6', 'libXtst.so', 'libXtst.so.5']);

    const XOpenDisplay = x11.func('void *XOpenDisplay(const char *name)');
    const XDefaultRootWindow = x11.func('unsigned long XDefaultRootWindow(void *dpy)');
    const XInternAtom = x11.func('unsigned long XInternAtom(void *dpy, const char *name, int onlyIfExists)');
    const XStringToKeysym = x11.func('unsigned long XStringToKeysym(const char *name)');
    const XKeysymToKeycode = x11.func('unsigned char XKeysymToKeycode(void *dpy, unsigned long keysym)');
    const XQueryKeymap = x11.func('int XQueryKeymap(void *dpy, _Out_ uint8_t *keys)');
    const XQueryPointer = x11.func('int XQueryPointer(void *dpy, unsigned long win, _Out_ unsigned long *root, _Out_ unsigned long *child, _Out_ int *rootX, _Out_ int *rootY, _Out_ int *winX, _Out_ int *winY, _Out_ unsigned int *mask)');
    const XRaiseWindow = x11.func('int XRaiseWindow(void *dpy, unsigned long win)');
    const XSetInputFocus = x11.func('int XSetInputFocus(void *dpy, unsigned long win, int revert, unsigned long time)');
    const XSendEvent = x11.func('int XSendEvent(void *dpy, unsigned long win, int propagate, long mask, GdeXClientMessage *event)');
    const XFlush = x11.func('int XFlush(void *dpy)');
    const XTestQueryExtension = xtst.func('int XTestQueryExtension(void *dpy, _Out_ int *ev, _Out_ int *err, _Out_ int *maj, _Out_ int *min)');
    const XTestFakeKeyEvent = xtst.func('int XTestFakeKeyEvent(void *dpy, unsigned int keycode, int isPress, unsigned long delay)');

    const dpy = XOpenDisplay(null);
    if (!dpy) throw new Error('DISPLAY indisponível (jogo em Wayland nativo?)');
    const ext = { ev: [0], err: [0], maj: [0], min: [0] };
    if (!XTestQueryExtension(dpy, ext.ev, ext.err, ext.maj, ext.min)) throw new Error('servidor X sem XTEST');

    const root = XDefaultRootWindow(dpy);
    const activeAtom = XInternAtom(dpy, '_NET_ACTIVE_WINDOW', 0);

    // Sent to a stale window the WM answers with BadWindow; that is expected and must not stop the app.
    let onError = null;
    try {
      const XErrorHandler = koffi.proto('int GdeXErrorHandler(void *dpy, void *event)');
      const XSetErrorHandler = x11.func('void *XSetErrorHandler(GdeXErrorHandler *handler)');
      onError = koffi.register(() => 0, koffi.pointer(XErrorHandler));
      XSetErrorHandler(onError);
    } catch {
      onError = null;
    }

    const keymap = Buffer.alloc(32);
    const pointer = { root: [0], child: [0], rootX: [0], rootY: [0], winX: [0], winY: [0], mask: [0] };
    const keycodes = new Map();
    let stateAt = 0;

    function keycodeOf(vk) {
      if (keycodes.has(vk)) return keycodes.get(vk);
      const sym = keysymOfVk(vk);
      const code = sym ? Number(XKeysymToKeycode(dpy, sym)) || 0 : 0;
      keycodes.set(vk, code);
      return code;
    }

    // One read of the keyboard/pointer state, shared by every guard in the same tick.
    function readState() {
      const now = Date.now();
      if (stateAt && now - stateAt < STATE_MS) return;
      XQueryKeymap(dpy, keymap);
      pointer.mask[0] = 0;
      XQueryPointer(dpy, root, pointer.root, pointer.child, pointer.rootX, pointer.rootY, pointer.winX, pointer.winY, pointer.mask);
      stateAt = now;
    }

    api = {
      why: '',
      press(vk, down) {
        const code = keycodeOf(vk);
        if (!code) return false;
        XTestFakeKeyEvent(dpy, code, down ? 1 : 0, 0);
        XFlush(dpy);
        stateAt = 0; // the server state changed: the next read must not come from the cache
        return true;
      },
      isDown(vk) {
        const v = Number(vk) || 0;
        if (!v) return false;
        const bit = VK_BUTTONS[v];
        readState();
        if (bit) return (pointer.mask[0] & bit) !== 0;
        const code = keycodeOf(v);
        if (!code) return false;
        return (keymap[code >> 3] & (1 << (code & 7))) !== 0;
      },
      // Brings a window to the front: raise, _NET_ACTIVE_WINDOW (what wmctrl/xdotool use) and, for XWayland, the
      // X11 focus itself. Returns false when the window id is not usable.
      activate(id) {
        const win = Number(id) || 0;
        if (!win) return false;
        XRaiseWindow(dpy, win);
        const data = new Uint8Array(40);
        const view = new DataView(data.buffer);
        view.setInt32(0, 1, true); // source: application
        view.setInt32(4, 0, true); // timestamp: CurrentTime
        const event = { type: 33, serial: 0, send_event: 1, display: dpy, window: win, message_type: activeAtom, format: 32, data };
        XSendEvent(dpy, root, 0, 0x00100000 | 0x00080000, event);
        XSetInputFocus(dpy, win, 2 /* RevertToParent */, 0 /* CurrentTime */);
        XFlush(dpy);
        return true;
      },
      keysymOfVk,
      keycodeOf,
      _onError: onError,
    };
  } catch (err) {
    api = false;
    unavailableWhy = err.message;
    console.warn('[x11] envio de teclas desativado:', err.message);
  }
  return api;
}

function available() {
  return !!load();
}

function why() {
  return load() ? '' : unavailableWhy;
}

function press(vk, down) {
  const a = load();
  return a ? a.press(vk, down) : false;
}

function isDown(vk) {
  const a = load();
  return a ? a.isDown(vk) : false;
}

function activate(id) {
  const a = load();
  return a ? a.activate(id) : false;
}

module.exports = { available, why, press, isDown, activate, keysymOfVk };
