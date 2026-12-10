'use strict';
// IPC channel names stay written in each module so check:ipc can see them.
const { screen } = require('electron');
const { isKeyDown } = require('../app/win32.cjs');
const shared = require('../app/shared.cjs');
const { DRAG_MS } = require('../app/constants.cjs');
const overlays = require('./overlays.cjs');

const VK_LBUTTON = 0x01;
const IS_LINUX = process.platform === 'linux';
// The press that started the drag may not show up at once.
const RELEASE_GRACE_MS = 250;
// Linux cannot read the button state: the renderer's drag-end closes it, with this safety net.
const LINUX_RELEASE_GRACE_MS = 15000;
const MOVE_THRESHOLD = 4;

function createWindowDrag({ getWin, onMoved }) {
  let timer = null;
  let moved = false;

  function finish(save) {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    const win = getWin();
    const wasMoved = moved;
    moved = false;
    if (save && wasMoved && win && !win.isDestroyed()) onMoved?.(win.getBounds());
  }

  function start() {
    const win = getWin();
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    finish(false);
    const cur = screen.getCursorScreenPoint();
    const b0 = win.getBounds();
    const off = { x: cur.x - b0.x, y: cur.y - b0.y };
    const t0 = Date.now();
    let last = null;
    timer = setInterval(() => {
      if (win.isDestroyed()) return finish(false);
      if (Date.now() - t0 > (IS_LINUX ? LINUX_RELEASE_GRACE_MS : RELEASE_GRACE_MS) && !isKeyDown(VK_LBUTTON)) return finish(true);
      const p = screen.getCursorScreenPoint();
      if (!moved && Math.hypot(p.x - cur.x, p.y - cur.y) < MOVE_THRESHOLD) return;
      moved = true;
      const x = p.x - off.x;
      const y = p.y - off.y;
      if (last && last.x === x && last.y === y) return;
      last = { x, y };
      // setPosition on scaled monitors makes the window grow.
      win.setBounds({ x, y, width: b0.width, height: b0.height });
    }, DRAG_MS);
  }

  return { start, end: () => finish(true), cancel: () => finish(false), isDragging: () => !!timer };
}

function savedPos(kind) {
  const p = shared.config?.[kind]?.pos;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
}

// A removed monitor or a smaller resolution pulls it back.
function clampToScreen(x, y, width, height) {
  const { workArea } = screen.getDisplayNearestPoint({ x: Math.round(x + width / 2), y: Math.round(y) });
  const h = Math.min(height, workArea.height);
  return {
    x: Math.round(Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width))),
    y: Math.round(Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - h))),
    width,
    height: h,
  };
}

// The UI cannot put an old copy back (see config:set in app/ipc.cjs).
function patchKind(kind, patch) {
  shared.config[kind] = { ...(shared.config[kind] || {}), ...patch };
  shared.configStore.write(shared.config);
  overlays.broadcastConfig();
}

function savePos(kind, bounds) {
  patchKind(kind, { pos: { x: Math.round(bounds.x), y: Math.round(bounds.y) } });
}

function resetPos(kind) {
  patchKind(kind, { pos: null });
}

function isPinnedCfg(kind) {
  return shared.config?.[kind]?.pinned === true;
}

function setPinned(kind, on) {
  patchKind(kind, { pinned: !!on });
}

// Every opening starts unpinned; only writes the config when something changes.
function unpin(kind) {
  if (isPinnedCfg(kind)) setPinned(kind, false);
}

Object.assign(exports, { createWindowDrag, savedPos, clampToScreen, savePos, resetPos, isPinnedCfg, setPinned, unpin });
