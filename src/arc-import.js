'use strict';
// Everything Drift can bring over from Arc, read straight from Arc's files on this Mac:
//   • StorableSidebar.json  → spaces (name, icon, colour, profile), pinned tabs, folders,
//                             unpinned tabs and favorites
//   • User Data/<profile>/History      → browsing history
//   • User Data/<profile>/Bookmarks    → bookmarks
//   • User Data/<profile>/Cookies      → logins (needs the "Arc Safe Storage" keychain key)
//   • User Data/<profile>/Login Data   → saved passwords (same key)
// Arc's local files stay on disk, but import before Arc stops working to be safe.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const testing = !!(globalThis.__driftInfo && globalThis.__driftInfo.test);

// ---------------------------------------------------------------------------
// Locating Arc
function candidatePaths() {
  const out = [];
  if (process.env.DRIFT_TEST_ARC_DIR) return [path.join(process.env.DRIFT_TEST_ARC_DIR, 'StorableSidebar.json')];
  if (testing) return []; // a test never looks at the real Arc on this Mac
  if (process.platform === 'darwin') {
    out.push(path.join(os.homedir(), 'Library', 'Application Support', 'Arc', 'StorableSidebar.json'));
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const pk = path.join(local, 'Packages');
    try {
      for (const name of fs.readdirSync(pk)) {
        if (name.startsWith('TheBrowserCompany.Arc')) {
          out.push(path.join(pk, name, 'LocalCache', 'Local', 'Arc', 'StorableSidebar.json'));
        }
      }
    } catch { /* no packages folder */ }
  }
  return out;
}

function findArcSidebarFile() {
  const there = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const own = candidatePaths().find(there);
  if (own || testing || process.env.DRIFT_TEST_ARC_DIR || process.platform !== 'darwin') return own || null;
  // Arc's folder is gone: use a backup copy of it on the Desktop, if there is one.
  const desk = path.join(os.homedir(), 'Desktop', 'Arc-backup');
  return [desk, path.join(desk, 'Arc')].map(d => path.join(d, 'StorableSidebar.json')).find(there) || null;
}

const userDataDir = (sidebarFile) => path.join(path.dirname(sidebarFile), 'User Data');

// Chromium profile folders are usually "Default" and "Profile N", but any folder with a
// Preferences file is a profile. Guest/System profiles are skipped.
function listProfiles(sidebarFile) {
  const root = userDataDir(sidebarFile);
  try {
    return fs.readdirSync(root)
      .filter(n => !/^(System Profile|Guest Profile)$/.test(n))
      .filter(n => n === 'Default' || /^Profile \d+$/.test(n) || fs.existsSync(path.join(root, n, 'Preferences')))
      .filter(n => { try { return fs.statSync(path.join(root, n)).isDirectory(); } catch { return false; } })
      .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
  } catch { return []; }
}

// Is Arc open right now? Its databases are read more completely when it isn't.
function isArcRunning() {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') return resolve(false);
    execFile('/usr/bin/pgrep', ['-x', 'Arc'], (err, out) => resolve(!err && String(out).trim().length > 0));
  });
}

// Arc's built-in (non-emoji) space icons are symbol names; map the common ones to emoji.
const ICON_WORDS = [
  ['bookmark', '🔖'], ['planet', '🪐'], ['location', '📍'], ['globe', '🌐'], ['creditcard', '💳'], ['paperplane', '📨'],
  ['graduationcap', '🎓'], ['gamecontroller', '🎮'], ['theatermask', '🎭'], ['sparkle', '✨'],
  ['star', '⭐️'], ['heart', '❤️'], ['briefcase', '💼'], ['bag', '💼'], ['house', '🏠'], ['home', '🏠'],
  ['book', '📚'], ['graduation', '🎓'], ['school', '🎓'], ['bolt', '⚡️'], ['flame', '🔥'], ['fire', '🔥'],
  ['leaf', '🌿'], ['tree', '🌳'], ['moon', '🌙'], ['sun', '☀️'], ['globe', '🌐'], ['cart', '🛒'],
  ['music', '🎵'], ['note', '🎵'], ['headphone', '🎧'], ['game', '🎮'], ['paint', '🎨'], ['palette', '🎨'],
  ['brush', '🎨'], ['camera', '📷'], ['photo', '🖼️'], ['airplane', '✈️'], ['plane', '✈️'], ['car', '🚗'],
  ['hammer', '🛠️'], ['wrench', '🛠️'], ['tool', '🛠️'], ['terminal', '💻'], ['code', '💻'], ['laptop', '💻'],
  ['desktop', '🖥️'], ['chart', '📈'], ['graph', '📈'], ['dollar', '💲'], ['money', '💰'], ['bank', '🏦'],
  ['person', '👤'], ['people', '👥'], ['cloud', '☁️'], ['tag', '🏷️'], ['flag', '🚩'], ['bell', '🔔'],
  ['envelope', '✉️'], ['mail', '✉️'], ['calendar', '📅'], ['lightbulb', '💡'], ['bulb', '💡'],
  ['sparkle', '✨'], ['puzzle', '🧩'], ['gift', '🎁'], ['film', '🎬'], ['tv', '📺'], ['video', '🎬'],
  ['paw', '🐾'], ['cup', '☕️'], ['coffee', '☕️'], ['fork', '🍴'], ['food', '🍴'], ['run', '🏃'],
  ['dumbbell', '🏋️'], ['bicycle', '🚲'], ['map', '🗺️'], ['pin', '📍'], ['lock', '🔒'], ['shield', '🛡️'],
  ['folder', '📁'], ['doc', '📄'], ['pencil', '✏️'], ['atom', '⚛️'], ['flask', '🧪'], ['cross', '➕'],
  ['circle', '⚪️'], ['square', '⬜️'], ['triangle', '🔺'], ['diamond', '🔷'], ['crown', '👑'], ['rocket', '🚀'],
  ['cat', '🐱'], ['dog', '🐶'], ['fish', '🐟'], ['bird', '🐦'], ['hare', '🐇'], ['tortoise', '🐢'], ['ant', '🐜'],
  ['ladybug', '🐞'], ['bug', '🐞'], ['apple', '🍎'], ['carrot', '🥕'], ['drop', '💧'], ['snowflake', '❄️'],
  ['umbrella', '☂️'], ['mountain', '⛰️'], ['wave', '🌊'], ['key', '🔑'], ['trophy', '🏆'], ['medal', '🏅'],
  ['brain', '🧠'], ['stethoscope', '🩺'], ['pill', '💊'], ['cross', '➕'], ['basketball', '🏀'], ['football', '🏈'],
  ['soccer', '⚽️'], ['tennis', '🎾'], ['baseball', '⚾️'], ['guitar', '🎸'], ['piano', '🎹'], ['mic', '🎤'],
  ['newspaper', '📰'], ['building', '🏢'], ['storefront', '🏪'], ['phone', '📱'], ['gear', '⚙️'],
  ['scissors', '✂️'], ['paperclip', '📎'], ['archive', '🗄️'], ['tray', '📥'], ['bubble', '💬'], ['message', '💬'],
  ['ticket', '🎟️'], ['eye', '👁️'], ['smiley', '🙂'], ['face', '🙂'], ['hand', '✋'], ['figure', '🧍'],
  ['cube', '🧊'], ['shippingbox', '📦'], ['box', '📦'], ['battery', '🔋'], ['wifi', '📶'], ['link', '🔗'],
];
// Names look like SF Symbols ("graduationcap.fill", "gamecontroller") or Arc's own ("planet").
// Each word must start a part of the name, so "location" doesn't turn into a cat.
function iconFromName(name) {
  const parts = String(name || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (!parts.length) return null;
  const hit = ICON_WORDS.find(([w]) => parts.some(p => p.startsWith(w)));
  return hit ? hit[1] : null;
}

// ---------------------------------------------------------------------------
// Sidebar
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

// Arc stores several lists as flat arrays that alternate [marker, id, marker, id...]
function pairs(arr) {
  const out = [];
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < arr.length - 1; i++) {
    if (isObj(arr[i]) && typeof arr[i + 1] === 'string') out.push([Object.keys(arr[i])[0], arr[i + 1], arr[i]]);
  }
  return out;
}

// Finds the first value stored under `key` anywhere inside `obj`.
function deepFind(obj, key, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const v of Object.values(obj)) {
    const r = deepFind(v, key, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

function profileOf(marker) {
  const dir = deepFind(marker, 'directoryBasename');
  return typeof dir === 'string' && dir ? dir : 'Default';
}

// Arc colours are {red, green, blue, alpha} floats in extended sRGB (can stray outside 0–1).
const isColor = (o) => o && typeof o.red === 'number' && typeof o.green === 'number' && typeof o.blue === 'number';
function hexOf(o) {
  if (!isColor(o)) return null;
  const to = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  const a = typeof o.alpha === 'number' ? o.alpha : 1;
  return `#${to(o.red)}${to(o.green)}${to(o.blue)}${a < 0.999 ? to(a) : ''}`;
}

// The colour exactly as Arc stored it. Mac screens show more colours than the usual web range,
// and Arc saves those as numbers below 0 or above 1; written as a hex code they'd be cut down.
function exactOf(o) {
  if (!isColor(o)) return null;
  const v = [o.red, o.green, o.blue];
  if (v.every(x => x >= -0.002 && x <= 1.002)) return hexOf({ ...o, alpha: 1 });
  return `color(srgb ${v.map(x => +x.toFixed(4)).join(' ')})`;
}

// The space's accent: the palette's mid tone, as Arc uses for highlights.
function colorOf(space) {
  const theme = space?.customInfo?.windowTheme;
  if (!theme) return null;
  let c = hexOf(deepFind(theme, 'midTone')) || hexOf(deepFind(theme, 'primaryColor'));
  if (!c) {
    const stack = [theme];
    while (stack.length && !c) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      c = hexOf(o);
      if (!c) stack.push(...Object.values(o));
    }
  }
  return c ? c.slice(0, 7) : null;
}

// The whole Arc theme: the two gradient colours, the overlay colour, whether text sits dark
// or light on it, grain, and Arc's own light/dark text colours.
function themeOf(space) {
  const wt = space?.customInfo?.windowTheme;
  if (!isObj(wt)) return null;
  let g = deepFind(wt, 'blendedGradient');
  if (isObj(g) && isObj(g._0)) g = g._0;
  const base = (Array.isArray(g?.baseColors) ? g.baseColors : []).map(exactOf).filter(Boolean);
  const overlay = (Array.isArray(g?.overlayColors) ? g.overlayColors : []).filter(c => isColor(c) && c.alpha !== 0).map(exactOf)[0] || null;
  const mid = colorOf(space);
  if (!base.length && mid) base.push(mid);
  if (!base.length) return null;
  const mod = isObj(g?.modifiers) ? g.modifiers : {};
  const sem = deepFind(wt, 'appearanceBased');
  const pal = (k) => {
    const o = isObj(sem) && isObj(sem[k]) ? sem[k] : {};
    return { title: hexOf(o.title)?.slice(0, 7) || null, background: hexOf(o.background)?.slice(0, 7) || null };
  };
  const look = deepFind(wt, 'contentOverBackgroundAppearance');
  const num = (v, d) => (typeof v === 'number' && isFinite(v) ? Math.max(0, Math.min(1, v)) : d);
  return {
    base: base.slice(0, 2),
    overlay,
    appearance: look === 'dark' ? 'dark' : 'light',
    intensity: num(mod.intensityFactor, 1),
    noise: num(mod.noiseFactor, 0),
    light: pal('light'),
    dark: pal('dark'),
  };
}

// Arc's default (untinted) spaces are a soft grey.
const ARC_PLAIN = '#9b9ba3';

// Arc keeps the sidebar twice: `sidebar.containers` (this Mac's copy) and `sidebarSyncState`
// (the copy it syncs). They normally match; this Mac's copy wins, the synced one is the fallback.
function sidebarSource(json) {
  const containers = json?.sidebar?.containers;
  const c = Array.isArray(containers) ? containers.find(x => isObj(x) && Array.isArray(x.spaces) && Array.isArray(x.items)) : null;
  if (c && c.spaces.some(isObj)) return { spaces: c.spaces, items: c.items, topApps: c.topAppsContainerIDs };
  const ss = json?.sidebarSyncState;
  const unwrap = (list) => (Array.isArray(list) ? list.filter(isObj).map(x => (isObj(x.value) ? x.value : x)) : []);
  if (ss && Array.isArray(ss.spaceModels)) {
    const order = ss.container?.value?.orderedSpaceIDs;
    let spaces = unwrap(ss.spaceModels);
    if (Array.isArray(order)) spaces = [...spaces].sort((a, b) => ((order.indexOf(a.id) + 1) || 1e9) - ((order.indexOf(b.id) + 1) || 1e9));
    return { spaces, items: unwrap(ss.items), topApps: ss.container?.value?.topAppsContainerIDs };
  }
  if (!Array.isArray(containers)) throw new Error("This doesn't look like Arc's sidebar file.");
  throw new Error('No spaces found in the Arc sidebar file.');
}

const machineOf = (marker) => { const m = deepFind(marker, 'machineID'); return typeof m === 'string' && m ? m : null; };

// opts.machineId: this Mac's hardware UUID, when known. Arc Sync also stores the favorites of
// every other Mac you've used Arc on (their profiles are called "Profile 1", "Profile 2"… too),
// so only the favorites that belong to this Mac are imported.
function parseArcSidebar(json, opts = {}) {
  const src = sidebarSource(json);

  const items = new Map();
  for (const it of src.items) if (isObj(it) && it.id) items.set(it.id, it);

  const childIds = (pid) => {
    const parent = items.get(pid);
    if (parent && Array.isArray(parent.childrenIds) && parent.childrenIds.length) return parent.childrenIds;
    return [...items.values()].filter(i => i.parentID === pid).map(i => i.id);
  };

  const convert = (id, depth = 0) => {
    const it = items.get(id);
    if (!it || depth > 12) return [];
    const tab = it.data?.tab;
    if (tab && tab.savedURL) {
      return [{ type: 'tab', url: tab.savedURL, title: it.title || tab.savedTitle || tab.savedURL, customTitle: it.title || undefined }];
    }
    if (tab || it.data?.itemContainer) return [];
    const kids = childIds(id).flatMap(cid => convert(cid, depth + 1));
    // Named folders are kept even when empty, as Arc shows them.
    if (it.title && !it.data?.splitView && !it.data?.easel) return [{ type: 'folder', title: it.title, open: false, children: kids }];
    return kids; // untitled groups (split views, easels) are flattened
  };

  const local = new Set();
  const spaces = [];
  let n = 1;
  for (const sp of src.spaces) {
    if (!isObj(sp)) continue;
    const ids = pairs(sp.newContainerIDs || sp.containerIDs);
    const pinnedId = ids.find(([k]) => k === 'pinned')?.[1];
    const unpinnedId = ids.find(([k]) => k === 'unpinned')?.[1];
    const it = sp.customInfo?.iconType || {};
    const emoji = typeof it.emoji_v2 === 'string' ? it.emoji_v2 : typeof it.emoji === 'string' ? it.emoji : null;
    const named = typeof it.icon === 'string' ? it.icon : (isObj(it.icon) ? Object.keys(it.icon)[0] : null);
    const mid = machineOf(sp.profile);
    if (mid) local.add(mid);
    spaces.push({
      arcId: sp.id || null,
      name: String(sp.title || `Space ${n++}`).trim() || `Space ${n++}`,
      icon: emoji || iconFromName(named),
      color: colorOf(sp) || ARC_PLAIN,
      theme: themeOf(sp),
      profile: profileOf(sp.profile),
      pinned: pinnedId ? childIds(pinnedId).flatMap(id => convert(id)) : [],
      today: unpinnedId ? childIds(unpinnedId).flatMap(id => convert(id)).filter(x => x.type === 'tab') : [],
    });
  }

  // Favorites are kept per profile in Arc. Skip other Macs' sets: those profiles live there.
  const markers = pairs(src.topApps);
  const known = new Set(markers.map(([, , m]) => machineOf(m)).filter(Boolean));
  if (opts.machineId && known.has(opts.machineId)) local.add(opts.machineId);
  const favorites = {};
  const otherFavorites = {}; // profile → URLs of another Mac's favorites (to tidy up older imports)
  let skipped = 0;
  const flat = (list) => list.flatMap(x => x.type === 'folder' ? flat(x.children) : [x]);
  for (const [, id, marker] of markers) {
    const list = flat(childIds(id).flatMap(cid => convert(cid)));
    const mid = machineOf(marker);
    if (mid && local.size && !local.has(mid)) {
      skipped += list.length;
      const prof = profileOf(marker);
      otherFavorites[prof] = [...(otherFavorites[prof] || []), ...list.map(f => f.url)];
      continue;
    }
    const prof = profileOf(marker);
    if (list.length) favorites[prof] = [...(favorites[prof] || []), ...list];
  }
  for (const prof of Object.keys(favorites)) {
    const seen = new Set();
    favorites[prof] = favorites[prof].filter(f => !seen.has(f.url) && seen.add(f.url));
  }

  return { spaces, favorites, otherFavorites, skippedFavorites: skipped };
}

function importArcFile(file, opts = {}) {
  return parseArcSidebar(JSON.parse(fs.readFileSync(file, 'utf8')), opts);
}

// This Mac's hardware UUID, which Arc uses to tell your Macs apart. null if it can't be read.
function machineId() {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') return resolve(null);
    execFile('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 3000 }, (err, out) => {
      const m = !err && /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]+)"/.exec(String(out));
      resolve(m ? m[1].toUpperCase() : null);
    });
  });
}

// ---------------------------------------------------------------------------
// SQLite helpers (Node's built-in driver). Files are copied first: Arc may have them open.
function withDbCopy(src, fn) {
  if (!fs.existsSync(src)) return null;
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return null; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-arc-'));
  const dst = path.join(tmp, 'db.sqlite');
  let db;
  try {
    fs.copyFileSync(src, dst);
    for (const ext of ['-wal', '-journal', '-shm']) if (fs.existsSync(src + ext)) fs.copyFileSync(src + ext, dst + ext);
    // Opened read-write: it's our private copy, and SQLite needs to write its shared-memory
    // file to replay the WAL that a running Arc may not have checkpointed yet.
    db = new DatabaseSync(dst);
    return fn(db);
  } finally {
    try { db && db.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const big = (v) => (typeof v === 'bigint' ? v : BigInt(v || 0));
// Chromium time = microseconds since 1601-01-01
const chromeToUnixMs = (v) => Number(big(v) / 1000n) - 11644473600000;

// ---------------------------------------------------------------------------
// History
function importArcHistory(sidebarFile, limit = 8000) {
  const out = [];
  for (const p of listProfiles(sidebarFile)) {
    try {
      withDbCopy(path.join(userDataDir(sidebarFile), p, 'History'), (db) => {
        const st = db.prepare('SELECT url, title, visit_count AS visits, last_visit_time AS t FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ?');
        st.setReadBigInts(true);
        for (const r of st.all(limit)) {
          if (!/^https?:/i.test(r.url)) continue;
          const last = chromeToUnixMs(r.t);
          out.push({ url: r.url, title: r.title || '', visits: Number(r.visits) || 1, last: last > 0 ? last : Date.now() });
        }
      });
    } catch (e) { console.error('Arc history read failed for', p, e.message); }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bookmarks
function importArcBookmarks(sidebarFile, profile) {
  const file = path.join(userDataDir(sidebarFile), profile, 'Bookmarks');
  let json;
  try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const conv = (node, depth = 0) => {
    if (!node || depth > 15) return null;
    if (node.type === 'url' && node.url) return { type: 'tab', url: node.url, title: node.name || node.url };
    if (node.type === 'folder') {
      const kids = (node.children || []).map(c => conv(c, depth + 1)).filter(Boolean);
      return kids.length ? { type: 'folder', title: node.name || 'Folder', open: false, children: kids } : null;
    }
    return null;
  };
  const roots = json.roots || {};
  return ['bookmark_bar', 'other', 'synced'].map(k => conv(roots[k])).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Logins and passwords. Arc encrypts them with a key kept in the macOS keychain under
// "Arc Safe Storage". Reading it makes macOS ask you for permission.
function getArcKey() {
  return new Promise((resolve, reject) => {
    const derive = (pw) => crypto.pbkdf2Sync(pw, 'saltysalt', 1003, 16, 'sha1');
    if (process.env.DRIFT_TEST_ARC_KEYCHAIN_PASSWORD) return resolve(derive(process.env.DRIFT_TEST_ARC_KEYCHAIN_PASSWORD));
    if (testing) return reject(new Error('not in a test'));
    if (process.platform !== 'darwin') return reject(new Error('Importing logins is only supported on macOS.'));
    execFile('/usr/bin/security', ['find-generic-password', '-w', '-s', 'Arc Safe Storage'], { timeout: 180000 }, (err, stdout) => {
      if (err) return reject(new Error('macOS did not give Drift access to Arc’s keychain item, so logins and passwords were skipped.'));
      const pw = String(stdout).trim();
      if (!pw) return reject(new Error('Arc’s keychain item was empty.'));
      resolve(derive(pw));
    });
  });
}

function decrypt(buf, key, hostKey) {
  if (!buf || !buf.length) return '';
  const b = Buffer.from(buf);
  const prefix = b.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') return b.toString('utf8'); // stored unencrypted
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  let out = Buffer.concat([d.update(b.subarray(3)), d.final()]);
  // Newer Chromium prefixes cookie values with SHA-256(host) to bind them to their domain.
  if (hostKey !== undefined && out.length >= 32) {
    const h = crypto.createHash('sha256').update(hostKey).digest();
    if (out.subarray(0, 32).equals(h)) out = out.subarray(32);
  }
  return out.toString('utf8');
}

const SAMESITE = { '-1': 'unspecified', 0: 'no_restriction', 1: 'lax', 2: 'strict' };

function importArcCookies(sidebarFile, profile, key) {
  const dir = path.join(userDataDir(sidebarFile), profile);
  const file = [path.join(dir, 'Cookies'), path.join(dir, 'Network', 'Cookies')].find(f => fs.existsSync(f));
  return file ? cookiesFrom(file, key) : [];
}
// Every cookie in a Chromium cookie database, unlocked with `key`.
function cookiesFrom(file, key) {
  const nowS = Date.now() / 1000;
  return withDbCopy(file, (db) => {
    const st = db.prepare('SELECT * FROM cookies');
    st.setReadBigInts(true);
    const out = [];
    for (const r of st.all()) {
      try {
        if (r.top_frame_site_key) continue; // partitioned cookies can't be recreated here
        const host = String(r.host_key || '');
        if (!host) continue;
        const value = r.value ? String(r.value) : decrypt(r.encrypted_value, key, host);
        if (!value) continue;
        const persistent = r.is_persistent !== undefined ? Number(r.is_persistent) === 1 : Number(r.has_expires) === 1;
        const exp = persistent ? Number(big(r.expires_utc) / 1000000n) - 11644473600 : 0;
        if (persistent && exp < nowS) continue;
        const secure = Number(r.is_secure) === 1;
        const c = {
          url: `${secure ? 'https' : 'http'}://${host.replace(/^\./, '')}${r.path || '/'}`,
          name: String(r.name),
          value,
          path: r.path || '/',
          secure,
          httpOnly: Number(r.is_httponly) === 1,
          sameSite: SAMESITE[String(Number(r.samesite))] || 'unspecified',
        };
        if (host.startsWith('.')) c.domain = host;
        if (persistent) c.expirationDate = exp;
        const written = chromeToUnixMs(r.last_update_utc || r.creation_utc);
        if (written > 0) c.created = written;
        out.push(c);
      } catch { /* skip a cookie we can't read */ }
    }
    return out;
  }) || [];
}

function originFromUrl(u) {
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : ''; } catch { return ''; }
}

function importArcPasswords(sidebarFile, profile, key) {
  const dir = path.join(userDataDir(sidebarFile), profile);
  const out = [];
  for (const name of ['Login Data', 'Login Data For Account']) {
    try {
      withDbCopy(path.join(dir, name), (db) => {
        const rows = db.prepare('SELECT origin_url, signon_realm, username_value, password_value, blacklisted_by_user FROM logins').all();
        for (const r of rows) {
          if (Number(r.blacklisted_by_user) === 1) continue;
          const origin = originFromUrl(r.origin_url) || originFromUrl(r.signon_realm);
          if (!origin) continue;
          let password = '';
          try { password = decrypt(r.password_value, key); } catch { continue; }
          if (!password) continue;
          out.push({ origin, username: String(r.username_value || ''), password });
        }
      });
    } catch (e) { console.error('Arc password read failed for', profile, name, e.message); }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Favicons, from each profile's Chromium "Favicons" database, so imported tabs show their
// real icons straight away instead of a letter.
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
// Where a page is, closest first: Docs and Sheets share docs.google.com but not an icon.
const placesOf = (u) => {
  const h = hostOf(u);
  if (!h) return [];
  const part = new URL(u).pathname.split('/')[1];
  return part ? [`${h}/${part}`, h] : [h];
};
function importArcFavicons(sidebarFile, profile, urls) {
  const out = new Map();
  const want = [...new Set(urls.filter(u => /^https?:/i.test(u)))];
  if (!want.length) return out;
  try {
    withDbCopy(path.join(userDataDir(sidebarFile), profile, 'Favicons'), (db) => {
      const byUrl = new Map();
      const byHost = new Map(); // host, and host/first-part → [icon_id, length of the page URL]: the shortest page wins
      for (const r of db.prepare('SELECT page_url, icon_id FROM icon_mapping').all()) {
        const u = String(r.page_url || '');
        const id = Number(r.icon_id);
        if (!u || !id) continue;
        byUrl.set(u, id);
        for (const h of placesOf(u)) if (!byHost.has(h) || byHost.get(h)[1] > u.length) byHost.set(h, [id, u.length]);
      }
      const pick = db.prepare(`SELECT image_data, width FROM favicon_bitmaps WHERE icon_id = ? AND length(image_data) > 0
                               ORDER BY CASE WHEN width >= 32 THEN 0 ELSE 1 END, CASE WHEN width >= 32 THEN width ELSE -width END LIMIT 1`);
      const cache = new Map();
      for (const u of want) {
        const id = byUrl.get(u) || byUrl.get(u.replace(/\/$/, '')) || byUrl.get(u + '/') || placesOf(u).map(h => byHost.get(h)?.[0]).find(Boolean);
        if (!id) continue;
        if (!cache.has(id)) {
          const row = pick.get(id);
          const buf = row && row.image_data ? Buffer.from(row.image_data) : null;
          const png = buf && buf.length < 60000 && buf[0] === 0x89 && buf[1] === 0x50; // PNG only, and small
          cache.set(id, png ? `data:image/png;base64,${buf.toString('base64')}` : null);
        }
        if (cache.get(id)) out.set(u, cache.get(id));
      }
    });
  } catch (e) { console.error('Arc favicon read failed for', profile, e.message); }
  return out;
}

// The same for any addresses, looking through every Arc profile until each has an icon.
function arcIconsFor(sidebarFile, urls) {
  const out = new Map();
  for (const prof of listProfiles(sidebarFile)) {
    const left = urls.filter(u => !out.has(u));
    if (!left.length) break;
    for (const [u, icon] of importArcFavicons(sidebarFile, prof, left)) out.set(u, icon);
  }
  return out;
}

// Sets `favicon` on every imported tab (spaces and favorites), reading each profile once.
function attachFavicons(sidebarFile, data) {
  const byProfile = new Map();
  const add = (prof, list) => {
    const arr = byProfile.get(prof) || [];
    const walk = (l) => l.forEach(x => (x.type === 'folder' ? walk(x.children) : arr.push(x)));
    walk(list);
    byProfile.set(prof, arr);
  };
  for (const s of data.spaces) { add(s.profile || 'Default', s.pinned); add(s.profile || 'Default', s.today); }
  for (const [prof, list] of Object.entries(data.favorites)) add(prof, list);
  let found = 0;
  for (const [prof, tabs] of byProfile) {
    const icons = importArcFavicons(sidebarFile, prof, tabs.map(t => t.url));
    for (const t of tabs) { const f = icons.get(t.url); if (f) { t.favicon = f; found++; } }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Arc's own "Export Data" file (Markdown): "# Space", then "## Favorites" or "## Folder", then
// one "- link" per line. It has no titles, colours, nesting or logins.
function parseArcExport(text) {
  const spaces = [];
  let sp = null;
  let list = null;
  const tabTitle = (url) => {
    if (!/^file:/i.test(url)) return '';
    const base = url.replace(/[?#].*$/, '').split('/').pop() || '';
    try { return decodeURIComponent(base).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/_/g, ' '); } catch { return base; }
  };
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    let m;
    if ((m = /^#\s+(.+)$/.exec(line))) {
      sp = { name: m[1].trim(), favorites: [], pinned: [], today: [] };
      spaces.push(sp);
      list = sp.pinned;
    } else if (sp && (m = /^##+\s+(.+)$/.exec(line))) {
      const title = m[1].trim();
      if (/^favou?rites$/i.test(title)) list = sp.favorites;
      else if (/^(today|unpinned|unpinned tabs)$/i.test(title)) list = sp.today;
      else if (/^(pinned|pinned tabs)$/i.test(title)) list = sp.pinned;
      else { const f = { type: 'folder', title, children: [] }; sp.pinned.push(f); list = f.children; }
    } else if (sp && (m = /^[-*]\s+(?:\[([^\]]*)\]\()?<?((?:https?|file):[^\s>]+?)>?\)?$/i.exec(line))) {
      const url = m[1] === undefined ? line.replace(/^[-*]\s+/, '').replace(/^<|>$/g, '') : m[2];
      if (!list.some(x => x.url === url)) list.push({ type: 'tab', url, title: m[1] || tabTitle(url) });
    }
  }
  if (!spaces.some(x => x.favorites.length || x.pinned.length || x.today.length)) throw new Error("This doesn't look like an Arc export: no spaces with links were found in it.");
  return spaces;
}

module.exports = {
  parseArcExport,
  findArcSidebarFile, importArcFile, parseArcSidebar, listProfiles, isArcRunning, iconFromName, machineId,
  importArcFavicons, arcIconsFor, attachFavicons, themeOf,
  importArcHistory, importArcBookmarks, importArcCookies, cookiesFrom, importArcPasswords, getArcKey,
};
