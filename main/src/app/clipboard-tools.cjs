'use strict';
// Electron 45 can fail to share the clipboard with the rest of the desktop on Linux: readText comes back empty
// and writeText never reaches other programs. There the desktop tools are used as a fallback:
// wl-paste/wl-copy on Wayland and xclip/xsel on X11. Without any of them the Electron clipboard still applies.
const { execFile, spawn } = require('node:child_process');

const IS_LINUX = process.platform === 'linux';
// The item info polls every 200 ms: a short cache avoids starting a tool five times a second.
const CACHE_MS = 700;
const TOOL_TIMEOUT_MS = 1200;
// Tools that are not installed are not tried again (no process started per tick).
const missing = new Set();

function readTools() {
  const list = [];
  if (process.env.WAYLAND_DISPLAY) list.push(['wl-paste', ['--no-newline']]);
  list.push(['xclip', ['-o', '-selection', 'clipboard']], ['xsel', ['--clipboard', '--output']]);
  return list;
}

function writeTools() {
  const list = [];
  if (process.env.WAYLAND_DISPLAY) list.push(['wl-copy', []]);
  list.push(['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]);
  return list;
}

function run(cmd, args) {
  if (missing.has(cmd)) return Promise.resolve('');
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
        if (err && err.code === 'ENOENT') missing.add(cmd);
        resolve(err ? '' : String(stdout || ''));
      });
    } catch {
      resolve('');
    }
  });
}

let cacheAt = 0;
let cacheText = '';
let pending = null;

async function readSystemClipboard() {
  for (const [cmd, args] of readTools()) {
    const text = await run(cmd, args);
    if (text) return text;
  }
  return '';
}

function readSystemCached() {
  if (Date.now() - cacheAt < CACHE_MS) return Promise.resolve(cacheText);
  if (pending) return pending;
  pending = readSystemClipboard()
    .then((text) => {
      cacheAt = Date.now();
      cacheText = text;
      return text;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

// The tools stay alive to own the selection (wl-copy/xclip fork), so they are unref'd: the app can still close.
function writeSystem(text, index = 0) {
  const tools = writeTools();
  const [cmd, args] = tools[index] || [];
  const next = () => {
    if (index + 1 < tools.length) writeSystem(text, index + 1);
  };
  if (!cmd || missing.has(cmd)) return next();
  try {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {
      missing.add(cmd);
      next();
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
    child.unref();
  } catch {
    missing.add(cmd);
    next();
  }
}

/** Reads the clipboard: Electron first, desktop tool as the Linux fallback. */
async function readText(clipboard) {
  let text = '';
  try {
    text = await clipboard.readText();
  } catch {
    text = '';
  }
  if (typeof text === 'string' && text) return text;
  if (!IS_LINUX) return typeof text === 'string' ? text : '';
  return readSystemCached();
}

/** Writes the clipboard: Electron and, on Linux, also the desktop tool. */
async function writeText(clipboard, text) {
  const value = String(text ?? '');
  try {
    await clipboard.writeText(value);
  } catch {
    /* fallback below */
  }
  if (IS_LINUX) writeSystem(value);
  // The next read must see the new text, not the 700 ms cache.
  resetCache();
}

/** Forgets the cached read (used right after an app write, so the next read sees the new text). */
function resetCache() {
  cacheAt = 0;
  cacheText = '';
}

module.exports = { IS_LINUX, readText, writeText, resetCache };
