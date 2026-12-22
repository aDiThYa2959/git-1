'use strict';
// Web pages. Every tab is a TabContents: normally a real Chromium tab (the engine draws it and
// owns its cookies, history and passwords), or, for streaming services, a page in Apple's
// WebKit, which is what gets a service's best picture on a Mac. Drift's own interface (sidebar,
// command bar, small-window bar) is UiContents.
// All of them answer to the same names Electron uses, so Drift's logic doesn't care which.
const EventEmitter = require('./events');
const path = require('path');
const { call, start, on, answer } = globalThis.__driftHost;

// Runs code in a page's main frame and resolves with its value.
const evaluate = (tab, code) => start('tab', { tab, op: 'evaluate', code: `Promise.resolve().then(() => (${code})).then((v) => post('result', JSON.stringify({ v: v === undefined ? null : v })), (e) => post('result', JSON.stringify({ e: String((e && e.message) || e) })));` })
  .then((r) => { const x = r && r.json ? JSON.parse(r.json) : null; if (x && x.e) throw new Error(x.e); return x ? x.v : null; });
const TOGGLE = `(() => {
  const all = [...document.querySelectorAll('video, audio')];
  const on = all.filter(m => !m.paused && !m.ended && !m.muted);
  if (on.length) { on.forEach(m => m.pause()); return 'paused'; }
  const last = all.filter(m => m.paused && m.currentTime > 0).sort((a, b) => (b.duration || 0) - (a.duration || 0))[0];
  if (last) { last.play(); return 'playing'; }
  return null;
})()`;

let lastId = 0;
const byTab = new Map(); // engine tab id -> TabContents
const byPage = new Map(); // page view id -> TabContents
const byUi = new Map(); // interface view id -> UiContents
const hooks = {
  webkitFor: () => false, // does this address open in WebKit?
  pageOpened: null, // a page opened a tab or window by itself: (opener, contents, { disposition, features })
  pageClosed: null, // a page closed itself
  activate: null, // a page asks to be shown (a notification was clicked, a floating video was closed)
  message: () => {}, // from Drift's script inside a page: (contents, kind, data, { origin, frame, main })
  menuItems: () => [], menuPicked: () => {}, // extra items in a page's right-click menu
  passwordPrompt: () => {}, autofillPrompt: () => {}, popupBlocked: () => {},
  mediaAccess: () => {},
};
const mainWindow = { engine: 0 };

class Contents extends EventEmitter {
  constructor() { super(); this.id = ++lastId; this.gone = false; }
  isDestroyed() { return this.gone; }
  _end() { if (this.gone) return; this.gone = true; this.emit('destroyed'); }
}
const evt = (extra) => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra });

// ---------------------------------------------------------------- Drift's own interface
class UiContents extends Contents {
  constructor({ opaque = false } = {}) {
    super();
    this.view = call('ui.new', { opaque });
    this.loaded = false;
    this.url = '';
    byUi.set(this.view, this);
  }
  loadFile(file, { query } = {}) {
    this.loaded = false;
    this.url = 'file://' + file;
    call('ui.load', { view: this.view, path: file, query: query || {} });
    return Promise.resolve();
  }
  getURL() { return this.url; }
  send(channel, payload) { if (!this.gone && this.loaded) call('ui.send', { view: this.view, channel, json: JSON.stringify(payload === undefined ? null : payload) }); }
  focus() { if (!this.gone) call('view.focus', { view: this.view }); }
  setWindowOpenHandler() { /* the interface never opens windows */ }
  executeJavaScript(code) { return start('ui.eval', { view: this.view, code }); }
  close() { if (this.gone) return; byUi.delete(this.view); call('view.destroy', { view: this.view }); this._end(); }
}

// ---------------------------------------------------------------- tabs
const pages = { // what differs between Chromium and WebKit, by name
  goBack: 'goBack', goForward: 'goForward', reload: 'reload', reloadIgnoringCache: 'reloadIgnoringCache', stop: 'stop',
};
// Right after a profile's last tab has closed, the engine clears its window away and takes no new tab
// of that profile for a moment. It says when it does again.
const roomFor = new Set();
on('engine.canTakeTabs', () => { for (const go of [...roomFor]) go(); });
const whenRoom = () => new Promise((resolve) => {
  const go = () => { roomFor.delete(go); clearTimeout(timer); resolve(); };
  const timer = setTimeout(go, 100);
  roomFor.add(go);
});
// Reasons to keep a page awake that don't count when it isn't on screen (the engine's
// CannotDiscardReason): it may send notifications, it's the front tab of a hidden window, it's
// pinned, it changes its own title or icon.
const SOFT = new Set([13, 22, 23, 25]);
const ASKS = 101; // it listens for being closed
const WOULD_ASK = `(() => { const e = document.createEvent('BeforeUnloadEvent'); e.initEvent('beforeunload', false, true); dispatchEvent(e); return e.defaultPrevented || !!e.returnValue; })()`;
class TabContents extends Contents {
  constructor(session) {
    super();
    this.session = session;
    this.page = call('page.new', {}); // the frame in the window that the page is drawn in
    byPage.set(this.page, this);
    this.view = this.page;
    this.tab = 0; // Chromium's tab, once there is one
    this.web = false; // drawn by WebKit
    this.window = 0; // engine window its tab belongs to
    this.shown = false;
    this.asleep = false;
    this.errorUrl = '';
    this.want = null;
    this.waiting = [];
    this.s = { url: '', title: '', loading: false, back: false, forward: false, audible: false, muted: false, zoom: 1, devtools: false, entries: 0 };
    this.navigationHistory = {
      canGoBack: () => this.s.back,
      canGoForward: () => this.s.forward,
      goBack: () => this._go('goBack'),
      goForward: () => this._go('goForward'),
      getAllEntries: () => [], getActiveIndex: () => 0,
      restore: () => Promise.reject(new Error('not used here')),
    };
    this.mainFrame = { framesInSubtree: [{ executeJavaScript: (code) => this.executeJavaScript(code) }] };
  }

  // -------------------------------- starting
  op(op, args) { return this.tab ? call('tab', { tab: this.tab, op, ...args }) : undefined; }
  loadURL(url) {
    if (this.gone) return Promise.reject(new Error('closed'));
    this._clearError();
    this.asleep = false;
    if (hooks.webkitFor(url)) { this._toWeb(); call('web.load', { page: this.page, url }); return this._settled(); }
    if (this.web) this._dropWeb();
    if (this.tab) this.op('loadUrl', { url, userInitiated: true });
    else { this.want = { url }; this._start(); }
    return this._settled();
  }
  // Drift's own "can't open this page" screen lies over the page; the page keeps its address,
  // history and Back button underneath.
  loadFile(file, { query } = {}) {
    this.errorUrl = `file://${file}?${new URLSearchParams(query || {})}`;
    call('page.cover', { page: this.page, path: file, query: query || {} });
    this.emit('did-navigate', evt(), this.errorUrl);
    return Promise.resolve();
  }
  _clearError() { if (this.errorUrl) { this.errorUrl = ''; call('page.cover', { page: this.page, path: '' }); } }
  _settled() { return new Promise((resolve, reject) => { this.waiting.push({ resolve, reject }); }); }
  _settle(error) { for (const w of this.waiting.splice(0)) { if (error) w.reject(error); else w.resolve(); } }
  _start() {
    if (this.tab || this.web || this.gone || !this.want) return;
    if (!this.session.alive()) { this.session.load().then(() => this._start(), (e) => this._failed(e)); return; }
    const wait = hooks.beforePages && hooks.beforePages(this.session);
    if (wait) { wait.then(() => this._start()); return; }
    const home = this.window || mainWindow.engine;
    let tab = 0;
    let why = new Error('the engine took no new tab');
    TabContents.making++;
    try { tab = call('window', { window: home, op: 'openTab', url: this.want.url, profile: this.session.profile, foreground: false }); } catch (e) { why = e; } finally { TabContents.making--; }
    if (!tab) {
      this.since = this.since || Date.now();
      if (Date.now() - this.since < 6000) whenRoom().then(() => this._start()); else this._failed(why);
      return;
    }
    this.want = null;
    this.since = 0;
    this.adopt(tab, home);
  }
  // It couldn't even be started: shown like any page that doesn't open, with Try Again.
  _failed(error) {
    const url = this.want ? this.want.url : this.s.url;
    this.want = null;
    this.since = 0;
    this.failing = url;
    this._settle(error);
    console.error('A page could not be started:', error && error.message);
    this.emit('did-fail-load', evt(), -2, 'ERR_FAILED', url, true);
  }
  // Takes over a tab the engine already has.
  adopt(tab, home) {
    this.tab = tab;
    this.window = home || mainWindow.engine;
    byTab.set(tab, this);
    const i = this.op('info') || {};
    Object.assign(this.s, { url: i.url || this.s.url, title: i.title || '', loading: !!i.loading, back: !!i.canGoBack, forward: !!i.canGoForward, muted: !!i.muted, zoom: i.zoomFactor || 1 });
    call('page.attach', { page: this.page, tab });
    if (this.s.mutedWanted) this.op('setMuted', { muted: true });
    if (this.shown) this._show(); else this.op('noteShown', { shown: false });
  }
  _toWeb() {
    if (this.web) return;
    if (this.tab) this._dropTab();
    this.want = null;
    this.web = true;
    this.s = { ...this.s, back: false, forward: false, audible: false, title: '', zoom: 1 };
    call('web.new', { page: this.page, store: this.session.store, private: this.session.isPrivate });
    if (this.s.muted) call('web.mute', { page: this.page, muted: true });
  }
  _dropWeb() { this.web = false; call('web.close', { page: this.page }); this.s = { ...this.s, back: false, forward: false, audible: false, zoom: 1 }; }
  _dropTab() {
    const tab = this.tab;
    this.tab = 0;
    byTab.delete(tab);
    call('page.attach', { page: this.page, tab: 0 });
    call('tab', { tab, op: 'closeNow' });
  }

  // -------------------------------- on and off screen
  _show() {
    this.shown = true;
    if (!this.tab) return;
    if (this.asleep) this.wake();
    call('window', { window: this.window, op: 'activateTab', tab: this.tab });
    this.op('noteShown', { shown: true });
  }
  _hide() { this.shown = false; if (this.tab) this.op('noteShown', { shown: false }); }
  // Puts the page to sleep: its process ends, its address, history and scroll position stay.
  // The engine refuses when something would be lost (typed text, a call, sound, a download…).
  // True or false, or a promise of it when the page itself has to be asked.
  sleep(minutes) {
    if (this.gone || this.shown) return false;
    if (this.web) return !this.s.audible && !!call('web.sleep', { page: this.page });
    if (!this.tab) return false;
    const kept = this.op('sleepIfUnused', { seconds: Math.max(0, minutes * 60) }) || [];
    this.keptAwake = kept;
    this.asleep = !!(this.op('info') || {}).discarded;
    if (this.asleep || !kept.length || kept.some(why => !SOFT.has(why) && why !== ASKS)) return this.asleep;
    if (!kept.includes(ASKS)) return this._discard();
    // YouTube, GitHub and many others want to hear before they're closed, nearly always just to tidy
    // up. Only the ones that would really stop you ("changes may not be saved") stay awake.
    return Promise.race([this.executeJavaScript(WOULD_ASK), new Promise(r => setTimeout(() => r(true), 3000))])
      .then((asks) => (asks === false && !this.gone && !this.shown && this.tab ? this._discard() : false), () => false);
  }
  _discard() { this.op('discard'); this.asleep = !!(this.op('info') || {}).discarded; if (this.asleep) this.keptAwake = []; return this.asleep; }
  wake() { this.asleep = false; if (this.tab) this.op('wakeIfSleeping'); else if (this.web) call('web.wake', { page: this.page }); }

  // -------------------------------- everyday things
  getURL() { return this.errorUrl || (this.want ? this.want.url : this.s.url); }
  getTitle() { return this.s.title; }
  isLoading() { return this.s.loading; }
  _go(what) { this._clearError(); if (this.web) call('web.do', { page: this.page, op: what }); else this.op(pages[what]); }
  reload() { if (this.want) return; this._go('reload'); }
  reloadIgnoringCache() { this._go('reloadIgnoringCache'); }
  stop() { this._go('stop'); }
  focus() { if (this.gone) return; if (this.errorUrl || this.web || !this.tab) call('view.focus', { view: this.page }); else this.op('focus'); }
  close() {
    if (this.gone) return;
    if (this.web) this._dropWeb();
    if (this.tab) this._dropTab();
    byPage.delete(this.page);
    call('view.destroy', { view: this.page });
    this._settle(new Error('closed'));
    this._end();
  }
  isAudioMuted() { return this.s.muted; }
  setAudioMuted(v) { this.s.muted = !!v; if (this.web) call('web.mute', { page: this.page, muted: !!v }); else if (this.tab) this.op('setMuted', { muted: !!v }); else this.s.mutedWanted = !!v; }
  isCurrentlyAudible() { return this.s.audible; }
  getZoomLevel() { return Math.round(Math.log(this.s.zoom) / Math.log(1.2) * 2) / 2; }
  setZoomLevel(level) {
    this.s.zoom = 1.2 ** level;
    if (this.web) call('web.zoom', { page: this.page, factor: this.s.zoom }); else this.op('setZoom', { factor: this.s.zoom });
  }
  findInPage(text, { forward = true } = {}) { if (this.web) call('web.find', { page: this.page, text, forward }); else this.op('find', { text, forward }); }
  stopFindInPage() { if (!this.web) this.op('stopFinding'); }
  executeJavaScript(code) {
    if (this.web) return start('web.eval', { page: this.page, code });
    return this.tab ? evaluate(this.tab, code) : Promise.resolve(null);
  }
  // Plays or pauses whatever is making sound, also inside another site's frame.
  toggleMedia() {
    if (this.web) return this.executeJavaScript(TOGGLE);
    return new Promise((resolve) => {
      const id = String(Math.random());
      const timer = setTimeout(() => { this.toggling = null; resolve(null); }, 600);
      this.toggling = { id, done: (r) => { clearTimeout(timer); this.toggling = null; resolve(r); } };
      if (this.mediaFrame) this.callFrame(this.mediaFrame, 'drift-media', { toggle: true, id }); else this.callPage('drift-media', { toggle: true, id });
    });
  }
  heardMedia(d, frame) {
    if (d.playing) this.mediaFrame = frame;
    if (d.toggled !== undefined && this.toggling && d.id === this.toggling.id) this.toggling.done(d.toggled);
  }
  callPage(kind, data) { if (this.tab) this.op('callPage', { kind, json: JSON.stringify(data === undefined ? null : data) }); }
  callFrame(frame, kind, data) { if (this.tab) this.op('callFrame', { frame, kind, json: JSON.stringify(data === undefined ? null : data) }); }
  chromeCommand(command) { return this.tab ? this.op('executeChromeCommand', { command }) : false; }
  savePage() { this.chromeCommand(35004); return Promise.resolve(); }
  print() { if (this.web) call('web.print', { page: this.page }); else this.chromeCommand(35003); }
  downloadURL(url) { this.executeJavaScript(`(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(url)}; a.download = ''; document.documentElement.append(a); a.click(); a.remove(); })()`); }
  isDevToolsOpened() { return this.s.devtools; }
  toggleDevTools() { if (this.web) call('web.inspect', { page: this.page }); else this.op(this.s.devtools ? 'closeDevTools' : 'showDevTools'); }
  inspectElement() { this.toggleDevTools(); }
  copyImageAt() { /* in the engine's own menu */ }
  replaceMisspelling() { /* in the engine's own menu */ }
  setWindowOpenHandler(fn) { this.openHandler = fn; }
  // Floats the video that's playing. Resolves true if one is floating afterwards.
  float() {
    if (this.web) return start('web.float', { page: this.page, on: true });
    if (!this.tab) return Promise.resolve(false);
    return start('tab', { tab: this.tab, op: 'enterPip', clickTime: 0 }).then(r => !!(r && r.opened), () => false);
  }
  unfloat() { if (this.web) start('web.float', { page: this.page, on: false }).catch(() => {}); else this.op('exitPictureInPicture'); }
}
TabContents.making = 0;

// ---------------------------------------------------------------- what happens in the engine
const at = (name, fn) => on('engine.' + name, (e) => { const c = byTab.get(e.tab); if (c && !c.gone) fn(c, e); });
const nav = (c, url) => {
  if (!url || url === c.s.url) return;
  c.s.url = url;
  if (url === 'about:blank' || (c.failing && url === c.failing)) return;
  if (!c.web && hooks.webkitFor(url)) { // followed a link to a streaming service
    c.loadURL(url).catch(() => {});
    return;
  }
  c._clearError();
  c.emit('did-navigate', evt(), url);
};
const titled = (c, title) => { if (title && title !== c.s.title) { c.s.title = title; c.emit('page-title-updated', evt(), title); } };
const loading = (c, v) => {
  if (v === c.s.loading) return;
  c.s.loading = v;
  if (v) { c.failing = ''; c._clearError(); c.emit('did-start-loading'); return; }
  if (c.tab) { const i = c.op('info'); if (i) { nav(c, i.url); titled(c, i.title); } } // a page that came back from the Back button says nothing by itself
  c.emit('did-stop-loading');
  c._settle();
};
const sound = (c, audible) => {
  if (audible === c.s.audible) return;
  c.s.audible = audible;
  c.emit('audio-state-changed', { audible });
  c.emit(audible ? 'media-started-playing' : 'media-paused');
};
at('url', (c, e) => nav(c, e.url));
at('title', (c, e) => titled(c, e.title));
at('loading', (c, e) => loading(c, !!e.loading));
at('committed', (c) => { const i = c.op('info'); if (i) { nav(c, i.url); titled(c, i.title); } });
at('navigationState', (c, e) => { c.s.back = !!e.canGoBack; c.s.forward = !!e.canGoForward; if (!c.s.loading) c.emit('did-stop-loading'); });
at('favicon', (c, e) => { if (e.url) c.emit('page-favicon-updated', evt(), [e.url]); });
at('audio', (c, e) => { c.s.muted = !!e.muted; sound(c, !!e.audible); });
at('zoom', (c, e) => { c.s.zoom = e.zoom || 1; });
at('focus', (c) => c.emit('focus'));
at('findMatches', (c, e) => c.emit('found-in-page', evt(), { matches: e.count, activeMatchOrdinal: e.active, finalUpdate: !!e.final }));
at('failLoad', (c, e) => { c.failing = e.url; c._settle(new Error(e.description)); c.emit('did-fail-load', evt(), e.code, e.description, e.url, true); });
at('rendererGone', (c, e) => { if (!c.asleep) c.emit('render-process-gone', evt(), { reason: e.status, exitCode: e.code }); });
at('fullscreen', (c, e) => c.emit(e.fullscreen ? 'enter-html-full-screen' : 'leave-html-full-screen'));
at('devToolsChanged', (c, e) => { c.s.devtools = !!e.open; call('page.devtools', { page: c.page, open: !!e.open }); });
at('discarded', (c, e) => { c.asleep = !!e.discarded; });
at('pip', (c, e) => c.emit('floating', !!(e.state && e.state.active)));
at('popupBlocked', (c, e) => hooks.popupBlocked(c, e.popup || {}));
at('passwordPrompt', (c, e) => hooks.passwordPrompt(c, e.prompt || {}));
at('autofillPrompt', (c, e) => hooks.autofillPrompt(c, e.prompt || {}));
at('mediaAccess', (c, e) => hooks.mediaAccess(c, e.access || {}));
at('activation', (c, e) => { if (hooks.activate) hooks.activate(c, e.reason); });
at('contextMenuCommand', (c, e) => hooks.menuPicked(c, e.item, e.text || ''));
at('unresponsive', (c) => c.emit('unresponsive'));
// A page in a window of its own (a sign-in pop-up) isn't one of Drift's tabs, but it may ask for a
// passkey like any other. This is just enough of a page to answer it.
class Popup {
  constructor(tab) { this.tab = tab; this.id = `popup-${tab}`; this.popup = true; }
  info() { return (this.tab && call('tab', { tab: this.tab, op: 'info' })) || null; }
  isDestroyed() { return !this.info(); }
  getURL() { return (this.info() || {}).url || ''; }
  get isPrivate() { const s = sessionOf((this.info() || {}).profile); return !s || s.isPrivate; }
  callFrame(frame, kind, data) { call('tab', { tab: this.tab, op: 'callFrame', frame, kind, json: JSON.stringify(data === undefined ? null : data) }); }
}
const popups = new Map();
on('engine.pageMessage', (e) => {
  let c = byTab.get(e.tab);
  if (!c) {
    if (e.kind !== 'drift-passkey') return;
    if (!popups.has(e.tab)) popups.set(e.tab, new Popup(e.tab));
    c = popups.get(e.tab);
    for (const [tab, p] of popups) if (p !== c && p.isDestroyed()) popups.delete(tab);
  }
  if (c.gone) return;
  let data = null;
  try { data = JSON.parse(e.json || 'null'); } catch { return; }
  hooks.message(c, e.kind, data, { origin: e.origin || '', frame: e.frame, main: !!e.main });
});
at('willClose', (c) => {
  byTab.delete(c.tab);
  c.tab = 0;
  call('page.attach', { page: c.page, tab: 0 });
  if (hooks.pageClosed) hooks.pageClosed(c);
});
answer('whereToSave', () => (hooks.whereToSave ? hooks.whereToSave() : null));
answer('contextMenuItems', (q) => { const c = byTab.get(q.tab); return c ? hooks.menuItems(c, q.on, q.value || '') : []; });

// A page opened a tab or window itself. The tab already exists and is still connected to the
// page that opened it (sign-in windows depend on that), so Drift takes it as it is.
let sessionOf = () => null;
on('engine.tabInserted', (e) => {
  if (TabContents.making || byTab.has(e.tab) || !e.tab || adopting) return;
  const opener = byTab.get(e.opener) || null;
  const info = call('tab', { tab: e.tab, op: 'info' }) || {};
  const session = (opener && opener.session) || sessionOf(info.profile);
  if (!session || !hooks.pageOpened) return;
  if (e.disposition === 'popup') {
    const features = call('tab', { tab: e.tab, op: 'popupFeatures' }) || {};
    hooks.pageOpened(opener, null, { disposition: 'popup', features, tab: e.tab, url: info.url || '' });
    return;
  }
  const c = new TabContents(session);
  c.adopt(e.tab);
  hooks.pageOpened(opener, c, { disposition: e.disposition, tab: e.tab, url: info.url || '' });
});
let adopting = 0;
const ADOPTED = 1; // what the engine answers; 0 = refused
const BUSY = 2;
// Moves a tab between the main window and a small one, still running. True, or a promise of it.
function moveTab(c, engineWindow) {
  if (!c.tab) { c.window = engineWindow; return true; }
  adopting++;
  let r;
  try { r = call('window', { window: engineWindow, op: 'adoptTab', tab: c.tab }); } finally { adopting--; }
  if (r === BUSY) return whenRoom().then(() => (c.gone ? false : moveTab(c, engineWindow))).then((moved) => { if (moved && c.shown) c._show(); return moved; });
  const url = c.s.url;
  if (r !== ADOPTED) c._dropTab(); // then it's loaded again there
  c.window = engineWindow;
  if (r !== ADOPTED) c.loadURL(url).catch(() => {});
  return true;
}

// ---------------------------------------------------------------- what happens in a WebKit page
on('web', (e) => {
  const c = byPage.get(e.page);
  if (!c || c.gone || !c.web) return;
  switch (e.name) {
    case 'url': return nav(c, e.url);
    case 'title': return titled(c, e.title);
    case 'loading': return loading(c, !!e.loading);
    case 'nav': c.s.back = !!e.back; c.s.forward = !!e.forward; if (!c.s.loading) c.emit('did-stop-loading'); return undefined;
    case 'icon': return c.emit('page-favicon-updated', evt(), e.icons || []);
    case 'audio': return sound(c, !!e.audible);
    case 'focus': return c.emit('focus');
    case 'full': return c.emit(e.on ? 'enter-html-full-screen' : 'leave-html-full-screen');
    case 'float': return c.emit('floating', !!e.on);
    case 'found': return c.emit('found-in-page', evt(), { matches: e.found ? 1 : 0, activeMatchOrdinal: e.found ? 1 : 0, finalUpdate: true });
    case 'fail': c._settle(new Error(e.description)); return c.emit('did-fail-load', evt(), e.code, e.description, e.url, true);
    case 'gone': return c.emit('render-process-gone', evt(), { reason: 'crashed' });
    case 'open': return hooks.pageOpened && hooks.pageOpened(c, null, { disposition: e.background ? 'background_tab' : 'foreground_tab', url: e.url, plain: true });
    case 'picture': return c.emit('picture', e.width, e.height);
    case 'download': return hooks.webDownload && hooks.webDownload(c, e.about);
    default: return undefined;
  }
});
// The error screen over a page: its buttons, and Try Again.
on('cover.go', (e) => { const c = byPage.get(e.page); if (c && !c.gone && /^https?:/i.test(e.url)) c.loadURL(e.url).catch(() => {}); });

module.exports = { UiContents, TabContents, Contents, hooks, byUi, byPage, byTab, mainWindow, moveTab, whenRoom, evt, setSessionOf: (fn) => { sessionOf = fn; }, evaluate };
