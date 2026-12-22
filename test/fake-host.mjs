// A stand-in for the Mac side and the engine, so Drift's logic can be tested anywhere, in seconds.
// It runs the finished core.js in an empty JavaScript world, as macOS's own engine does.
import vm from 'node:vm';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

export function startDrift({ state, files = {}, dialogs = [], env = {}, home } = {}) {
  const dir = home || fs.mkdtempSync(path.join(os.tmpdir(), 'drift-test-'));
  const userData = path.join(dir, 'Library', 'Application Support', 'Drift');
  fs.mkdirSync(userData, { recursive: true });
  if (state) fs.writeFileSync(path.join(userData, 'state.json'), JSON.stringify(state));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }

  const D = { dir, userData, logs: [], errors: [], windows: new Map(), views: new Map(), tabs: new Map(), pages: new Map(), clipboard: '', dialogs: [...dialogs], asked: [], menus: [], pick: null, services: [], passwords: [], cookies: [], uboList: null, toasts: [], sent: [], dark: false, battery: false, pageScript: null, holds: new Set(), listens: new Map() /* tab → would it really stop you from closing it? */ };
  let last = 100;
  const timers = new Map();
  const ctx = vm.createContext({});
  const AB = vm.runInContext('ArrayBuffer', ctx);
  const own = (buf) => { const a = new AB(buf.length); new (vm.runInContext('Uint8Array', ctx))(a).set(buf); return a; };
  const bytes = (ab) => Buffer.from(new Uint8Array(ab));
  const into = vm.runInContext('(j) => JSON.parse(j)', ctx);
  const give = (v) => (v === undefined || v === null || typeof v !== 'object' || v instanceof AB ? v : v.__raw ? v.__raw : into(JSON.stringify(v)));
  const tell = (name, payload) => { ctx.__drift_event(name, give(payload || {})); };
  const later = (fn, ms = 0) => setTimeout(fn, ms);
  D.tell = tell;
  D.ask = (name, payload) => ctx.__drift_ask(name, give(payload || {}));

  // ---------------------------------------------------------------- the engine
  const profiles = new Map(); let lastProfile = 0; let lastTab = 0; let lastEngineWindow = 0;
  const engineEvent = (name, e) => tell('engine.' + name, e);
  D.engineEvent = engineEvent;
  const go = (t, url, quiet) => {
    if (!/^(about|chrome-extension):/.test(url)) t.history = [...t.history.slice(0, t.at + 1), url], t.at = t.history.length - 1;
    t.loading = true;
    later(() => {
      if (!D.tabs.has(t.id)) return;
      engineEvent('loading', { tab: t.id, loading: true });
      engineEvent('url', { tab: t.id, url });
      t.url = url;
      later(() => {
        if (!D.tabs.has(t.id)) return;
        t.loading = false;
        if (D.fail && D.fail(url)) { engineEvent('failLoad', { tab: t.id, url, code: -105, description: 'ERR_NAME_NOT_RESOLVED' }); }
        else { t.title = 'Title of ' + url.replace(/^https?:\/\//, '').replace(/\/$/, ''); engineEvent('title', { tab: t.id, title: t.title, url, loading: true }); }
        engineEvent('navigationState', { tab: t.id, canGoBack: t.at > 0, canGoForward: t.at < t.history.length - 1 });
        engineEvent('loading', { tab: t.id, loading: false });
      }, 3);
    });
  };
  const newTab = (url, profile, window) => { const t = { id: ++lastTab, url: '', title: '', profile, window, loading: true, history: [], at: -1, muted: false, zoom: 1, shown: false, discarded: false }; D.tabs.set(t.id, t); return t; };
  D.newTab = newTab;
  const tabOps = {
    info: (t) => ({ url: t.url, title: t.title, loading: t.loading, canGoBack: t.at > 0, canGoForward: false, muted: t.muted, zoomFactor: t.zoom, profile: t.profile, committedUrl: t.url, discarded: t.discarded }),
    loadUrl: (t, a) => { t.discarded = false; go(t, a.url); },
    goBack: (t) => { t.at--; const u = t.history[t.at]; t.history.length = t.at + 1; t.at--; go(t, u); },
    reload: (t) => { t.reloads = (t.reloads || 0) + 1; go(t, t.url); }, reloadIgnoringCache: (t) => go(t, t.url), stop() {}, goForward() {},
    focus: (t) => { D.focused = t.id; later(() => engineEvent('focus', { tab: t.id })); },
    closeNow: (t) => gone(t), close: (t) => gone(t),
    noteShown: (t, a) => { t.shown = a.shown; },
    setMuted: (t, a) => { t.muted = a.muted; engineEvent('audio', { tab: t.id, audible: !!t.audible, muted: t.muted }); },
    setZoom: (t, a) => { t.zoom = a.factor; },
    sleepIfUnused: (t) => { if (D.holds.has(t.id)) return [27]; if (D.listens.has(t.id)) return [13, 101]; t.discarded = true; later(() => engineEvent('discarded', { tab: t.id, discarded: true })); return []; },
    discard: (t) => { t.discarded = true; later(() => engineEvent('discarded', { tab: t.id, discarded: true })); return true; },
    wakeIfSleeping: (t) => { const was = t.discarded; t.discarded = false; return was; },
    popupFeatures: () => ({ width: 500 }), openPopupWindow: (t) => { t.popup = true; return true; },
    callFrame: (t, a) => { (t.answers = t.answers || []).push({ ...a, data: JSON.parse(a.json) }); }, callPage: (t, a) => { (t.answers = t.answers || []).push({ ...a, data: JSON.parse(a.json) }); },
    find: (t, a) => { t.find = a; later(() => engineEvent('findMatches', { tab: t.id, count: 4, active: 1, final: true })); }, stopFinding() {}, executeChromeCommand: (t, a) => { t.command = a.command; return true; },
    exitPictureInPicture() {}, showDevTools: (t) => later(() => engineEvent('devToolsChanged', { tab: t.id, open: true })), closeDevTools() {},
  };
  // When a profile's last tab in a window closes, the engine takes that part of the window apart. Until it has, it takes no new tab there.
  D.busy = new Set();
  const clears = (window, profile) => {
    if ([...D.tabs.values()].some(t => t.window === window && t.profile === profile)) return;
    const key = `${window}/${profile}`;
    D.busy.add(key);
    later(() => { D.busy.delete(key); engineEvent('canTakeTabs', { window }); }, 3);
  };
  const gone = (t) => { D.tabs.delete(t.id); clears(t.window, t.profile); };
  const engine = {
    tab: (a) => { const t = D.tabs.get(a.tab); if (!t) return null; if (!tabOps[a.op]) throw new Error('no tab op ' + a.op); return tabOps[a.op](t, a); },
    window: (a) => {
      if (a.op === 'openTab') { if (D.busy.has(`${a.window}/${a.profile}`)) { D.refused = (D.refused || 0) + 1; return 0; } const t = newTab(a.url, a.profile, a.window); engineEvent('tabInserted', { window: a.window, tab: t.id, opener: 0, disposition: 'background_tab' }); go(t, a.url); return t.id; }
      if (a.op === 'activateTab') { D.active = a.tab; return null; }
      if (a.op === 'adoptTab') { const t = D.tabs.get(a.tab); if (!t) return 0; if (D.busy.has(`${a.window}/${t.profile}`)) return 2; const from = t.window; t.window = a.window; clears(from, t.profile); return 1; }
      if (['close', 'setActedFullScreen', 'setActiveProfile', 'prepareProfile'].includes(a.op)) return null;
      throw new Error('no window op ' + a.op);
    },
    profile: (a) => { if (a.op === 'loadComponentExtension') { D.blockerStarts = (D.blockerStarts || 0) + 1; return 'ublockid'; } if (a.op === 'setFlag') return null; if (a.op === 'info') return { directory: 'x' }; throw new Error('no profile op ' + a.op); },
    engine: (a) => { (D.engineCalls = D.engineCalls || []).push(a); if (a.op === 'setPageScript') D.pageScript = a.script; return null; },
  };
  const engineLater = {
    engine: async (a) => { if (a.op === 'loadProfile') { await new Promise(r => later(r, 2)); if (D.broken && D.broken === a.directory) throw new Error('broken on purpose'); if (!profiles.has(a.directory)) profiles.set(a.directory, ++lastProfile); return { profile: profiles.get(a.directory) }; } throw new Error('no engine request ' + a.op); },
    profile: async (a) => { if (a.op === 'offTheRecord') { profiles.set('otr', ++lastProfile); return { profile: lastProfile }; } if (a.op === 'clearBrowsingData') { D.cleared = a; return {}; } throw new Error('no profile request ' + a.op); },
    tab: async (a) => {
      const t = D.tabs.get(a.tab);
      if (!t) throw new Error('closed');
      if (a.op === 'enterPip') { later(() => engineEvent('pip', { tab: t.id, state: { active: true } })); return { opened: true }; }
      if (a.op !== 'evaluate') throw new Error('no tab request ' + a.op);
      if (t.url.startsWith('chrome-extension:')) { // uBlock's own page
        D.uboCode = a.code;
        const list = D.uboList = D.uboList || { lines: ['about-scheme', 'chrome-scheme'] };
        const ub = { readyToFilter: true, defaultTrustedSiteDirectives: ['about-scheme', 'chrome-scheme'], trustedSites: { toLines: () => list.lines, fromText: (x) => { list.lines = x.split('\n'); list.sets = (list.sets || 0) + 1; } }, saveWhitelist() { list.saved = true; } };
        const chrome = { extension: { getBackgroundPage: () => ({ µBlock: ub }) }, webRequest: { handlerBehaviorChanged: (r) => r() } };
        return new Promise((resolve) => { new Function('post', 'chrome', a.code)((kind, json) => resolve({ json }), chrome); });
      }
      const doc = { querySelectorAll: () => [], createEvent: () => ({ initEvent() {}, returnValue: '', defaultPrevented: false }) };
      return new Promise((resolve) => { new Function('post', 'document', 'navigator', 'dispatchEvent', a.code)((kind, json) => resolve({ json }), doc, {}, (e) => { if (D.listens.get(t.id)) e.returnValue = 'Changes may not be saved'; }); });
    },
  };
  const services = {
    ac_downloads_set_settings: (a) => { D.downloadSettings = a; return {}; }, ac_downloads_list: () => ({ downloads: [] }), ac_downloads_command: () => ({}),
    ac_passwords_list: () => ({ passwords: D.passwords.map(({ origin, username }) => ({ origin, username })) }), ac_passwords_add: (a) => { D.passwords.push(a); return {}; },
    ac_passwords_reveal: (a) => ({ password: (D.passwords.find(p => p.origin === a.origin && p.username === a.username) || {}).password }),
    ac_passwords_remove: (a) => { D.passwords = D.passwords.filter(p => !(p.origin === a.origin && p.username === a.username)); return {}; },
    ac_cookies_import: (a) => { D.cookies.push(...a.cookies); return { imported: a.cookies.length, replaced: 0 }; },
    ac_site_data_clear: () => ({}), ac_site_settings_set: () => ({}), ac_site_settings_reset: () => ({}), ac_extensions_list: () => ({ extensions: [{ id: 'abc', name: 'Reader', version: '1.0', enabled: true, location: 'FROM_STORE' }] }),
  };

  // ---------------------------------------------------------------- the Mac
  const fsErr = (e) => { throw new Error(`${e.code}: ${e.message}`); };
  const F = (fn) => { try { return fn(); } catch (e) { return fsErr(e); } };
  const kind = (s) => (s.isDirectory() ? 'dir' : 'file');
  const dbs = new Map();
  const view = (v) => D.views.get(v);
  const boxAnswer = (a) => {
    D.asked.push(a);
    const next = D.dialogs.shift();
    const r = typeof next === 'function' ? next(a) : next;
    const i = typeof r === 'string' ? a.buttons.findIndex(b => b.startsWith(r)) : r === undefined ? a.cancelId : r;
    return { response: i, checked: a.checked };
  };
  const ops = {
    ...engine,
    'app.info': () => ({ version: '1.0.0', chrome: '159.0.8154.112', pid: 1, argv: ['drift'], env: { DRIFT_TEST_ARC_DIR: path.join(dir, 'no-arc'), ...env }, execPath: '/x/Drift', resources: path.join(root, 'build', 'resources'), bundle: '/x/Drift.app', home: dir, temp: os.tmpdir() + '/', userData, downloads: path.join(dir, 'Downloads'), desktop: dir, macos: 'Version 26.0', test: true }),
    'app.home': () => null, 'notify.allow': () => { D.notify = true; return true; }, 'app.quit': () => { D.quit = true; }, 'app.focus': () => null, 'app.setDefault': (a) => { D.madeDefault = a.scheme; },
    log: (a) => { D.logs.push(`${a.level}: ${a.text}`); if (a.level === 'error') D.errors.push(a.text); },
    'timer.start': (a) => { const f = () => { if (!a.every) timers.delete(a.id); tell('timer', { id: a.id }); }; timers.set(a.id, a.every ? setInterval(f, a.ms) : setTimeout(f, a.ms)); if (a.ms > 60000) timers.get(a.id).unref(); },
    'timer.stop': (a) => { clearTimeout(timers.get(a.id)); clearInterval(timers.get(a.id)); timers.delete(a.id); },
    'fs.exists': (a) => fs.existsSync(a.path), 'fs.stat': (a) => F(() => { const s = fs.statSync(a.path); return { name: path.basename(a.path), kind: kind(s), size: s.size, mtimeMs: s.mtimeMs, mode: s.mode }; }),
    'fs.read': (a) => F(() => own(fs.readFileSync(a.path))), 'fs.readText': (a) => F(() => fs.readFileSync(a.path, 'utf8')),
    'fs.write': (a) => F(() => { fs.writeFileSync(a.path, bytes(a.bytes)); }), 'fs.writeText': (a) => F(() => { fs.writeFileSync(a.path, a.text); }),
    'fs.list': (a) => F(() => fs.readdirSync(a.path, { withFileTypes: true }).map(e => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file', mtimeMs: 0 }))),
    'fs.mkdir': (a) => F(() => { fs.mkdirSync(a.path, { recursive: true }); }), 'fs.mkdtemp': (a) => F(() => fs.mkdtempSync(a.prefix)), 'fs.rename': (a) => F(() => fs.renameSync(a.from, a.to)),
    'fs.copy': (a) => F(() => { fs.cpSync(a.from, a.to, { recursive: true }); }), 'fs.remove': (a) => F(() => { if (a.deep) fs.rmSync(a.path, { recursive: true }); else fs.unlinkSync(a.path); }),
    'crypto.random': (a) => own(nodeCrypto.randomBytes(a.n)), 'crypto.uuid': () => nodeCrypto.randomUUID(), 'crypto.hash': (a) => own(nodeCrypto.createHash(a.alg).update(bytes(a.bytes)).digest()),
    'crypto.pbkdf2': (a) => own(nodeCrypto.pbkdf2Sync(bytes(a.password), bytes(a.salt), a.rounds, a.length, a.digest)),
    'crypto.aesDecrypt': (a) => { const d = nodeCrypto.createDecipheriv(`aes-${a.key.byteLength * 8}-cbc`, bytes(a.key), bytes(a.iv)); return own(Buffer.concat([d.update(bytes(a.bytes)), d.final()])); },
    'crypto.aesEncrypt': (a) => { const d = nodeCrypto.createCipheriv(`aes-${a.key.byteLength * 8}-cbc`, bytes(a.key), bytes(a.iv)); return own(Buffer.concat([d.update(bytes(a.bytes)), d.final()])); },
    'crypto.ecNew': () => { const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); const j = publicKey.export({ format: 'jwk' }); const o = into('{}'); o.pkcs8 = own(privateKey.export({ format: 'der', type: 'pkcs8' })); o.spki = own(publicKey.export({ format: 'der', type: 'spki' })); o.x = own(Buffer.from(j.x, 'base64url')); o.y = own(Buffer.from(j.y, 'base64url')); return { __raw: o }; },
    'crypto.ecSign': (a) => own(nodeCrypto.sign('sha256', bytes(a.bytes), nodeCrypto.createPrivateKey({ key: bytes(a.pkcs8), format: 'der', type: 'pkcs8' }))),
    'sql.open': (a) => { dbs.set(++last, new DatabaseSync(a.path)); return last; }, 'sql.close': (a) => { dbs.get(a.db).close(); },
    'sql.all': (a) => { const st = dbs.get(a.db).prepare(a.sql); st.setReadBigInts(true); const rows = st.all(...a.params.map(p => (p && p.big ? BigInt(p.big) : p))); const names = rows[0] ? Object.keys(rows[0]) : []; const o = into('{"rows":[]}'); o.names = give(names); for (const r of rows) { const row = into('[]'); for (const n of names) row.push(typeof r[n] === 'bigint' ? give({ big: String(r[n]) }) : r[n] instanceof Uint8Array ? own(Buffer.from(r[n])) : r[n]); o.rows.push(row); } return { __raw: o }; },
    'clipboard.read': () => D.clipboard, 'clipboard.write': (a) => { D.clipboard = a.text; }, 'shell.open': (a) => { D.opened = a.url; }, 'shell.openPath': (a) => { D.openedPath = a.path; return ''; }, 'shell.reveal': (a) => { D.revealed = a.path; },
    'screen.cursor': () => D.cursor || { x: 900, y: 500 }, 'screen.all': () => [{ bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 }, scaleFactor: 2 }],
    'theme.dark': () => D.dark, 'power.battery': () => D.battery, 'touchid.can': () => false, 'net.online': () => false,
    'image.size': () => ({ width: 32, height: 32 }), 'image.png': () => own(Buffer.from('89504e470d0a1a0a00', 'hex')),
    'dialog.boxNow': (a) => boxAnswer(a),
    'menu.set': (a) => { D.bar = a.items; },
    'win.new': (a) => { const w = { id: ++last, engine: ++lastEngineWindow, args: a, visible: false, full: false, zoomed: false, x: a.x ?? 50, y: a.y ?? 60, width: a.width, height: a.height, order: [], buttons: true }; D.windows.set(w.id, w); return { win: w.id, engine: w.engine }; },
    'win.holder': () => { D.holders = (D.holders || 0) + 1; return ++lastEngineWindow; }, 'win.ui': (a) => { D.windows.get(a.win).ui = a.view; }, 'win.info': (a) => { const w = D.windows.get(a.win); return { x: w.x, y: w.y, width: w.width, height: w.height, normal: { x: w.x, y: w.y, width: w.width, height: w.height }, full: w.full, minimized: false, zoomed: w.zoomed, visible: w.visible, number: w.id }; },
    'win.show': (a) => { const w = D.windows.get(a.win); w.visible = true; later(() => tell('win', { win: a.win, name: 'focus' })); }, 'win.hide': (a) => { D.windows.get(a.win).visible = false; }, 'win.focus': (a) => { later(() => tell('win', { win: a.win, name: 'focus' })); },
    'win.close': (a) => { later(() => { if (D.ask('win.close', { win: a.win })) { tell('win', { win: a.win, name: 'closed' }); D.windows.delete(a.win); } }); },
    'win.closeOther': () => false, 'win.destroy': (a) => { tell('win', { win: a.win, name: 'closed' }); D.windows.delete(a.win); },
    'win.full': (a) => { const w = D.windows.get(a.win); w.full = a.on; later(() => tell('win', { win: a.win, name: a.on ? 'enter-full-screen' : 'leave-full-screen' })); },
    'win.zoom': (a) => { D.windows.get(a.win).zoomed = !D.windows.get(a.win).zoomed; }, 'win.minimize': () => {}, 'win.restore': () => {}, 'win.vibrancy': (a) => { D.windows.get(a.win).vibrancy = a.on; }, 'win.color': (a) => { D.windows.get(a.win).color = a.color; }, 'win.buttons': (a) => { D.windows.get(a.win).buttons = a.on; }, 'win.edge': (a) => { D.windows.get(a.win).edge = a.on; },
    'ui.new': () => { D.views.set(++last, { id: last, kind: 'ui', sent: [] }); return last; },
    'ui.load': (a) => { const v = view(a.view); v.path = a.path; later(() => { if (D.views.has(a.view)) tell('ui.loaded', { view: a.view }); }, 2); },
    'ui.send': (a) => { const v = view(a.view); const m = { channel: a.channel, data: JSON.parse(a.json) }; v.sent.push(m); if (a.channel === 'toast') D.toasts.push(m.data.text); if (a.channel === 'state') later(() => D.report(a.view)); },
    'ui.reply': (a) => { const r = replies.get(a.reply); replies.delete(a.reply); r(JSON.parse(a.json)); },
    'page.new': () => { D.views.set(++last, { id: last, kind: 'page' }); return last; }, 'page.attach': (a) => { view(a.page).tab = a.tab; }, 'page.cover': (a) => { view(a.page).cover = a.path ? a : null; }, 'page.devtools': (a) => { view(a.page).devtools = a.open; },
    'view.frame': (a) => { Object.assign(view(a.view), { frame: [a.x, a.y, a.width, a.height] }); }, 'view.radius': (a) => { view(a.view).radius = a.radius; }, 'view.color': (a) => { view(a.view).color = a.color; },
    'view.add': (a) => { const w = D.windows.get(a.win); w.order = [...w.order.filter(x => x !== a.view), a.view]; view(a.view).win = a.win; }, 'view.remove': (a) => { for (const w of D.windows.values()) w.order = w.order.filter(x => x !== a.view); view(a.view).win = 0; },
    'view.focus': (a) => { D.focusedView = a.view; }, 'view.destroy': (a) => { for (const w of D.windows.values()) w.order = w.order.filter(x => x !== a.view); D.views.delete(a.view); },
    'web.new': (a) => { view(a.page).web = { store: a.store }; }, 'web.close': (a) => { view(a.page).web = null; }, 'web.load': (a) => { view(a.page).web.url = a.url; later(() => { for (const [name, more] of [['loading', { loading: true }], ['url', { url: a.url }], ['title', { title: 'Safari: ' + a.url }], ['loading', { loading: false }]]) tell('web', { page: a.page, name, ...more }); }, 2); },
    'web.do': (a) => { view(a.page).web.did = a.op; }, 'web.mute': (a) => { view(a.page).web.muted = a.muted; }, 'web.zoom': (a) => { view(a.page).web.zoom = a.factor; }, 'web.find': () => {}, 'web.inspect': () => {}, 'web.sleep': () => true, 'web.wake': () => {},
    'tab.password': (a) => { D.passwordAnswer = a; return true; },
  };
  const starts = {
    ...engineLater,
    service: async (a) => { D.services.push(a); if (!services[a.name]) throw new Error('no service ' + a.name); return JSON.stringify(services[a.name](JSON.parse(a.json))); },
    'dialog.box': async (a) => boxAnswer(a), 'dialog.open': async () => ({ paths: D.pickPaths || [] }), 'dialog.save': async (a) => ({ path: D.savePath || '' }),
    'menu.popup': async (a) => { D.menus.push(a.items); const want = D.pick; D.pick = null; const flat = (l) => l.flatMap(i => [i, ...(i.submenu ? flat(i.submenu) : [])]); const it = want && flat(a.items).find(i => i.label.startsWith(want)); return { id: it ? it.id : 0 }; },
    'keychain.key': async () => ({ password: 'cloud-test' }), 'touchid.ask': async () => null, 'net.get': async (a) => { if (D.web && D.web[a.url]) { const o = into('{}'); o.status = 200; o.url = a.url; o.headers = into('{}'); o.bytes = own(Buffer.from(D.web[a.url])); return { __raw: o }; } throw new Error('offline'); },
    'proc.run': async (a) => { (D.ran = D.ran || []).push(a); return { code: 1, out: '', err: 'not here' }; }, 'web.eval': async () => null, 'web.float': async () => true, 'web.clear': async () => null, 'web.clearSite': async (a) => { D.webCleared = a.site; return { count: 1 }; }, 'ui.eval': async () => null,
  };
  const replies = new Map(); let lastReply = 0;
  const plain = (args) => args; // ArrayBuffers and all: the fake reads them directly
  const host = vm.runInContext('({})', ctx);
  const VmError = vm.runInContext('Error', ctx);
  host.call = (op, args) => { if (!ops[op]) { D.errors.push('no such call: ' + op); throw new VmError('no such call: ' + op); } try { return give(ops[op](plain(args))); } catch (e) { if (!/^E[A-Z]+:/.test(e.message)) D.errors.push(`${op} ${JSON.stringify(args).slice(0, 200)}: ${e.message}`); throw new VmError(e.message); } };
  host.start = (op, args, cb) => { const f = starts[op]; if (!f) { D.errors.push('no such request: ' + op); cb('no such request: ' + op, null); return; } Promise.resolve().then(() => f(plain(args))).then(v => cb(null, give(v)), e => cb(e.message, null)); };
  ctx.__host = host;

  // The sidebar's part: it says where pages go each time it's told about a change.
  D.report = (v) => {
    const w = [...D.windows.values()].find(x => x.ui === v);
    if (!w || !D.t) return;
    const st = D.t.store().state; const sp = st.spaces.find(x => x.id === st.activeSpaceId);
    const side = st.settings.sidebarVisible === false ? 0 : st.settings.sidebarWidth || 260;
    const gap = side ? 8 : 0; const W = w.width - side - gap; const r = side ? 10 : 0;
    const panes = !sp.activeTabId ? [] : sp.split ? [{ x: side, y: gap, width: W / 2, height: w.height - gap * 2, radius: r }, { x: side + W / 2, y: gap, width: W / 2, height: w.height - gap * 2, radius: r }] : [{ x: side, y: gap, width: W, height: w.height - gap * 2, radius: r }];
    tell('ui.message', { view: v, channel: 'layout', payload: panes });
  };
  D.act = (action) => { const w = [...D.windows.values()][0]; tell('ui.message', { view: w.ui, channel: 'action', payload: action }); };
  D.query = (channel, payload, v) => new Promise((resolve) => { const w = [...D.windows.values()][0]; replies.set(++lastReply, resolve); tell('ui.invoke', { view: v || w.ui, channel, payload, reply: lastReply }); });

  vm.runInContext(fs.readFileSync(path.join(root, 'build', 'resources', 'core.js'), 'utf8'), ctx, { filename: 'core.js' });
  D.t = ctx.__driftTest;
  D.wait = async (what, ms = 4000) => { const t0 = Date.now(); for (;;) { let v; try { v = what(); } catch { v = false; } if (v) return v; if (Date.now() - t0 > ms) throw new Error('waited too long for ' + what); await new Promise(r => setTimeout(r, 5)); } };
  D.settle = (ms = 60) => new Promise(r => setTimeout(r, ms));
  D.stop = () => { for (const t of timers.values()) { clearTimeout(t); clearInterval(t); } };
  return D;
}
