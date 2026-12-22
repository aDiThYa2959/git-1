'use strict';
// Drift's logic runs in macOS's own JavaScript engine (JavaScriptCore), with no Node and no
// second copy of Chromium. This file adds the few everyday things that engine leaves out:
// timers, URLs, bytes, console. `__host` is the Mac side of the app (native/host.mm).
const g = globalThis;
const H = g.__host;
g.global = g;

const listeners = new Map(); // native event name -> [fn]
const askers = new Map(); // question name -> fn (answers straight away)
const host = {
  call: (op, args) => H.call(op, args || {}),
  start: (op, args) => new Promise((resolve, reject) => {
    H.start(op, args || {}, (error, value) => (error ? reject(new Error(error)) : resolve(value)));
  }),
  on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
  answer: (name, fn) => askers.set(name, fn),
};
g.__driftHost = host;
const complain = (where, e) => H.call('log', { level: 'error', text: `${where}: ${(e && e.stack && `${e.message}\n${e.stack}`) || e}` });
g.__drift_event = (name, payload) => {
  for (const fn of listeners.get(name) || []) { try { fn(payload); } catch (e) { complain(`in "${name}"`, e); } }
};
g.__drift_ask = (name, payload) => {
  const fn = askers.get(name);
  if (!fn) return undefined;
  try { return fn(payload); } catch (e) { complain(`answering "${name}"`, e); return undefined; }
};

// ---------------------------------------------------------------- console
const show = (v) => {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return `${v.message}${v.stack ? '\n' + v.stack : ''}`;
  try { return JSON.stringify(v) ?? String(v); } catch { return String(v); }
};
const say = (level) => (...args) => { H.call('log', { level, text: args.map(show).join(' ') }); };
g.console = { log: say('log'), info: say('log'), debug: say('log'), warn: say('warn'), error: say('error') };

// ---------------------------------------------------------------- timers
const timers = new Map();
let lastTimer = 0;
const setTimer = (fn, ms, args, every) => {
  const id = ++lastTimer;
  const wait = Math.max(every ? 1 : 0, Number(ms) || 0);
  timers.set(id, { fn, args, every });
  H.call('timer.start', { id, ms: wait, every: !!every });
  return id;
};
const dropTimer = (id) => { if (timers.delete(id)) H.call('timer.stop', { id }); };
g.setTimeout = (fn, ms, ...args) => setTimer(fn, ms, args, false);
g.setInterval = (fn, ms, ...args) => setTimer(fn, ms, args, true);
g.clearTimeout = g.clearInterval = dropTimer;
g.setImmediate = (fn, ...args) => setTimer(fn, 0, args, false);
g.clearImmediate = dropTimer;
g.queueMicrotask = g.queueMicrotask || ((fn) => { Promise.resolve().then(fn).catch((e) => complain('microtask', e)); });
host.on('timer', ({ id }) => {
  const t = timers.get(id);
  if (!t) return;
  if (!t.every) timers.delete(id);
  t.fn(...t.args);
});

// ---------------------------------------------------------------- bytes and text
const { Buffer } = require('buffer');
const toStd = (s) => String(s).replace(/-/g, '+').replace(/_/g, '/');
const bufferFrom = Buffer.from;
Buffer.from = function from(value, enc, length) {
  if (typeof value === 'string' && enc === 'base64url') return bufferFrom.call(Buffer, toStd(value), 'base64');
  return bufferFrom.call(Buffer, value, enc, length);
};
const bufferText = Buffer.prototype.toString;
Buffer.prototype.toString = function toString(enc, a, b) {
  if (enc === 'base64url') return bufferText.call(this, 'base64', a, b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (enc === 'latin1') return bufferText.call(this, 'binary', a, b);
  return bufferText.call(this, enc, a, b);
};
g.Buffer = Buffer;
g.TextEncoder = g.TextEncoder || class TextEncoder { get encoding() { return 'utf-8'; } encode(s = '') { const b = Buffer.from(String(s), 'utf8'); return new Uint8Array(b.buffer, b.byteOffset, b.length); } };
g.TextDecoder = g.TextDecoder || class TextDecoder {
  constructor(label = 'utf-8') { this.encoding = String(label).toLowerCase(); }
  decode(v) {
    if (!v) return '';
    const b = v instanceof ArrayBuffer ? Buffer.from(v) : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    return b.toString(/^(latin1|iso-8859-1|windows-1252|ascii)$/.test(this.encoding) ? 'latin1' : 'utf8').replace(/^\uFEFF/, '');
  }
};
g.atob = g.atob || ((s) => Buffer.from(String(s), 'base64').toString('latin1'));
g.btoa = g.btoa || ((s) => Buffer.from(String(s), 'latin1').toString('base64'));
g.structuredClone = g.structuredClone || ((v) => JSON.parse(JSON.stringify(v)));

const { URL, URLSearchParams } = require('./fast-url');
g.URL = URL;
g.URLSearchParams = URLSearchParams;

g.AbortController = g.AbortController || class AbortController {
  constructor() {
    const fns = [];
    this.signal = {
      aborted: false, reason: undefined,
      addEventListener: (_n, fn) => fns.push(fn),
      removeEventListener: (_n, fn) => { const i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); },
    };
    this.abort = (reason) => {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      this.signal.reason = reason || new Error('aborted');
      fns.splice(0).forEach(fn => fn());
    };
  }
};

const info = host.call('app.info');
g.process = {
  platform: 'darwin', arch: 'arm64', pid: info.pid,
  argv: info.argv, env: info.env, execPath: info.execPath, resourcesPath: info.resources,
  versions: { chrome: info.chrome, drift: info.version }, version: '',
  cwd: () => '/', on: () => g.process, nextTick: (fn, ...a) => g.queueMicrotask(() => fn(...a)),
};
g.__driftInfo = info;
