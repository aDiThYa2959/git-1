'use strict';
// The names Drift's logic knows from Electron, answered by the Mac app itself (native/host.mm)
// and the Chromium engine. There is no Electron in this version of Drift.
const EventEmitter = require('./events');
const { call, start, on, answer } = globalThis.__driftHost;
const { UiContents, TabContents, hooks, byUi, byPage, mainWindow, moveTab, whenRoom, evt, setSessionOf, evaluate } = require('./contents');
const info = globalThis.__driftInfo;

// ---------------------------------------------------------------- app
class App extends EventEmitter {
  constructor() {
    super();
    this.userAgentFallback = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${info.chrome} Safari/537.36`;
    this.isPackaged = true;
  }
  setName() {}
  getName() { return 'Drift'; }
  getVersion() { return info.version; }
  getPath(name) { return { userData: info.userData, home: info.home, downloads: info.downloads, desktop: info.desktop, temp: info.temp, exe: info.execPath }[name]; }
  getAppPath() { return info.resources; }
  requestSingleInstanceLock() { return true; } // the Mac side already made sure
  whenReady() { return ready; }
  quit() { call('app.quit', {}); }
  exit(code) { call('app.exit', { code: code || 0 }); }
  focus() { call('app.focus', {}); }
  isDefaultProtocolClient() { return !!call('app.isDefault', {}); }
  setAsDefaultProtocolClient(scheme) { call('app.setDefault', { scheme }); return true; }
}
const app = new App();
// The profile is let go again if nothing uses it by the end of the same moment, so the window has to be
// made straight away. (A test's script is read right after this one, hence its head start.)
const ready = (info.test ? new Promise(r => setTimeout(r, 1)) : Promise.resolve()).then(() => start('engine', { op: 'loadProfile', directory: 'Default' }))
  .then(({ profile }) => { profiles.set('Default', profile); defaultLoaded(); });
on('app.activate', () => app.emit('activate'));
on('engine.reopen', () => app.emit('activate'));
on('app.quitting', () => app.emit('before-quit', evt()));
on('engine.openUrls', ({ urls }) => { for (const u of urls || []) app.emit('open-url', evt(), u); });

// ---------------------------------------------------------------- profiles
// "Default" is the engine's main profile; every other one has a folder of its own. The private
// one lives in memory only.
const profiles = new Map(); // folder -> engine profile id
const folderOf = (partition) => (partition === 'persist:drift' ? 'Default' : String(partition).replace(/^persist:/, ''));
const sessions = new Map();
// The engine unloads a profile once it has no tabs left, which saves memory and power. So a
// session loads its profile whenever it's needed, and holds on to it only while it's being used.
class Session extends EventEmitter {
  constructor(partition) {
    super();
    this.partition = partition;
    this.isPrivate = !String(partition).startsWith('persist:');
    this.folder = this.isPrivate ? '' : folderOf(partition);
    this.store = this.folder || 'private'; // WebKit's side of the same profile
    this.profile = 0;
    this.loading = null;
    this.uses = 0;
    this.holder = 0;
    this.webRequest = { onCompleted: () => {}, onErrorOccurred: () => {}, onBeforeRequest: () => {}, onHeadersReceived: () => {} };
    this.cookies = {
      get: () => Promise.resolve([]), remove: () => Promise.resolve(), flushStore: () => Promise.resolve(),
      set: (c) => this.importCookies([c]).then(() => {}),
    };
  }
  // The engine's number for the profile, or 0 if it isn't loaded now.
  alive() {
    if (this.profile && !call('profile', { profile: this.profile, op: 'info' })) this.profile = 0;
    return this.profile;
  }
  load() {
    if (this.alive()) return Promise.resolve(this.profile);
    this.loading = this.loading || this._load().finally(() => { this.loading = null; });
    return this.loading;
  }
  get ready() { return this.load(); }
  async _load() {
    await ready;
    if (this.folder === 'Default' || this.isPrivate) this.profile = profiles.get('Default');
    if (!this.alive()) {
      this.profile = (await start('engine', { op: 'loadProfile', directory: this.folder || 'Default' })).profile;
      if (this.folder === 'Default' || this.isPrivate) { profiles.set('Default', this.profile); defaultLoaded(); }
    }
    if (this.isPrivate) this.profile = (await start('profile', { profile: this.profile, op: 'offTheRecord' })).profile;
    this._hold();
    if (!this.alive()) throw new Error('the profile didn’t load'); // and don't go round in circles
    if (Session.prepare) Session.prepare(this);
    return this.profile;
  }
  _hold() { // a window that's never shown keeps the profile loaded; the main one does that for Default
    if (this.holder || this.isPrivate || this.folder === 'Default') return;
    this.holder = call('win.holder', { profile: this.profile });
    this._letGo();
  }
  _letGo() {
    clearTimeout(this.letGo);
    this.letGo = setTimeout(() => {
      if (this.uses) return;
      const w = this.holder;
      this.holder = 0;
      if (w) call('window', { window: w, op: 'close' });
    }, 30000);
  }
  async use(fn) {
    this.uses++;
    try { const id = await this.load(); this._hold(); return await fn(id); } finally { this.uses--; if (this.holder) this._letGo(); }
  }
  // One of the engine's own services (see chrome/browser/ardia), for this profile.
  service(name, args) {
    return this.use(() => start('service', { name, profile: `${info.userData}/Engine/${this.folder || 'Default'}`, json: JSON.stringify({ ...args, ...(this.isPrivate ? { offTheRecord: true } : {}) }) })).then(r => JSON.parse(r || '{}'));
  }
  // The bytes of a site's icon, or null. Sent without cookies.
  fetchIcon(url, maxBytes) { return this.use((profile) => start('profile', { profile, op: 'fetchIcon', url, maxBytes })).then(r => (r && r.bytes ? Buffer.from(r.bytes) : null)); }
  op(op, args) { return this.alive() ? call('profile', { profile: this.profile, op, ...args }) : undefined; }
  // Adds cookies without touching newer ones the engine already has. Resolves with how many.
  async importCookies(list) {
    let n = 0;
    for (let i = 0; i < list.length; i += 500) {
      const cookies = list.slice(i, i + 500).map((c) => {
        const u = new URL(c.url);
        return {
          name: c.name, value: c.value, domain: c.domain || u.hostname, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly,
          sameSite: { no_restriction: 'none', lax: 'lax', strict: 'strict' }[c.sameSite] || 'unspecified',
          sourceScheme: c.secure ? 'secure' : 'nonsecure',
          ...(c.expirationDate ? { expires: c.expirationDate * 1000 } : {}),
          ...(c.created ? { created: c.created } : {}),
        };
      });
      const r = await this.service('ac_cookies_import', { cookies });
      n += (r.imported || 0) + (r.replaced || 0);
    }
    return n;
  }
  // Everything one site has stored: cookies, saved data, caches.
  clearSite(origin) { return this.service('ac_site_data_clear', { origin }); }
  async clearStorageData() {
    await this.use((id) => start('profile', { profile: id, op: 'clearBrowsingData', types: ['siteData', 'cache'], sinceMs: 0 }));
    await start('web.clear', { store: this.store }).catch(() => {});
  }
  clearCache() { return Promise.resolve(); }
  clearAuthCache() { return Promise.resolve(); }
  setUserAgent() {}
  registerPreloadScript() {}
  setPermissionRequestHandler(fn) { this.askPermission = fn; }
  setPermissionCheckHandler() {}
  setDisplayMediaRequestHandler() {}
  setDevicePermissionHandler() {}
}
const session = {
  fromPartition(partition) { if (!sessions.has(partition)) sessions.set(partition, new Session(partition)); return sessions.get(partition); },
  get defaultSession() { return session.fromPartition('persist:drift'); },
};
setSessionOf((profile) => [...sessions.values()].find(s => s.profile === profile) || null);

// ---------------------------------------------------------------- views and windows
class WebContentsView {
  // `webPreferences.preload` means a part of Drift's interface; otherwise it's a web page.
  constructor({ webPreferences = {}, contents } = {}) {
    this.webContents = contents || (webPreferences.preload ? new UiContents() : new TabContents(session.fromPartition(webPreferences.partition || 'persist:drift')));
    this.view = this.webContents.view;
  }
  setBounds(r) { this.bounds = r; if (!this.webContents.gone) call('view.frame', { view: this.view, x: r.x, y: r.y, width: r.width, height: r.height }); }
  glide(x, y) { if (!this.webContents.gone) call('view.glide', { view: this.view, x, y }); } // comes to its place from there
  getBounds() { return this.bounds || { x: 0, y: 0, width: 0, height: 0 }; }
  setBorderRadius(radius) { if (!this.webContents.gone) call('view.radius', { view: this.view, radius }); }
  setBackgroundColor(color) { if (!this.webContents.gone) call('view.color', { view: this.view, color }); }
}

// The main window belongs to the Default profile, which stays loaded for as long as Drift runs.
function defaultLoaded() { if (mainWindow.engine && profiles.get('Default')) call('window', { window: mainWindow.engine, op: 'prepareProfile', profile: profiles.get('Default') }); }

const windows = new Map(); // native window id -> BrowserWindow
class BrowserWindow extends EventEmitter {
  constructor(o) {
    super();
    const w = call('win.new', {
      width: o.width, height: o.height, ...(o.x !== undefined ? { x: o.x, y: o.y } : {}), minWidth: o.minWidth || 0, minHeight: o.minHeight || 0,
      title: o.title || 'Drift', buttonsX: (o.trafficLightPosition || {}).x || 16, buttonsY: (o.trafficLightPosition || {}).y || 17,
      color: o.backgroundColor || '#ffffff', vibrancy: !!o.vibrancy,
    });
    this.id = w.win;
    this.engine = w.engine; // the engine's window: its tabs can be shown in this one
    if (!mainWindow.engine) { mainWindow.engine = w.engine; defaultLoaded(); }
    windows.set(this.id, this);
    this.webContents = new UiContents({ opaque: !o.vibrancy });
    // `sidebar`: the interface is only the sidebar, that many points wide, over or beside the pages.
    call('win.ui', { win: this.id, view: this.webContents.view, ...(o.sidebar ? { side: o.sidebar } : {}) });
    this.webContents.once('did-finish-load', () => this.emit('ready-to-show'));
    this.contentView = {
      addChildView: (v, level = 1) => { // see LevelOf in native/window.mm
        if (this.gone || v.webContents.gone) return;
        if (v.webContents instanceof TabContents && v.webContents.window !== this.engine) moveTab(v.webContents, this.engine);
        const fresh = v.parent !== this;
        v.parent = this;
        call('view.add', { win: this.id, view: v.view, level });
        if (fresh && v.webContents._show) v.webContents._show();
      },
      removeChildView: (v) => {
        if (v.parent !== this) return;
        v.parent = null;
        if (v.webContents.gone) return;
        if (v.webContents._hide) v.webContents._hide();
        call('view.remove', { view: v.view });
      },
    };
  }
  _call(op, args) { return this.gone ? undefined : call(op, { win: this.id, ...args }); }
  _info() { return this._call('win.info') || { x: 0, y: 0, width: 0, height: 0, normal: { x: 0, y: 0, width: 0, height: 0 } }; }
  loadFile(f, o) { return this.webContents.loadFile(f, o); }
  isDestroyed() { return !!this.gone; }
  show() { this._call('win.show'); }
  hide() { this._call('win.hide'); }
  focus() { this._call('win.focus'); }
  close() { this._call('win.close'); }
  destroy() { this._call('win.destroy'); }
  minimize() { this._call('win.minimize'); }
  restore() { this._call('win.restore'); }
  maximize() { if (!this.isMaximized()) this._call('win.zoom'); }
  unmaximize() { if (this.isMaximized()) this._call('win.zoom'); }
  isMaximized() { return !!this._info().zoomed; }
  isMinimized() { return !!this._info().minimized; }
  isFullScreen() { return !!this._info().full; }
  setFullScreen(v) { this._call('win.full', { on: !!v }); }
  getContentSize() { const i = this._info(); return [i.width, i.height]; }
  getContentBounds() { const { x, y, width, height } = this._info(); return { x, y, width, height }; }
  getNormalBounds() { return { ...this._info().normal }; }
  setVibrancy(v) { this._call('win.vibrancy', { on: !!v }); }
  setBackgroundColor(color) { this._call('win.color', { color }); }
  setWindowButtonVisibility(v) { this._call('win.buttons', { on: !!v }); }
  setMenuBarVisibility() {}
  // Tells when the pointer reaches the window's left edge, or leaves it. Costs nothing while
  // the pointer is anywhere else.
  watchEdge(fn) { this.edge = fn; this._call('win.edge', { on: !!fn }); }
  // The sidebar: 'away', 'floating' over the page or 'docked' beside it. `pages`: how far from their
  // new place the pages set off.
  side(to, width, { animate = false, pages = 0 } = {}) { this._call('win.side', { to: ['away', 'floating', 'docked'].indexOf(to), width, animate, pages }); }
  // What's behind the pages, or in their place when there are none.
  empty(o) { this._call('win.empty', o); }
  notice(text, clickable) { this._call('win.notice', { text: String(text), clickable: !!clickable }); }
  // A menu is open, or the mouse button is down.
  isBusy() { return !!this._info().busy; }
}
let focused = null;
BrowserWindow.getFocusedWindow = () => focused;
on('win', ({ win, name, inside }) => {
  const w = windows.get(win);
  if (!w) return;
  if (name === 'focus') focused = w; else if ((name === 'blur' || name === 'closed') && focused === w) focused = null;
  if (name === 'edge') { if (w.edge) w.edge(!!inside); return; }
  if (name === 'closed') { w.gone = true; windows.delete(win); w.webContents.close(); }
  w.emit(name, inside);
});
// The red button, ⌘W on an empty window and so on. True = go ahead and close it.
answer('win.close', ({ win }) => {
  const w = windows.get(win);
  if (!w) return true;
  const e = evt();
  w.emit('close', e);
  return !e.defaultPrevented;
});

// ---------------------------------------------------------------- messages from the interface
class IpcMain extends EventEmitter {
  constructor() { super(); this.handlers = new Map(); }
  handle(channel, fn) { this.handlers.set(channel, fn); }
  removeHandler(channel) { this.handlers.delete(channel); }
}
const ipcMain = new IpcMain();
const fromUi = (c) => evt({ sender: c, senderFrame: { url: c.url, origin: 'file://', parent: null } });
on('ui.message', ({ view, channel, payload }) => { const c = byUi.get(view); if (c) ipcMain.emit(channel, fromUi(c), payload); });
on('ui.invoke', ({ view, channel, payload, reply }) => {
  const c = byUi.get(view);
  const fn = ipcMain.handlers.get(channel);
  Promise.resolve().then(() => (c && fn ? fn(fromUi(c), payload) : null))
    .then((v) => call('ui.reply', { reply, json: JSON.stringify(v === undefined ? null : v) }), (e) => { console.error(channel, e); call('ui.reply', { reply, json: 'null' }); });
});
on('ui.loaded', ({ view }) => { const c = byUi.get(view); if (c) { c.loaded = true; c.emit('did-finish-load'); } });
on('ui.gone', ({ view }) => { const c = byUi.get(view); if (c) { c.loaded = false; c.emit('render-process-gone'); } });
on('cover.message', ({ page, channel, payload }) => {
  const c = byPage.get(page);
  if (c && c.errorUrl) ipcMain.emit(channel, evt({ sender: c, senderFrame: { url: c.errorUrl, origin: 'file://', parent: null } }), payload);
});

// Keys, before a page or the interface sees them. True = Drift used it.
answer('key', ({ view, ...input }) => {
  const c = byUi.get(view) || byPage.get(view);
  if (!c) return false;
  const e = evt();
  c.emit('before-input-event', e, input);
  return e.defaultPrevented;
});

// ---------------------------------------------------------------- menus
let lastItem = 0;
const clicks = new Map();
let barItems = [];
function describe(items, keep) {
  return items.filter(Boolean).map((it) => {
    const out = { label: it.label || '', role: it.role || '', type: it.submenu ? 'submenu' : it.type || 'normal', enabled: it.enabled !== false, visible: it.visible !== false, checked: !!it.checked, accelerator: it.accelerator || '' };
    if (it.submenu) out.submenu = describe(Array.isArray(it.submenu) ? it.submenu : it.submenu.items, keep);
    if (it.click) { out.id = ++lastItem; clicks.set(out.id, it.click); keep.push(out.id); }
    return out;
  });
}
class Menu {
  constructor() { this.items = []; }
  static buildFromTemplate(t) { const m = new Menu(); m.items = t; return m; }
  static setApplicationMenu(m) {
    const old = barItems;
    barItems = [];
    call('menu.set', { items: m ? describe(m.items, barItems) : [] });
    old.forEach(id => clicks.delete(id));
  }
  popup({ window, callback, x, y } = {}) {
    const mine = [];
    const items = describe(this.items, mine);
    start('menu.popup', { items, win: window ? window.id : 0, ...(x !== undefined ? { x, y } : {}) }).then(({ id }) => {
      const fn = clicks.get(id);
      mine.forEach(i => clicks.delete(i));
      if (fn) fn({}, window);
      if (callback) callback();
    });
  }
}
on('menu', ({ id }) => { const fn = clicks.get(id); if (fn) fn({}, null); });

// ---------------------------------------------------------------- dialogs
const winId = (w) => (w && !w.gone && w.id) || 0;
const args2 = (w, o) => (o ? [w, o] : [null, w]);
const boxOf = (w, o) => ({
  win: winId(w), message: o.message || '', detail: o.detail || '', type: o.type || 'none', buttons: o.buttons && o.buttons.length ? o.buttons : ['OK'],
  defaultId: o.defaultId === undefined ? 0 : o.defaultId, cancelId: o.cancelId === undefined ? -1 : o.cancelId, checkbox: o.checkboxLabel || '', checked: !!o.checkboxChecked,
});
const fileOf = (w, o) => ({ win: winId(w), title: o.title || '', message: o.message || '', button: o.buttonLabel || '', path: o.defaultPath || '', filters: (o.filters || []).flatMap(f => f.extensions || []).filter(x => x !== '*'), props: o.properties || [] });
const dialog = {
  showMessageBox(a, b) { const [w, o] = args2(a, b); return start('dialog.box', boxOf(w, o)).then(r => ({ response: r.response, checkboxChecked: !!r.checked })); },
  showMessageBoxSync(a, b) { const [w, o] = args2(a, b); return call('dialog.boxNow', boxOf(w, o)).response; },
  showOpenDialog(a, b) { const [w, o] = args2(a, b); return start('dialog.open', fileOf(w, o)).then(r => ({ canceled: !r.paths.length, filePaths: r.paths })); },
  showSaveDialog(a, b) { const [w, o] = args2(a, b); return start('dialog.save', fileOf(w, o)).then(r => ({ canceled: !r.path, filePath: r.path || '' })); },
};

// ---------------------------------------------------------------- the rest of the Mac
const clipboard = {
  readText: () => call('clipboard.read', {}) || '',
  writeText: (text) => { call('clipboard.write', { text: String(text) }); },
  clear: () => { call('clipboard.write', { text: '' }); },
};
const shell = {
  openExternal: (url) => { call('shell.open', { url }); return Promise.resolve(); },
  openPath: (path) => Promise.resolve(call('shell.openPath', { path }) || ''),
  showItemInFolder: (path) => { call('shell.reveal', { path }); },
};
const screen = {
  getCursorScreenPoint: () => call('screen.cursor', {}),
  getAllDisplays: () => call('screen.all', {}),
};
class NativeTheme extends EventEmitter { get shouldUseDarkColors() { return !!call('theme.dark', {}); } }
const nativeTheme = new NativeTheme();
on('theme', () => nativeTheme.emit('updated'));
class PowerMonitor extends EventEmitter { isOnBatteryPower() { return !!call('power.battery', {}); } }
const powerMonitor = new PowerMonitor();
on('power', ({ battery }) => powerMonitor.emit(battery ? 'on-battery' : 'on-ac'));
on('power.sleep', ({ asleep }) => powerMonitor.emit(asleep ? 'suspend' : 'resume'));
const systemPreferences = {
  canPromptTouchID: () => !!call('touchid.can', {}),
  promptTouchID: (reason) => start('touchid.ask', { reason }),
};

const nativeImage = {
  createFromBuffer(buf) {
    const b = Buffer.from(buf);
    const bytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const make = (w, h) => ({
      getSize: () => ({ width: w, height: h }),
      isEmpty: () => !w,
      resize: ({ width, height }) => make2(width, height),
      toPNG: () => Buffer.from(call('image.png', { bytes, width: w, height: h })),
    });
    const make2 = (width, height) => make(width, height);
    const size = call('image.size', { bytes }) || { width: 0, height: 0 };
    return make(size.width, size.height);
  },
};

// Saved passwords and passkeys from earlier versions of Drift are locked with the "Drift Safe
// Storage" key in the Mac's keychain. Same key and format here, so they keep opening.
const crypto = require('./crypto');
let vaultKey = null;
const keyFor = async () => {
  if (vaultKey) return vaultKey;
  const { password } = await start('keychain.key', { service: 'Drift Safe Storage', account: 'Drift Key' });
  if (!password) throw new Error('macOS didn’t give access to the key');
  vaultKey = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  return vaultKey;
};
const IV = Buffer.alloc(16, 0x20);
const safeStorage = {
  isAsyncEncryptionAvailable: () => Promise.resolve(true),
  async encryptStringAsync(text) { const c = crypto.createCipheriv('aes-128-cbc', await keyFor(), IV); return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]); },
  async decryptStringAsync(buf) {
    const b = Buffer.from(buf);
    if (b.toString('latin1', 0, 3) !== 'v10') throw new Error('unknown format');
    const d = crypto.createDecipheriv('aes-128-cbc', await keyFor(), IV);
    return { result: Buffer.concat([d.update(b.subarray(3)), d.final()]).toString('utf8'), shouldReEncrypt: false };
  },
};

// Plain requests Drift makes itself (search suggestions, icons, update checks): no cookies.
async function fetchIt(url, { method, headers, body, signal, redirect, max, until } = {}) {
  if (signal && signal.aborted) throw new Error('aborted');
  const go = start('net.get', { url: String(url), method: method || 'GET', headers: headers || {}, body: body === undefined ? '' : String(body), manual: redirect === 'manual', max: max || 64 * 1024 * 1024, until: until || '' });
  const r = await (signal ? Promise.race([go, new Promise((_r, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); })]) : go);
  const bytes = Buffer.from(r.bytes);
  const low = {};
  for (const k of Object.keys(r.headers)) low[k.toLowerCase()] = r.headers[k];
  return {
    ok: r.status >= 200 && r.status < 300, status: r.status, url: r.url, headers: { get: (k) => low[String(k).toLowerCase()] ?? null },
    text: async () => bytes.toString('utf8'), json: async () => JSON.parse(bytes.toString('utf8')), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), bytes,
  };
}
const net = { fetch: fetchIt, isOnline: () => call('net.online', {}) !== false };

// ---------------------------------------------------------------- what the engine asks
const kinds = { camera: 'media', microphone: 'media', location: 'geolocation', clipboard: 'clipboard-read', idleDetection: 'idle-detection' };
on('engine.permissionRequest', ({ tab, request }) => {
  const c = [...byPage.values()].find(x => x.tab === tab && x.tab);
  const answerIt = (allow, remember = true) => call('engine', { op: 'resolvePermission', requestId: request.id, result: allow ? 'allow' : 'deny', remember });
  if (!c || !c.session.askPermission) return answerIt(false, false);
  const asked = request.permissions || [];
  const kind = asked.some(p => p === 'camera' || p === 'microphone') ? 'media' : kinds[asked[0]] || asked[0];
  const mediaTypes = asked.flatMap(p => (p === 'camera' ? ['video'] : p === 'microphone' ? ['audio'] : []));
  c.session.askPermission(c, kind, (allow, remember) => answerIt(!!allow, remember !== false), { requestingUrl: request.origin, mediaTypes });
  return undefined;
});
on('engine.externalApp', ({ tab, request }) => {
  const c = [...byPage.values()].find(x => x.tab === tab && x.tab);
  dialog.showMessageBox((c && windowOf(c)) || [...windows.values()][0], {
    type: 'question', message: request.title || 'Open another app?', detail: request.message || '',
    buttons: request.app ? ['Cancel', 'Open'] : ['OK'], defaultId: request.app ? 1 : 0, cancelId: 0, checkboxLabel: request.remember || '',
  }).then(({ response, checkboxChecked }) => { if (request.id) call('engine', { op: 'resolveExternalApp', requestId: request.id, open: !!request.app && response === 1, remember: checkboxChecked && response === 1 }); });
});
const windowOf = (c) => [...windows.values()].find(w => w.engine === c.window) || null;
// USB, Bluetooth, HID and serial devices: the list fills in while the menu waits a moment.
const choosers = new Map();
on('engine.deviceChooser', ({ tab, chooser }) => {
  if (!chooser.open) { choosers.delete(chooser.id); return; }
  const known = choosers.get(chooser.id);
  if (known) { known.options = chooser.options; return; }
  const state = { options: chooser.options };
  choosers.set(chooser.id, state);
  setTimeout(() => {
    if (!choosers.has(chooser.id)) return;
    let picked = -1;
    const items = [{ label: chooser.title || 'Choose a device:', enabled: false }, { type: 'separator' },
      ...(state.options.length ? state.options.map((o, i) => ({ label: o.name + (o.connected ? ' (connected)' : ''), click: () => { picked = i; } })) : [{ label: chooser.noOptionsText || 'Nothing found', enabled: false }]),
      { type: 'separator' }, { label: 'Cancel' }];
    const c = [...byPage.values()].find(x => x.tab === tab);
    Menu.buildFromTemplate(items).popup({
      window: c && windowOf(c),
      callback: () => {
        choosers.delete(chooser.id);
        if (picked >= 0) call('engine', { op: 'selectDevice', chooserId: chooser.id, index: picked });
        else call('engine', { op: 'deviceChooserAction', chooserId: chooser.id, action: 'cancel' });
      },
    });
  }, 1500);
});
on('engine.confirmCloseWithDownloads', ({ count, request }) => {
  dialog.showMessageBox(null, { message: count === 1 ? 'A download is still running' : `${count} downloads are still running`, detail: 'Quitting now stops it.', buttons: ['Keep Downloading', 'Quit'], defaultId: 0, cancelId: 0 })
    .then(({ response }) => call('engine', { op: 'resolveCloseWithDownloads', request, closeAnyway: response === 1 }));
});

const webContents = { fromFrame: () => null, getAllWebContents: () => [...byPage.values(), ...byUi.values()] };
module.exports = {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, session, shell, clipboard, dialog, net, screen, powerMonitor, systemPreferences,
  desktopCapturer: null, nativeTheme, nativeImage, safeStorage, webContents, components: undefined,
  // Only in this version: the engine's own doors.
  engine: { hooks, TabContents, Session, windows, moveTab, whenRoom, call, start, on, answer, evaluate, op: (op, args) => call('engine', { op, ...args }), oldKey: () => keyFor() },
};
