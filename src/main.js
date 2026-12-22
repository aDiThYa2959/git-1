'use strict';
// Drift — a small, Arc-style browser for Mac on the full Chromium engine.
// This is its logic: every space, tab, command and shortcut. It runs in macOS's own JavaScript
// engine. Windows, web pages and files come from the Mac side (native/) through shim/electron.js,
// which answers to the names Electron uses, so this file reads like an ordinary browser app.

const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, session, shell, clipboard, dialog, net, screen,
  powerMonitor, systemPreferences, nativeTheme, engine,
} = require('electron');
const { getDomain } = require('tldts');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Store, newSpace, newTab, newFolder, SPACE_COLORS, SPACE_ICONS } = require('./store');
const arc = require('./arc-import');
const { Vault, hostOf } = require('./passwords');
const { EngineVault } = require('./vault');
const { Blocker } = require('./blocker');
const { PasskeyStore, PasskeyError, checkSite, makePasskey, signIn, cleanText, isB64u } = require('./passkeys');
const { createDownloads } = require('./downloads');
const siteIcons = require('./icons');
const { oldProfiles, fromOldDrift } = require('./move-in');
const compat = require('./compat');

const isMac = process.platform === 'darwin';
const CHECKING = !!(globalThis.__driftInfo && globalThis.__driftInfo.check); // the installer is only trying this copy out
const UI_DIR = path.join(__dirname, 'ui');
const ERROR_PAGE = path.join(UI_DIR, 'error.html');
const PRELOAD = path.join(__dirname, 'preload.js');

// Each profile gets its own cookie jar. "Default" keeps the original partition name.
const PRIVATE = 'Private';
const partitionFor = (profile) => (profile === PRIVATE
  ? 'drift-private' // no "persist:" prefix: kept in memory only, gone when Drift quits
  : !profile || profile === 'Default'
    ? 'persist:drift'
    : 'persist:drift-' + String(profile).toLowerCase().replace(/[^a-z0-9]+/g, '-'));

const ENGINES = {
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s' },
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s' },
  perplexity: { name: 'Perplexity', url: 'https://www.perplexity.ai/search?q=%s' },
  kagi: { name: 'Kagi', url: 'https://kagi.com/search?q=%s' },
};

// ---------------------------------------------------------------------------
// Globals
let store = null;
let downloads = null;
let vault = null;
let vaultReady = Promise.resolve();
let passkeys = null;
let passkeysReady = Promise.resolve();
let win = null;
let palette = null;
let blocker = null;
let loginStore = null; // Chromium's password manager (see vault.js)
let onBattery = false;
const sessions = new Map(); // profile -> Electron session
const viewProfile = new Map(); // tabId -> profile its view was created with
const hiddenAt = new Map(); // tabId -> when its view was last taken off screen
const mediaTabs = new Map(); // tabId -> last camera/mic/screen or audio activity (calls stay awake)
const asleep = new Map(); // tabId -> { view, profile }: its page is unloaded, its history kept
const MEDIA_GRACE = 30 * 60e3;
const wcToTab = new Map(); // webContents id -> tabId
let isQuitting = false;
let paletteMode = null; // null | 'palette' | 'find'
let pendingSplit = false;
let fullscreenId = null;
let paneRects = [];
const views = new Map(); // tabId -> WebContentsView
const attached = new Set(); // tabIds currently shown in the window
const live = {}; // tabId -> { loading, canGoBack, canGoForward, crashed }
const recent = new Map(); // spaceId -> [tabId, ...] most recent first
const pendingUrls = [];
const placed = new Map(); // tabId -> "x,y,w,h,r" last given to its view, so unchanged ones are left alone
let preview = null; // a link opened over the current tab: { id, tab, view, chrome, fromId }
let switcher = null; // recent-tab switcher (⌃Tab): { ids, i }
const minis = new Map(); // tabId -> { win, tab, view } small windows
const playing = new Map(); // tabId -> { on, audible, at, dismissed }: tabs playing sound or video
const floating = new Set(); // tabIds whose video is floating (picture in picture)

const S = () => store.state;
const space = () => store.activeSpace;
const activeId = () => space().activeTabId;
function activeItem() {
  const f = store.find(activeId());
  return f && f.item.type === 'tab' ? f.item : null;
}
function activeWC() {
  if (preview) return preview.view.webContents;
  const v = views.get(activeId());
  return v && !v.webContents.isDestroyed() ? v.webContents : null;
}
const isPrivateTab = (id) => {
  if (viewProfile.get(id) === PRIVATE) return true; // also covers previews, which aren't in a space
  const f = store.find(id);
  return !!(f && f.space && f.space.private);
};
const isErrorPage = (url) => typeof url === 'string' && url.startsWith('file:') && url.includes('/error.html');
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

// ---------------------------------------------------------------------------
// URL helpers
function looksLikeUrl(q) {
  if (!q || /\s/.test(q)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) return true;
  if (/^(about|data|file):/i.test(q)) return true;
  if (/^localhost(:\d+)?([/?#].*)?$/i.test(q)) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(q)) return true;
  return /^[^/?#:]+\.[a-z][a-z0-9-]{1,62}(:\d+)?([/?#].*)?$/i.test(q);
}
function normalizeUrl(q) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(q) && !/^localhost:/i.test(q)) return q;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})/i.test(q)) return 'http://' + q;
  return 'https://' + q;
}
function searchUrl(text) {
  const e = ENGINES[S().settings.searchEngine] || ENGINES.google;
  return e.url.replace('%s', encodeURIComponent(text));
}
function prettyUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || url; } catch { return url; }
}
function isWebUrl(s) { return typeof s === 'string' && /^https?:\/\//i.test(s); }

// ---------------------------------------------------------------------------
// State → UI
// Several changes close together become one update. Things you did (persist) show on the next
// frame; things pages do by themselves (`quiet`: titles, icons, loading) are grouped for longer
// and saved lazily, so a page that keeps changing its title costs next to nothing.
let stateTimer = null;
let stateDue = 0;
function changed({ persist = true, quiet = false } = {}) {
  if (persist) store.save({ lazy: quiet });
  const due = Date.now() + (quiet ? 250 : 16);
  if (stateTimer && stateDue <= due) return;
  clearTimeout(stateTimer);
  stateDue = due;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    pushState();
    layoutViews();
    syncWindowChrome();
    maybeRebuildMenu();
    scheduleSleep();
  }, due - Date.now());
}

// The sidebar gets only what's different from last time: the favorites, a space, or the small
// "everything else" part. Site icons are sent once each. While nobody can see it (it's put away, or
// the window is covered) nothing is sent at all; it catches up just before it comes into sight.
let uiVisible = true;
let pushWaiting = false;
let uiTurn = 0; // the last swipe between spaces that has arrived here
const sent = { parts: new Map(), icons: new Set() };
function forgetSent() { sent.parts.clear(); sent.icons.clear(); }

function pushState({ anyway = false } = {}) {
  if (!win || win.isDestroyed()) return;
  const st = S();
  if (!anyway && (!uiVisible || side.at === 'away')) { pushWaiting = true; return; }
  pushWaiting = false;
  const icons = {};
  const noteIcons = (list) => {
    for (const it of list) {
      if (it.type === 'folder') noteIcons(it.children);
      else if (it.favicon && it.favicon.startsWith('icon:') && !sent.icons.has(it.favicon)) {
        const src = store.iconSrc(it.favicon);
        if (src) { icons[it.favicon] = src; sent.icons.add(it.favicon); }
      }
    }
  };
  const msg = {};
  const part = (key, value, put) => {
    const json = JSON.stringify(value);
    if (sent.parts.get(key) === json) return false;
    sent.parts.set(key, json);
    put(value);
    return true;
  };
  let any = part('favorites', st.favorites, (v) => { msg.favorites = v; noteIcons(v); });
  msg.spaces = {};
  for (const sp of st.spaces) any = part('space:' + sp.id, sp, (v) => { msg.spaces[sp.id] = v; noteIcons(v.pinned); noteIcons(v.today); }) || any;
  const { windowBounds, sitePermissions, ...settings } = st.settings;
  any = part('rest', {
    order: st.spaces.map(sp => sp.id),
    activeSpaceId: st.activeSpaceId,
    turn: uiTurn,
    settings,
    archiveCount: st.archive.length,
    live,
    loaded: [...views.keys()],
    fullscreen: !!fullscreenId,
    windowFullscreen: win.isFullScreen(),
    windowWidth: win.getContentSize()[0],
    lowPower: lowPower(),
    downloads: downloads.summary(),
    media: mediaSummary(),
  }, (v) => { msg.rest = v; }) || any;
  if (Object.keys(icons).length) msg.icons = icons;
  if (any) win.webContents.send('state', msg);
}

const lowPower = () => !!(S().settings.batterySaver && onBattery);

let vibrancyOn = null;
function syncWindowChrome() {
  if (!win || win.isDestroyed() || !isMac) return;
  // Only a sidebar without Arc colours of its own is see-through, and not on battery: that's one
  // less layer for the GPU to blend.
  const sp = space();
  const own = !sp.private && sp.theme && Array.isArray(sp.theme.base) && sp.theme.base.length;
  const want = !lowPower() && !own;
  if (want !== vibrancyOn) {
    vibrancyOn = want;
    win.setVibrancy(want ? 'sidebar' : null);
    win.setBackgroundColor(want ? '#00000000' : nativeTheme.shouldUseDarkColors ? '#1b1a20' : '#ebe8f2');
  }
}

let noticeAction = null;
function toast(text, action) {
  if (!win || win.isDestroyed()) return;
  noticeAction = action || null;
  win.notice(text, !!action);
}

// ---------------------------------------------------------------------------
// Tab views
function visibleTabIds() {
  const sp = space();
  if (sp.split) {
    if (store.find(sp.split.a) && store.find(sp.split.b)) return [sp.split.a, sp.split.b];
    sp.split = null;
  }
  if (sp.activeTabId && !store.find(sp.activeTabId)) sp.activeTabId = null;
  return sp.activeTabId ? [sp.activeTabId] : [];
}

function fullRect() {
  const [width, height] = win.getContentSize();
  return { x: 0, y: 0, width, height };
}

// ---------------------------------------------------------------------------
// The sidebar lies over the page: it comes out when the pointer touches the window's left edge and
// goes when the pointer leaves it. ⌘S or its own button keeps it out, and then the page starts beside
// it. The page itself always reaches the window's edges, without a frame of any kind.
const side = {
  at: 'away', // 'away' | 'floating' | 'docked'
  width: 260,
  peek: false, // the pointer brought it out
  over: false, // the pointer is on it
  editing: false, // a name is being typed in it
  dragged: 0, // its width while its edge is being dragged
  full: false, // a video fills the screen
  settling: false, // it's moving a page aside, which keeps its size until that's done
};
let edgeTimer = null;
let leaveTimer = null;
let settleTimer = null;
const docked = () => S().settings.sidebarVisible !== false;
const PEEK_GAP = 5; // see kGap in native/window.mm

function sideWanted() {
  if (fullscreenId) return 'away';
  if (docked()) return 'docked';
  if (side.peek || !visibleTabIds().length) return 'floating';
  // The first page of an empty space opened while the pointer was on the sidebar.
  if (side.at === 'floating' && !side.leaving && pointerOnSidebar()) { side.peek = true; leaveSoon(1200); return 'floating'; }
  return 'away';
}
function syncSide() {
  const to = sideWanted();
  const was = side.at;
  const width = side.dragged || clamp(Number(S().settings.sidebarWidth) || 260, 200, 440);
  if (to === was && width === side.width) return;
  const from = was === 'docked' ? side.width : 0;
  const x = to === 'docked' ? width : 0;
  const animate = to !== was && viewsEnabled && !fullscreenId && !side.full;
  side.full = !!fullscreenId;
  side.at = to;
  side.width = width;
  if (pushWaiting && to !== 'away') pushState();
  if (to !== was) {
    clearTimeout(settleTimer);
    side.settling = animate && x > from;
    if (side.settling) settleTimer = setTimeout(() => { side.settling = false; layoutViews(); }, 340);
  }
  win.side(to, width, { animate, pages: from - x });
}
// Where pages go: the window, less a docked sidebar. Two pages side by side share it, with a thin line between.
function computePanes() {
  const { width, height } = fullRect();
  const x = side.at === 'docked' ? side.width : 0;
  const w = side.settling || side.dragged ? width : Math.max(1, width - x);
  if (!space().split) return [{ x, y: 0, width: w, height }];
  const left = Math.floor((w - 1) / 2);
  return [{ x, y: 0, width: left, height }, { x: x + left + 1, y: 0, width: w - left - 1, height }];
}

function openSidebar(ms = 400) {
  if (side.peek || docked() || fullscreenId || !win || win.isDestroyed()) return;
  side.peek = true;
  layoutViews();
  leaveSoon(ms);
}
function leaveSoon(ms = 220) {
  clearTimeout(leaveTimer);
  if (side.peek) leaveTimer = setTimeout(leaveSidebar, ms);
}
function leaveSidebar() {
  if (!side.peek || !win || win.isDestroyed()) return;
  if (side.editing || win.isBusy() || pointerOnSidebar()) return leaveSoon(side.over ? 1200 : 300);
  side.peek = false;
  side.leaving = true;
  layoutViews();
  side.leaving = false;
}
let pretendInside = null; // for the tests, which have no pointer
function pointerOnSidebar() {
  if (pretendInside !== null) return pretendInside;
  const c = screen.getCursorScreenPoint();
  const b = win.getContentBounds();
  return c.x >= b.x - 2 && c.x <= b.x + side.width + 2 * PEEK_GAP && c.y >= b.y - 2 && c.y <= b.y + b.height + 2;
}

// macOS says when the pointer gets to the window's left edge; nothing is watched while the sidebar is docked.
let edgeWatched = false;
function watchLeftEdge() {
  const want = !docked() && !fullscreenId;
  if (want === edgeWatched) return;
  edgeWatched = want;
  win.watchEdge(want ? (inside) => {
    clearTimeout(edgeTimer); // just passing by doesn't count
    if (!inside || !edgeWatched || side.peek) return;
    if (pushWaiting) pushState({ anyway: true });
    edgeTimer = setTimeout(openSidebar, 40);
  } : null);
}

// What shows through while a page is on its way, and in its place when nothing's open.
let look = null; // the space's colours, from the sidebar
let emptySent = '';
function syncEmpty() {
  const on = !visibleTabIds().length && !fullscreenId;
  const l = look || (nativeTheme.shouldUseDarkColors ? { color: '#1b1a20', ink: '#f2f0f7', mark: '#8a7be0' } : { color: '#ebe8f2', ink: '#1d1b24', mark: '#8a7be0' });
  const o = { on, color: l.color, ink: l.ink, mark: l.mark, title: 'Nothing open in this space', sub: '⌘T to search or open a site', ...paneRects[0] };
  const key = JSON.stringify(on ? o : l.color);
  if (key === emptySent) return;
  emptySent = key;
  win.empty(o);
}

let viewsEnabled = false; // held back briefly at launch so the ad blocker is ready first
function layoutViews() {
  if (!win || win.isDestroyed()) return;
  syncSide();
  paneRects = computePanes();
  syncEmpty();
  watchLeftEdge();
  if (!viewsEnabled) return;
  const ids = fullscreenId && views.has(fullscreenId) ? [fullscreenId] : visibleTabIds();
  const wanted = new Set(ids);
  for (const id of [...attached]) {
    if (!wanted.has(id)) {
      const v = views.get(id);
      if (v) win.contentView.removeChildView(v); // off screen → Chromium throttles it
      attached.delete(id);
      placed.delete(id);
      hiddenAt.set(id, Date.now());
    }
  }
  let addedAny = false;
  ids.forEach((id, i) => {
    const rect = fullscreenId ? fullRect() : paneRects[i];
    if (!rect || rect.width < 2 || rect.height < 2) return;
    const v = ensureView(id);
    if (!v) return;
    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
    if (placed.get(id) !== key) { v.setBounds(rect); placed.set(id, key); }
    if (!attached.has(id)) {
      win.contentView.addChildView(v);
      attached.add(id);
      hiddenAt.delete(id);
      addedAny = true;
    }
  });
  if (preview) {
    if (preview.fromId !== activeId()) closePreview();
    else if (!fullscreenId) {
      layoutPreview();
      if (addedAny) { win.contentView.addChildView(preview.chrome); win.contentView.addChildView(preview.view); }
    }
  }
  if (paletteMode) positionPalette();
}

function ensureView(id) {
  if (!viewsEnabled) return null;
  const profile = store.profileOf(id);
  if (views.has(id)) {
    if (viewProfile.get(id) === profile) return views.get(id);
    destroyView(id); // moved to a space with another profile: reopen with that profile's logins
  }
  const f = store.find(id);
  if (!f || f.item.type !== 'tab') return null;
  return createView(id, profile, f.item.url);
}

function createView(id, profile, url) {
  const parked = asleep.get(id);
  asleep.delete(id);
  if (parked && parked.profile === profile && !parked.view.webContents.isDestroyed()) return keepView(id, profile, parked.view); // it wakes when it's shown
  if (parked) parked.view.webContents.close();
  sessionFor(profile);
  const v = keepView(id, profile, new WebContentsView({ webPreferences: { partition: partitionFor(profile) } }));
  wire(id, v.webContents);
  v.webContents.loadURL(url || 'about:blank').catch(() => { /* handled by did-fail-load */ });
  return v;
}
function keepView(id, profile, v) {
  v.setBackgroundColor('#ffffff');
  views.set(id, v);
  viewProfile.set(id, profile);
  hiddenAt.set(id, Date.now());
  wcToTab.set(v.webContents.id, id);
  live[id] = { loading: v.webContents.isLoading(), canGoBack: v.webContents.navigationHistory.canGoBack(), canGoForward: v.webContents.navigationHistory.canGoForward(), muted: v.webContents.isAudioMuted() };
  return v;
}

function dropView(id) {
  const v = views.get(id);
  if (!v) return null;
  if (attached.has(id)) {
    try { win.contentView.removeChildView(v); } catch { /* window gone */ }
    attached.delete(id);
  }
  views.delete(id);
  viewProfile.delete(id);
  hiddenAt.delete(id);
  mediaTabs.delete(id);
  placed.delete(id);
  iconState.delete(id);
  playing.delete(id);
  floating.delete(id);
  wcToTab.delete(v.webContents.id);
  delete live[id];
  if (fullscreenId === id) fullscreenId = null;
  return v;
}
function forgetSlept(id) { const a = asleep.get(id); if (a) { asleep.delete(id); a.view.webContents.close(); } }
function destroyView(id) {
  forgetSlept(id);
  const v = dropView(id);
  if (v) v.webContents.close();
}

// ---------------------------------------------------------------------------
// Battery: put tabs you haven't looked at for a while to sleep (they reload when clicked).
function sleepMinutes() {
  const s = S().settings;
  const m = Number(s.sleepAfterMinutes) || 0;
  if (!m) return 0;
  return lowPower() ? Math.min(m, 10) : m;
}

// Wakes up only when a tab is actually due to sleep; with nothing in the background, no timer.
let sleepTimer = null;
let sleepAt = 0;
function scheduleSleep() {
  const mins = sleepMinutes();
  let next = Infinity;
  if (mins) {
    for (const id of views.keys()) {
      if (attached.has(id) || minis.has(id) || (preview && preview.id === id)) continue;
      next = Math.min(next, (hiddenAt.get(id) || Date.now()) + mins * 60e3);
    }
  }
  if (next === Infinity) { clearTimeout(sleepTimer); sleepTimer = null; return; }
  next = Math.max(next, Date.now() + 60e3); // a tab that can't sleep yet is checked again in a minute
  if (sleepTimer && Math.abs(sleepAt - next) < 5000) return;
  if (sleepTimer && sleepAt < next && sleepAt > Date.now()) return;
  clearTimeout(sleepTimer);
  sleepAt = next;
  sleepTimer = setTimeout(() => { sleepTimer = null; sleepTabs(); scheduleSleep(); }, next - Date.now());
}

function sleepTabs(overrideMinutes) {
  const mins = overrideMinutes !== undefined ? overrideMinutes : sleepMinutes();
  if (!mins && overrideMinutes === undefined) return 0;
  const cutoff = Date.now() - mins * 60e3;
  let slept = 0;
  for (const [id, v] of [...views]) {
    if (attached.has(id) || minis.has(id) || floating.has(id) || (preview && preview.id === id)) continue;
    if ((hiddenAt.get(id) || 0) > cutoff) continue;
    const wc = v.webContents;
    if (wc.isDestroyed()) continue;
    const media = mediaTabs.get(id);
    if (wc.isCurrentlyAudible() || (media && Date.now() - media < MEDIA_GRACE) || wc.isDevToolsOpened() || fullscreenId === id) continue;
    // The engine has the last word: it keeps a page awake if typed text, a call, a download or
    // anything else would be lost.
    const park = () => { asleep.set(id, { view: v, profile: viewProfile.get(id) }); dropView(id); };
    const done = wc.sleep(0);
    if (done === true) { park(); slept++; }
    else if (done) {
      done.then((ok) => {
        if (!ok) return;
        if (views.get(id) === v && !attached.has(id)) { park(); changed({ persist: false }); } else if (!wc.isDestroyed()) wc.wake();
      });
    }
  }
  if (slept) changed({ persist: false });
  return slept;
}

function navLive(id, wc, loading) {
  const h = wc.navigationHistory;
  live[id] = {
    ...live[id],
    loading: loading === undefined ? !!live[id]?.loading : loading,
    canGoBack: h.canGoBack(),
    canGoForward: h.canGoForward(),
    crashed: false,
  };
}

function wire(id, wc) {
  const on = (name, fn) => wc.on(name, (...args) => { if (views.has(id) && views.get(id).webContents === wc) fn(...args); });
  on('page-title-updated', (_e, title) => {
    const f = store.find(id);
    if (!f || isErrorPage(wc.getURL())) return;
    if (f.item.title === title) return;
    f.item.title = title;
    if (!isPrivateTab(id)) store.setHistoryTitle(wc.getURL(), title);
    changed({ quiet: true });
  });
  on('page-favicon-updated', (_e, favs) => { pageIcon(id, wc, favs); });
  let lastOrigin = '';
  const onNav = (url) => {
    if (compat.googleRefused(url)) googleRefused(id, url);
    navLive(id, wc);
    const o = originOf(url);
    if (o !== lastOrigin) { if (lastOrigin) { mediaTabs.delete(id); playing.delete(id); } lastOrigin = o; }
    if (isErrorPage(url)) { changed({ persist: false }); return; }
    const f = store.find(id);
    if (!f) return;
    f.item.url = url;
    if (!isPrivateTab(id)) store.addVisit(url, wc.getTitle());
    changed();
  };
  on('did-navigate', (_e, url) => onNav(url));
  on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) onNav(url); });
  const loadingChanged = () => changed({ persist: false, quiet: !attached.has(id) });
  on('did-start-loading', () => { live[id] = { ...live[id], loading: true }; loadingChanged(); });
  on('did-stop-loading', () => { navLive(id, wc, false); loadingChanged(); });
  on('media-started-playing', () => { const m = playing.get(id); if (m) { m.on = true; changed({ persist: false }); } });
  on('media-paused', () => { const m = playing.get(id); if (m) { m.on = false; changed({ persist: false }); } });
  on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 || isErrorPage(url)) return; // -3 = aborted (user moved on)
    if (code <= -200 && code > -300) return; // a certificate problem: the engine explains that itself
    wc.loadFile(ERROR_PAGE, {
      query: { url, desc: String(desc || ''), code: String(code), cert: '', local: '', others: compat.installedBrowsers().map(b => b.id).join(','), adblock: desc === 'ERR_BLOCKED_BY_CLIENT' ? '1' : '' },
    }).catch(() => {});
  });
  on('found-in-page', (_e, result) => {
    if (palette && !palette.webContents.isDestroyed()) palette.webContents.send('find:result', result);
  });
  on('focus', () => onTabFocus(id));
  on('enter-html-full-screen', () => {
    if (minis.has(id)) { minis.get(id).win.setFullScreen(true); return layoutMini(id, true); }
    fullscreenId = id; win.setFullScreen(true); changed({ persist: false });
  });
  on('leave-html-full-screen', () => {
    if (minis.has(id)) { minis.get(id).win.setFullScreen(false); return layoutMini(id, false); }
    fullscreenId = null; win.setFullScreen(false); changed({ persist: false });
  });
  on('render-process-gone', () => { live[id] = { ...live[id], loading: false, crashed: true }; changed({ persist: false }); });
  on('floating', (on) => { if (on) floating.add(id); else floating.delete(id); changed({ persist: false }); });
  on('audio-state-changed', (e) => {
    if (e.audible && mediaTabs.has(id)) mediaTabs.set(id, Date.now());
    if (e.audible) playing.set(id, { on: true, at: Date.now() });
    live[id] = { ...live[id], audible: !!e.audible, muted: wc.isAudioMuted() };
    changed({ persist: false });
  });
  on('before-input-event', (e, input) => {
    if (preview && preview.id === id && input.type === 'keyDown' && input.key === 'Escape' && !fullscreenId) { e.preventDefault(); return closePreview(); }
    if (keepKey(input) && ((preview && preview.id === id) || minis.has(id))) {
      e.preventDefault();
      return minis.has(id) ? keepMini(minis.get(id)) : keepPreview();
    }
    handleKeyInput(e, input);
  });
}

// A page opened a tab or window: a link meant for a new tab, a ⌘- or ⇧-click, a sign-in window.
// The page already exists and is still connected to the one that opened it, so it's taken as is.
engine.hooks.pageOpened = (from, page, { disposition, tab, url, plain }) => {
  const fromId = from ? wcToTab.get(from.id) : null;
  const background = disposition === 'background_tab';
  if (plain) { if (isWebUrl(url)) openTab(url, { background }); return; } // from a streaming page
  if (disposition === 'popup') { engine.call('tab', { tab, op: 'openPopupWindow', home: win.engine, opener: from ? from.tab : 0 }); return; }
  const mini = fromId && minis.get(fromId);
  const f = fromId && store.find(fromId);
  const inMain = fromId && attached.has(fromId) && !fullscreenId;
  const to = url || page.getURL();
  const elsewhere = f && f.section !== 'today' && isWebUrl(to) && siteKey(to) !== siteKey(from.getURL());
  const view = new WebContentsView({ contents: page });
  const item = newTab(to || 'about:blank', { title: page.getTitle() || prettyUrl(to || '') });
  const profile = (fromId && viewProfile.get(fromId)) || space().profile || 'Default';
  wire(item.id, page);
  keepView(item.id, profile, view);
  // ⇧-click previews a link over the page. So do links from pinned tabs and favorites that open
  // another site: the pinned tab stays put.
  if (inMain && (disposition === 'window' || (disposition === 'foreground_tab' && elsewhere && S().settings.linkPreviews))) return openPreview(to, fromId, { tab: item, view });
  if (mini) { win.show(); win.focus(); }
  const sp = (f && f.space) || space();
  sp.today.unshift(item);
  item.lastActive = Date.now();
  if (disposition === 'split_view' && fromId === activeId() && !sp.split) toggleSplit(item.id);
  else if (background || sp !== space()) changed();
  else selectTab(item.id);
};
engine.hooks.pageClosed = (page) => { // window.close(), or a tab that only started a download
  const id = wcToTab.get(page.id);
  if (!id) return;
  if (preview && preview.id === id) return closePreview();
  if (minis.has(id)) { minis.get(id).win.close(); return; }
  closeTab(id);
};
engine.hooks.activate = (page) => { // a notification was clicked, or a floating video sent back
  const id = wcToTab.get(page.id) || [...asleep].find(([, a]) => a.view.webContents === page)?.[0];
  if (!id || minis.has(id)) return;
  win.show();
  win.focus();
  if (store.find(id)) selectTab(id);
};
engine.hooks.popupBlocked = (page, p) => {
  const id = wcToTab.get(page.id);
  if (id && attached.has(id) && isWebUrl(p.url)) { blockedPopup = { page, p }; toast('Pop-up blocked. Click to open it.', { type: 'command', id: 'open-blocked-popup' }); }
};
let blockedPopup = null;
engine.hooks.mediaAccess = (page, access) => { const id = wcToTab.get(page.id); if (id && Object.values(access).some(Boolean)) mediaTabs.set(id, Date.now()); };

// ⌘O keeps a previewed page or small window as a tab. Elsewhere the page gets the key.
const keepKey = (input) => input.type === 'keyDown' && String(input.key).toLowerCase() === 'o'
  && (isMac ? input.meta : input.control) && !input.alt && !input.shift;

function onTabFocus(id) {
  const sp = space();
  if (sp.split && (sp.split.a === id || sp.split.b === id)) {
    sp.split.focus = sp.split.a === id ? 'a' : 'b';
    if (sp.activeTabId !== id) { sp.activeTabId = id; touch(sp, id); changed(); }
  }
}

function touch(sp, id) {
  const r = (recent.get(sp.id) || []).filter(x => x !== id);
  r.unshift(id);
  recent.set(sp.id, r.slice(0, 50));
}

function focusSoon(id) {
  setTimeout(() => {
    if (paletteMode) return;
    const v = views.get(id);
    if (v && !v.webContents.isDestroyed()) v.webContents.focus();
  }, 40);
}

// ---------------------------------------------------------------------------
// Tab operations
function openTab(url, { background = false, split = false, spaceId } = {}) {
  const sp = store.space(spaceId) || space();
  const tab = newTab(url, { title: prettyUrl(url) });
  sp.today.unshift(tab); // Arc puts new tabs at the top of the unpinned list
  if (split && sp.activeTabId && sp === space()) {
    sp.split = { a: sp.activeTabId, b: tab.id, focus: 'b' };
    sp.activeTabId = tab.id;
    touch(sp, tab.id);
    ensureView(tab.id);
    changed();
    focusSoon(tab.id);
    return tab;
  }
  if (background) { ensureView(tab.id); changed(); } else selectTab(tab.id);
  return tab;
}

function selectTab(id, { focus = true } = {}) {
  const f = store.find(id);
  if (!f || f.item.type !== 'tab') return;
  const before = visibleTabIds();
  if (f.space && f.space.id !== S().activeSpaceId) S().activeSpaceId = f.space.id;
  const sp = space();
  if (sp.split && sp.split.a !== id && sp.split.b !== id) sp.split = null;
  if (sp.split) sp.split.focus = sp.split.a === id ? 'a' : 'b';
  sp.activeTabId = id;
  f.item.lastActive = Date.now();
  touch(sp, id);
  ensureView(id);
  floatVideos(before);
  changed();
  if (focus) focusSoon(id);
}

function navigate(id, url) {
  const v = ensureView(id);
  if (!v) return;
  v.webContents.loadURL(url).catch(() => {});
  focusSoon(id);
}

function closeTab(id) {
  const f = store.find(id);
  if (!f || f.item.type !== 'tab') return;
  const sp = space();
  const wasVisible = visibleTabIds().includes(id);
  if (f.section === 'today') {
    if (!(f.space && f.space.private)) store.archiveItem(f.item); // private tabs leave no trace
    f.list.splice(f.index, 1);
  }
  destroyView(id);
  for (const s of S().spaces) {
    if (s.split && (s.split.a === id || s.split.b === id)) {
      const other = s.split.a === id ? s.split.b : s.split.a;
      s.split = null;
      s.activeTabId = other;
    } else if (s.activeTabId === id) {
      s.activeTabId = null;
    }
    const r = recent.get(s.id);
    if (r) recent.set(s.id, r.filter(x => x !== id));
  }
  if (wasVisible && !sp.activeTabId) {
    let next = null;
    if (f.section === 'today') next = f.list[f.index] || f.list[f.index - 1] || null;
    if (!next) {
      const rid = (recent.get(sp.id) || []).find(x => views.has(x) && store.find(x));
      if (rid) next = store.find(rid).item;
    }
    if (next && next.type === 'tab') return selectTab(next.id);
  }
  changed();
}

function deleteItem(id) {
  const f = store.find(id);
  if (!f) return;
  const kill = (it) => { if (it.type === 'folder') it.children.forEach(kill); else destroyView(it.id) };
  if (f.item.type === 'tab' && !(f.space && f.space.private)) store.archiveItem(f.item); // private tabs leave no trace
  kill(f.item);
  f.list.splice(f.index, 1);
  changed();
}

function togglePin(id) {
  const f = store.find(id);
  if (!f || f.item.type !== 'tab') return;
  const spId = (f.space || space()).id;
  if (f.section === 'today') { store.move(id, { section: 'pinned', spaceId: spId }); toast('Pinned'); }
  else store.move(id, { section: 'today', spaceId: spId, atTop: true });
  changed();
}

function addFavorite(id) {
  const f = store.find(id);
  if (!f || f.item.type !== 'tab' || f.section === 'favorites') return;
  store.move(id, { section: 'favorites' });
  changed();
}

function moveToSpace(id, spaceId) {
  const f = store.find(id);
  const target = store.space(spaceId);
  if (!f || !target || f.section === 'favorites' || (f.space && f.space.id === spaceId)) return;
  const from = f.space;
  if (from) {
    if (from.split && (from.split.a === id || from.split.b === id)) {
      const other = from.split.a === id ? from.split.b : from.split.a;
      from.split = null; from.activeTabId = other;
    } else if (from.activeTabId === id) from.activeTabId = null;
  }
  store.move(id, { section: f.section === 'pinned' ? 'pinned' : 'today', spaceId, atTop: f.section !== 'pinned' });
  toast(`Moved to ${target.name}`);
  changed();
}

function duplicate(id) {
  const f = store.find(id);
  if (f && f.item.type === 'tab') openTab(f.item.url);
}

function toggleSplit(withId) {
  const sp = space();
  if (sp.split) {
    const keep = sp.split.focus === 'a' ? sp.split.a : sp.split.b;
    sp.split = null;
    sp.activeTabId = keep;
    changed();
    focusSoon(keep);
    return;
  }
  const a = sp.activeTabId;
  if (!a) { showPalette({ mode: 'new' }); return; }
  const b = withId && withId !== a ? withId : null;
  if (!b) { pendingSplit = true; showPalette({ mode: 'new', hint: 'Open something beside this tab' }); return; }
  const fb = store.find(b);
  if (fb && fb.space && fb.space.id !== sp.id) return;
  sp.split = { a, b, focus: 'b' };
  sp.activeTabId = b;
  touch(sp, b);
  ensureView(b);
  changed();
  focusSoon(b);
}

function cycleTab(dir) {
  const sp = space();
  const list = store.tabsInOrder(sp, { openFoldersOnly: true });
  if (!list.length) return;
  const i = list.findIndex(t => t.id === sp.activeTabId);
  const next = list[(i + dir + list.length) % list.length];
  if (next) selectTab(next.id);
}

function nav(op) {
  const wc = activeWC();
  if (!wc) return;
  const h = wc.navigationHistory;
  if (op === 'back' && h.canGoBack()) h.goBack();
  else if (op === 'forward' && h.canGoForward()) h.goForward();
  else if (op === 'reload') wc.reload();
  else if (op === 'hard-reload') wc.reloadIgnoringCache();
  else if (op === 'stop') wc.stop();
  else if (op === 'reset') {
    const it = activeItem();
    if (it && it.homeUrl) wc.loadURL(it.homeUrl).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Recent tabs (hold ⌃, press Tab): a quick tap flips to the previous tab; keep holding ⌃ to see
// the list and move through it.
function recentIds() {
  const sp = space();
  const ids = (recent.get(sp.id) || []).filter(id => store.find(id));
  if (sp.activeTabId) { const i = ids.indexOf(sp.activeTabId); if (i > 0) ids.splice(i, 1); if (i !== 0) ids.unshift(sp.activeTabId); }
  for (const t of store.tabsInOrder(sp)) if (views.has(t.id) && !ids.includes(t.id)) ids.push(t.id);
  return ids.slice(0, 5);
}
function stepSwitcher(dir) {
  if (switcher) {
    switcher.i = (switcher.i + dir + switcher.ids.length) % switcher.ids.length;
    palette.webContents.send('switcher:move', switcher.i);
    return;
  }
  const ids = recentIds();
  if (ids.length < 2) return;
  if (paletteMode) hidePalette();
  clearTimeout(paletteOff);
  switcher = { ids, i: dir > 0 ? 1 : ids.length - 1 };
  paletteMode = 'switcher';
  positionPalette();
  win.contentView.addChildView(palette, ON_TOP);
  palette.webContents.send('palette:open', {
    mode: 'switcher', i: switcher.i,
    items: ids.map(id => { const t = store.find(id).item; return { id, title: t.customTitle || t.title || prettyUrl(t.url), favicon: store.iconSrc(t.favicon) }; }),
  });
  palette.webContents.focus();
}
function commitSwitcher(id) {
  if (!switcher) return;
  const target = id || switcher.ids[switcher.i];
  hidePalette({ submitted: true });
  if (store.find(target)) selectTab(target);
}

// ---------------------------------------------------------------------------
// Link preview: a page opened over the current tab. Esc, ⌘W or a click outside closes it; it
// can become a tab or go beside the current one without reloading.
function openPreview(url, fromId, existing = null) {
  closePreview({ quick: true });
  if (!win || !viewsEnabled) return;
  const tab = existing ? existing.tab : newTab(url, { title: prettyUrl(url) });
  const profile = viewProfile.get(fromId) || store.profileOf(fromId);
  const view = existing ? existing.view : createView(tab.id, profile, url);
  const chrome = new WebContentsView({ webPreferences: { preload: PRELOAD } });
  chrome.setBackgroundColor('#00000000');
  chrome.webContents.on('before-input-event', (e, input) => { if (keepKey(input)) { e.preventDefault(); keepPreview(); } });
  chrome.webContents.loadFile(path.join(UI_DIR, 'preview.html'));
  preview = { id: tab.id, tab, view, chrome, fromId };
  win.contentView.addChildView(chrome);
  win.contentView.addChildView(view);
  view.setBorderRadius(12);
  layoutPreview();
  view.glide(0, 28);
  focusSoon(tab.id);
}
function previewRects() {
  const rs = paneRects.length ? paneRects : [fullRect()];
  const x = Math.min(...rs.map(r => r.x));
  const y = Math.min(...rs.map(r => r.y));
  const area = { x, y, width: Math.max(...rs.map(r => r.x + r.width)) - x, height: Math.max(...rs.map(r => r.y + r.height)) - y };
  const side = clamp(Math.round(area.width * 0.06), 20, 90);
  const right = Math.max(52, side);
  return { area, page: { x: x + side, y: y + 18, width: Math.max(200, area.width - side - right), height: Math.max(200, area.height - 36) } };
}
function layoutPreview() {
  if (!preview) return;
  const { area, page } = previewRects();
  preview.chrome.setBounds(area);
  preview.view.setBounds(page);
}
function closePreview({ quick = false } = {}) {
  if (!preview) return;
  const { id, view, chrome } = preview;
  preview = null;
  try { win.contentView.removeChildView(view); } catch { /* window gone */ }
  destroyView(id);
  dropPreviewChrome(chrome, quick);
  const wc = activeWC();
  if (wc && !paletteMode) wc.focus();
}
function dropPreviewChrome(chrome, quick) {
  const gone = () => {
    try { win.contentView.removeChildView(chrome); } catch { /* window gone */ }
    try { chrome.webContents.close(); } catch { /* already closed */ }
  };
  if (quick || !win || win.isDestroyed()) return gone();
  chrome.webContents.send('preview:close');
  setTimeout(gone, 140);
}
function keepPreview({ split = false } = {}) {
  if (!preview) return;
  const { id, tab, view, chrome, fromId } = preview;
  preview = null;
  try { win.contentView.removeChildView(view); } catch { /* window gone */ }
  dropPreviewChrome(chrome, true);
  adoptView(tab, view);
  const sp = space();
  if (split && sp.activeTabId === fromId && !sp.split) toggleSplit(id); else selectTab(id);
}
// A page that was in a preview or small window becomes an ordinary tab, as it is.
function adoptView(tab, view) {
  const wc = view.webContents;
  if (!isErrorPage(wc.getURL()) && wc.getURL()) tab.url = wc.getURL();
  tab.title = wc.getTitle() || tab.title;
  tab.lastActive = Date.now();
  const icon = tab.iconUrl;
  delete tab.iconUrl;
  space().today.unshift(tab);
  if (icon) pageIcon(tab.id, wc, [icon]);
  if (!space().private) store.addVisit(tab.url, tab.title);
  hiddenAt.set(tab.id, Date.now());
}

// ---------------------------------------------------------------------------
// Small window: a quick look at a link from another app, without going to the main window.
// "Open in <space>" (⌘O) moves the page there as it is.
const MINI_BAR = 44;
function openMini(url) {
  const tab = newTab(url || 'about:blank', { title: url ? prettyUrl(url) : 'New Window' });
  const sp = space().private ? S().spaces.find(x => !x.private) || space() : space();
  const profile = sp.private ? 'Default' : sp.profile || 'Default';
  const mw = new BrowserWindow({
    width: 980, height: 720, minWidth: 420, minHeight: 320, title: 'Drift', show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#25232b' : '#f4f2f8',
    ...(isMac ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } } : {}),
    webPreferences: { preload: PRELOAD },
  });
  mw.webContents.on('before-input-event', (e, input) => {
    if (keepKey(input)) { e.preventDefault(); return keepMini(minis.get(tab.id)); }
    handleKeyInput(e, input);
  });
  const view = createView(tab.id, profile, url || 'about:blank');
  const m = { win: mw, tab, view, spaceId: sp.id };
  minis.set(tab.id, m);
  mw.contentView.addChildView(view);
  layoutMini(tab.id);
  const wc = view.webContents;
  const tell = () => {
    if (mw.isDestroyed() || wc.isDestroyed()) return;
    const u = wc.getURL();
    const target = store.space(m.spaceId) || space();
    mw.webContents.send('mini:state', {
      url: isErrorPage(u) || u === 'about:blank' ? '' : u, title: wc.getTitle(), space: target.name, icon: target.icon,
      color: target.color, back: wc.navigationHistory.canGoBack(),
    });
  };
  for (const ev of ['page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-stop-loading']) wc.on(ev, tell);
  wc.on('page-favicon-updated', (_e, favs) => { tab.iconUrl = favs && favs[0]; });
  mw.webContents.on('did-finish-load', () => { tell(); mw.show(); if (url) wc.focus(); else { mw.webContents.focus(); mw.webContents.send('mini:edit'); } });
  mw.loadFile(path.join(UI_DIR, 'mini.html'));
  mw.on('resize', () => layoutMini(tab.id));
  mw.on('close', () => { if (minis.get(tab.id) === m) { minis.delete(tab.id); destroyView(tab.id); } });
  return m;
}
function layoutMini(id, full = false) {
  const m = minis.get(id);
  if (!m || m.win.isDestroyed()) return;
  const [w, h] = m.win.getContentSize();
  m.view.setBounds({ x: 0, y: full ? 0 : MINI_BAR, width: w, height: Math.max(1, h - (full ? 0 : MINI_BAR)) });
}
function keepMini(m) {
  if (!m || !minis.has(m.tab.id)) return;
  minis.delete(m.tab.id);
  try { m.win.contentView.removeChildView(m.view); } catch { /* window gone */ }
  if (store.space(m.spaceId)) S().activeSpaceId = m.spaceId;
  adoptView(m.tab, m.view);
  const moved = engine.moveTab(m.view.webContents, win.engine); // first: closing a window closes the pages in it
  if (moved === true) m.win.destroy(); else moved.then(() => m.win.destroy());
  win.show();
  win.focus();
  selectTab(m.tab.id);
}
const miniOf = (wc) => [...minis.values()].find(m => !m.win.isDestroyed() && (m.win.webContents === wc || m.view.webContents === wc)) || null;
function runMiniCommand(m, id) {
  const wc = m.view.webContents;
  const h = wc.navigationHistory;
  switch (id) {
    case 'close-tab': m.win.close(); return true;
    case 'open-location': m.win.webContents.focus(); m.win.webContents.send('mini:edit'); return true;
    case 'copy-url': clipboard.writeText(wc.getURL()); return true;
    case 'back': if (h.canGoBack()) h.goBack(); return true;
    case 'forward': if (h.canGoForward()) h.goForward(); return true;
    case 'reload': wc.reload(); return true;
    case 'hard-reload': wc.reloadIgnoringCache(); return true;
    case 'zoom-in': wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5)); return true;
    case 'zoom-out': wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -5)); return true;
    case 'zoom-reset': wc.setZoomLevel(0); return true;
    case 'devtools': wc.toggleDevTools(); return true;
    case 'open-mini': return false;
    default: win.show(); win.focus(); return false; // everything else belongs to the main window
  }
}

// ---------------------------------------------------------------------------
// Sound and video: a card in the sidebar for a tab that's playing while you're elsewhere, and
// a floating video when you leave a tab that's playing one.
function mediaSummary() {
  const shown = new Set(visibleTabIds());
  let best = null;
  for (const [id, m] of playing) {
    if (shown.has(id) || m.dismissed || minis.has(id) || !store.find(id)) continue;
    if (!m.on && !m.byCard) continue;
    if (!best || m.at > best.m.at) best = { id, m };
  }
  if (!best) return null;
  const t = store.find(best.id).item;
  return { id: best.id, on: best.m.on, title: t.customTitle || t.title || prettyUrl(t.url), muted: !!live[best.id]?.muted, floating: floating.has(best.id) };
}
async function toggleMedia(id) {
  const v = views.get(id);
  const m = playing.get(id);
  if (!v || !m) return;
  const r = await v.webContents.toggleMedia();
  if (!r) { selectTab(id); return; } // its player can't be reached from outside: go there
  m.byCard = true;
  m.on = r === 'playing';
  changed({ persist: false });
}
async function floatVideo(id) {
  const v = views.get(id);
  if (!v) return;
  if (await v.webContents.float().catch(() => false)) { floating.add(id); changed({ persist: false }); }
}
function floatVideos(before) {
  const now = new Set(visibleTabIds());
  for (const id of now) {
    const m = playing.get(id);
    if (m) { m.dismissed = false; m.byCard = false; }
    if (floating.delete(id) && views.has(id)) views.get(id).webContents.unfloat();
  }
  if (!S().settings.autoPip) return;
  for (const id of before) if (!now.has(id) && playing.get(id)?.on) floatVideo(id);
}

// ---------------------------------------------------------------------------
// Spaces
function switchSpace(id) {
  if (!store.space(id) || S().activeSpaceId === id) return;
  const before = visibleTabIds();
  S().activeSpaceId = id;
  floatVideos(before);
  changed();
  const a = space().activeTabId;
  if (a) focusSoon(a);
}
function cycleSpace(dir) {
  const sps = S().spaces;
  const i = sps.findIndex(s => s.id === S().activeSpaceId);
  switchSpace(sps[(i + dir + sps.length) % sps.length].id);
}
function createSpace() {
  const sp = newSpace('New Space', S().spaces.length);
  S().spaces.push(sp);
  S().activeSpaceId = sp.id;
  changed();
  setTimeout(() => win.webContents.send('edit', { kind: 'space', id: sp.id }), 80);
}
function deleteSpace(id) {
  const sp = store.space(id);
  if (sp && sp.private) return closePrivate();
  if (!sp || S().spaces.length < 2) return;
  const response = dialog.showMessageBoxSync(win, {
    type: 'question', buttons: ['Cancel', 'Delete Space'], defaultId: 1, cancelId: 0,
    message: `Delete the space “${sp.name}”?`,
    detail: 'Its pinned tabs and folders are removed. Unpinned tabs go to the archive.',
  });
  if (response !== 1) return;
  const kill = (it) => { if (it.type === 'folder') it.children.forEach(kill); else destroyView(it.id); };
  sp.today.forEach(t => store.archiveItem(t));
  sp.pinned.forEach(kill); sp.today.forEach(kill);
  const i = S().spaces.indexOf(sp);
  S().spaces.splice(i, 1);
  if (S().activeSpaceId === id) S().activeSpaceId = S().spaces[Math.max(0, i - 1)].id;
  changed();
}

function knownProfiles() {
  return [...new Set(['Default', ...S().spaces.filter(s => !s.private).map(s => s.profile || 'Default'), ...S().favorites.map(f => f.profile || 'Default')])]
    .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, undefined, { numeric: true })));
}

function setSpaceProfile(spaceId, profile) {
  const sp = store.space(spaceId);
  if (!sp || (sp.profile || 'Default') === profile) return;
  sp.profile = profile;
  // Tabs reopen with the new profile's logins the next time they're shown.
  const kill = (it) => (it.type === 'folder' ? it.children.forEach(kill) : destroyView(it.id));
  sp.pinned.forEach(kill);
  sp.today.forEach(kill);
  if (sp.activeTabId && store.find(sp.activeTabId)?.section === 'favorites') sp.activeTabId = null;
  sp.split = null;
  toast(`${sp.name} now uses ${profile === 'Default' ? 'the default profile' : profile}`);
  changed();
}

function newProfileName() {
  const nums = knownProfiles().map(p => Number((p.match(/^Profile (\d+)$/) || [])[1]) || 0);
  return `Profile ${Math.max(0, ...nums) + 1}`;
}

// ---------------------------------------------------------------------------
// Private space (⌘⇧N): its tabs use an in-memory session, so cookies, logins and site data
// vanish when you close it or quit. Nothing in it is added to history, the archive, saved
// permissions or saved passwords, and the space itself is never written to disk.
let cameFrom = null; // the space you were in before the private one
function openPrivate() {
  let sp = S().spaces.find(x => x.private);
  if (!sp) {
    cameFrom = S().activeSpaceId;
    sp = newSpace('Private', 0);
    Object.assign(sp, { private: true, profile: PRIVATE, icon: '🕶️', color: '#4a4658' });
    S().spaces.push(sp);
  }
  S().activeSpaceId = sp.id;
  changed();
  setTimeout(() => showPalette({ mode: 'new', hint: 'Private: nothing you do here is saved' }), 60);
}

async function closePrivate() {
  const sp = S().spaces.find(x => x.private);
  if (!sp) return;
  const kill = (it) => (it.type === 'folder' ? it.children.forEach(kill) : destroyView(it.id));
  sp.pinned.forEach(kill);
  sp.today.forEach(kill);
  const i = S().spaces.indexOf(sp);
  S().spaces.splice(i, 1);
  if (S().activeSpaceId === sp.id) S().activeSpaceId = (store.space(cameFrom) || S().spaces[Math.max(0, i - 1)] || S().spaces[0]).id;
  const ses = sessions.get(PRIVATE);
  if (ses) { try { await ses.clearStorageData(); await ses.clearCache(); await ses.clearAuthCache(); } catch { /* already empty */ } }
  privatePerms.clear();
  privateAdblockOff.clear();
  privateSafariEngine.clear();
  toast('Private space closed. Its data was deleted.');
  changed();
}

// ---------------------------------------------------------------------------
// Auto-archive (Arc's "archive unpinned tabs after 12 hours")
function autoArchive() {
  const hours = S().settings.archiveAfterHours;
  if (!hours) return;
  const cutoff = Date.now() - hours * 3600e3;
  let n = 0;
  for (const sp of S().spaces) {
    if (sp.private) continue;
    const keep = [];
    for (const t of sp.today) {
      const visible = sp.activeTabId === t.id || (sp.split && (sp.split.a === t.id || sp.split.b === t.id));
      if (!visible && (t.lastActive || 0) < cutoff) { store.archiveItem(t); destroyView(t.id); n++; }
      else keep.push(t);
    }
    sp.today = keep;
  }
  if (n) changed();
}

function clearToday() {
  const sp = space();
  const keep = [];
  for (const t of sp.today) {
    const visible = sp.split && (sp.split.a === t.id || sp.split.b === t.id);
    if (visible) { keep.push(t); continue; }
    if (!sp.private) store.archiveItem(t);
    destroyView(t.id);
    if (sp.activeTabId === t.id) sp.activeTabId = null;
  }
  sp.today = keep;
  changed();
}

// ---------------------------------------------------------------------------
// Command bar (⌘T) and find bar (⌘F) live in one transparent overlay view.
const ON_TOP = 7; // over the pages and the sidebar
function createPalette() {
  palette = new WebContentsView({ webPreferences: { preload: PRELOAD } });
  palette.setBackgroundColor('#00000000');
  palette.webContents.loadFile(path.join(UI_DIR, 'palette.html'));
  palette.webContents.on('before-input-event', (e, input) => { if (switcher) handleKeyInput(e, input); });
}

function positionPalette() {
  if (!paletteMode || !win) return;
  const [w, h] = win.getContentSize();
  if (paletteMode === 'find') {
    const sp = space();
    const idx = sp.split && sp.split.focus === 'b' ? 1 : 0;
    const r = paneRects[idx] || { x: 0, y: 0, width: w, height: h };
    palette.setBounds({ x: Math.max(0, r.x + r.width - 384), y: r.y + 6, width: 380, height: 72 });
  } else {
    palette.setBounds({ x: 0, y: 0, width: w, height: h });
  }
}

function showPalette(opts) {
  if (!win || !palette) return;
  if (opts.mode === 'find' && !activeWC()) return;
  switcher = null;
  clearTimeout(paletteOff);
  paletteMode = opts.mode === 'find' ? 'find' : opts.mode === 'auth' ? 'auth' : 'palette';
  positionPalette();
  win.contentView.addChildView(palette, ON_TOP);
  palette.webContents.send('palette:open', {
    ...opts,
    engine: (ENGINES[S().settings.searchEngine] || ENGINES.google).name,
    platform: process.platform,
  });
  palette.webContents.focus();
}

let paletteOff = null;
function hidePalette({ submitted = false } = {}) {
  if (!paletteMode) return;
  if (paletteMode === 'find') { const wc = activeWC(); if (wc) wc.stopFindInPage('clearSelection'); }
  const wasAuth = paletteMode === 'auth';
  paletteMode = null;
  if (wasAuth && !submitted && authActive) setTimeout(() => finishAuth(authActive && authActive.id, null), 0);
  if (!submitted) pendingSplit = false;
  switcher = null;
  // It fades out over the page; the page has the keyboard again straight away.
  palette.webContents.send('palette:close');
  clearTimeout(paletteOff);
  paletteOff = setTimeout(() => {
    if (paletteMode || !win || win.isDestroyed()) return;
    try { win.contentView.removeChildView(palette); } catch { /* not attached */ }
  }, 130);
  const wc = activeWC();
  if (wc) wc.focus(); else win.webContents.focus();
}

function paletteSubmit({ result, mode }) {
  const split = pendingSplit;
  hidePalette({ submitted: true });
  pendingSplit = false;
  if (!result) return;
  let url = null;
  switch (result.kind) {
    case 'tab':
      if (split) return toggleSplit(result.id);
      return selectTab(result.id);
    case 'command':
      return runCommand(result.id);
    case 'password':
      return copyPassword(result.id);
    case 'password-delete':
      return deletePassword(result.id);
    case 'passkey-delete':
      return deletePasskey(result.id);
    case 'download':
      return openDownload(result.id);
    case 'extension':
      return extensionMenu(result.id);
    case 'archived': {
      const i = S().archive.findIndex(a => a.url === result.url && a.closedAt === result.closedAt);
      if (i >= 0) S().archive.splice(i, 1);
      url = result.url;
      break;
    }
    case 'search': url = searchUrl(result.text); break;
    case 'url': case 'history': url = result.url; break;
    default: return;
  }
  if (!url) return;
  if (mode === 'edit' && activeItem() && !split) navigate(activeId(), url);
  else openTab(url, { split });
}

function find({ text, forward = true, next = false }) {
  const wc = activeWC();
  if (!wc) return;
  if (!text) { wc.stopFindInPage('clearSelection'); return; }
  wc.findInPage(text, { forward, findNext: !next });
}

const COMMANDS = [
  { id: 'new-space', title: 'New Space' },
  { id: 'new-private-tab', title: 'New Private Tab', key: '⇧N' },
  { id: 'close-private', title: 'Close Private Space' },
  { id: 'check-updates', title: 'Check for Updates' },
  { id: 'toggle-update-checks', title: 'Automatic Update Checks On/Off' },
  { id: 'get-extensions', title: 'Get Extensions (Chrome Web Store)' },
  { id: 'show-extensions', title: 'Show Extensions' },
  { id: 'load-extension', title: 'Load Unpacked Extension…' },
  { id: 'rename-space', title: 'Rename Space' },
  { id: 'toggle-sidebar', title: 'Keep Sidebar Open On/Off', key: 'S' },
  { id: 'split', title: 'Split View', key: '\\' },
  { id: 'open-mini', title: 'New Small Window', key: '⌥N' },
  { id: 'paste-and-go', title: 'Open What’s on the Clipboard', key: '⌥V' },
  { id: 'copy-markdown', title: 'Copy URL as Markdown', key: '⌥⇧C' },
  { id: 'float-video', title: 'Float This Video' },
  { id: 'toggle-auto-pip', title: 'Float Videos When Leaving a Tab On/Off' },
  { id: 'toggle-link-previews', title: 'Preview Links From Pinned Tabs On/Off' },
  { id: 'toggle-small-window', title: 'Open Links From Other Apps in a Small Window On/Off' },
  { id: 'copy-url', title: 'Copy URL', key: '⇧C' },
  { id: 'pin-tab', title: 'Pin or Unpin Tab', key: 'D' },
  { id: 'favorite', title: 'Add Tab to Favorites' },
  { id: 'new-folder', title: 'New Folder' },
  { id: 'clear-today', title: 'Clear Unpinned Tabs', key: '⇧K' },
  { id: 'show-archive', title: 'Show Archived Tabs' },
  { id: 'reopen-tab', title: 'Reopen Closed Tab', key: '⇧T' },
  { id: 'find', title: 'Find in Page', key: 'F' },
  { id: 'import-arc', title: 'Import from Arc' },
  { id: 'import-arc-file', title: 'Import Arc Export File…' },
  { id: 'move-in', title: 'Bring Sign-Ins From Arc and the Earlier Drift…' },
  { id: 'archive-12', title: 'Auto-archive Tabs After 12 Hours' },
  { id: 'archive-24', title: 'Auto-archive Tabs After 24 Hours' },
  { id: 'archive-168', title: 'Auto-archive Tabs After 7 Days' },
  { id: 'archive-720', title: 'Auto-archive Tabs After 30 Days' },
  { id: 'archive-0', title: 'Never Auto-archive Tabs' },
  ...Object.entries(ENGINES).map(([k, e]) => ({ id: 'engine-' + k, title: `Search with ${e.name}` })),
  { id: 'toggle-suggestions', title: 'Search Suggestions On/Off' },
  { id: 'toggle-adblock', title: 'Ad Blocker On/Off' },
  { id: 'show-passwords', title: 'Show Saved Passwords' },
  { id: 'delete-password', title: 'Delete a Saved Password' },
  { id: 'export-passwords', title: 'Export Passwords to a File' },
  { id: 'add-passkey', title: 'Add a Passkey for This Site…' },
  { id: 'show-passkeys', title: 'Show Saved Passkeys' },
  { id: 'toggle-passkeys', title: 'Save and Use Passkeys in Drift On/Off' },
  { id: 'show-downloads', title: 'Show Downloads' },
  { id: 'toggle-ask-downloads', title: 'Ask Where to Save Downloads On/Off' },
  { id: 'choose-download-folder', title: 'Choose Download Folder…' },
  { id: 'save-page', title: 'Save Page As…' },
  { id: 'print', title: 'Print…', key: 'P' },
  { id: 'toggle-site-adblock', title: 'Ad Blocker for This Site On/Off' },
  { id: 'theater', title: 'Best Picture for This Site (Safari’s Video Engine) On/Off' },
  { id: 'open-in-safari', title: 'Open Page in Safari' },
  { id: 'open-in-chrome', title: 'Open Page in Google Chrome' },
  { id: 'open-in-firefox', title: 'Open Page in Firefox' },
  { id: 'sleep-now', title: 'Sleep All Background Tabs Now' },
  { id: 'sleep-10', title: 'Sleep Inactive Tabs After 10 Minutes' },
  { id: 'sleep-30', title: 'Sleep Inactive Tabs After 30 Minutes' },
  { id: 'sleep-60', title: 'Sleep Inactive Tabs After 1 Hour' },
  { id: 'sleep-0', title: 'Never Sleep Tabs' },
  { id: 'toggle-battery-saver', title: 'Battery Saver On/Off' },
  { id: 'allow-notifications', title: 'Allow Notifications for This Site' },
  { id: 'reset-permissions', title: 'Reset Permissions for This Site' },
  { id: 'default-browser', title: 'Make Drift the Default Browser' },
  { id: 'open-downloads', title: 'Open Downloads Folder' },
  { id: 'clear-history', title: 'Clear Browsing History' },
  { id: 'reset-site', title: 'Reset This Site (Fixes Sign-In Errors)…' },
  { id: 'clear-site-data', title: 'Clear Cookies and Site Data' },
  { id: 'devtools', title: 'Developer Tools' },
];

function commandHint(id) {
  const s = S().settings;
  if (id.startsWith('archive-')) return Number(id.slice(8)) === (s.archiveAfterHours || 0) ? 'Current' : '';
  if (id.startsWith('engine-')) return id.slice(7) === s.searchEngine ? 'Current' : '';
  if (id === 'toggle-adblock') return s.adblock ? 'On' : 'Off';
  if (id === 'toggle-auto-pip') return s.autoPip ? 'On' : 'Off';
  if (id === 'toggle-link-previews') return s.linkPreviews ? 'On' : 'Off';
  if (id === 'toggle-small-window') return s.smallWindow ? 'On' : 'Off';
  if (id === 'toggle-suggestions') return s.searchSuggestions ? 'On' : 'Off';
  if (id.startsWith('sleep-') && id !== 'sleep-now') return Number(id.slice(6)) === (Number(s.sleepAfterMinutes) || 0) ? 'Current' : '';
  if (id === 'toggle-battery-saver') return s.batterySaver ? (onBattery ? 'On · on battery now' : 'On') : 'Off';
  if (id === 'show-passwords' || id === 'delete-password') return loginStore ? String(loginStore.list().length) : '';
  if (id === 'show-passkeys') return passkeys ? (passkeys.locked ? 'Locked' : `${passkeys.list().length}`) : '';
  if (id === 'toggle-passkeys') return s.passkeys === false ? 'Off' : 'On';
  if (id === 'toggle-ask-downloads') return s.askWhereToSave === false ? 'Off' : 'On';
  if (id === 'toggle-update-checks') return s.checkUpdates === false ? 'Off' : 'On';
  if (id === 'check-updates') return update ? 'Update available' : `Drift ${app.getVersion()} · Chromium ${process.versions.chrome}`;
  if (id === 'show-extensions') return String(extensionList.length);
  if (id === 'close-private') return S().spaces.some(x => x.private) ? '' : 'None open';
  if (id === 'show-downloads') return downloads ? String(downloads.list.length) : '';
  if (id === 'choose-download-folder') return downloads ? path.basename(downloads.folders().fixed) : '';
  if (id === 'theater') { const it = activeItem(); return it && isWebUrl(it.url) ? (inSafariEngine(it.url) ? 'On here' : 'Off here') : ''; }
  if (id === 'toggle-site-adblock') { const it = activeItem(); return it && isWebUrl(it.url) ? (adblockOffFor(it.url, activeWC()) ? 'Off here' : 'On here') : ''; }
  return '';
}

function buildResults(text) {
  const q = text.trim();
  const ql = q.toLowerCase();
  const out = [];
  const tabResult = (t) => ({
    kind: 'tab', id: t.id, title: t.customTitle || t.title || t.url, url: t.url, favicon: store.iconSrc(t.favicon),
  });

  if (!q) {
    const sp = space();
    for (const id of recent.get(sp.id) || []) {
      const f = store.find(id);
      if (f && f.item.type === 'tab' && id !== sp.activeTabId) out.push(tabResult(f.item));
      if (out.length >= 6) break;
    }
    return out;
  }

  if (ql.startsWith('extensions:')) {
    return extensionList.map(x => ({ kind: 'extension', id: x.id, title: x.name, url: `${x.version}${x.enabled ? '' : ' · off'}` }));
  }

  if (ql.startsWith('downloads:')) {
    const rest = ql.slice(10).trim();
    return downloads.list
      .filter(d => !rest || d.name.toLowerCase().includes(rest))
      .slice(0, 50)
      .map(d => ({ kind: 'download', id: d.id, title: d.name, url: downloads.describe(d), state: d.state }));
  }

  if (ql.startsWith('passkeys:')) {
    const rest = ql.slice(9).trim();
    return (passkeys ? passkeys.list() : [])
      .filter(e => !rest || `${e.rpId} ${e.userName}`.toLowerCase().includes(rest))
      .sort((a, b) => a.rpId.localeCompare(b.rpId))
      .map(e => ({ kind: 'passkey-delete', id: e.id, title: e.rpId, url: e.userName || e.displayName || '' }));
  }

  for (const [prefix, kind] of [['passwords:', 'password'], ['delete-password:', 'password-delete']]) {
    if (!ql.startsWith(prefix)) continue;
    const rest = ql.slice(prefix.length).trim();
    return (loginStore ? loginStore.list() : [])
      .map(e => ({ e, host: hostOf(e.origin) }))
      .filter(({ e, host }) => !rest || (host + ' ' + e.username).toLowerCase().includes(rest))
      .sort((a, b) => a.host.localeCompare(b.host))
      .slice(0, 60)
      .map(({ e, host }) => ({ kind, id: e.id, title: host, url: e.username || '(no username)' }));
  }

  if (ql.startsWith('archived:')) {
    const rest = ql.slice(9).trim();
    return S().archive
      .filter(a => !rest || ((a.title || '') + ' ' + a.url).toLowerCase().includes(rest))
      .slice(0, 40)
      .map(a => ({ kind: 'archived', title: a.title || a.url, url: a.url, favicon: store.iconSrc(a.favicon), closedAt: a.closedAt }));
  }

  const tokens = ql.split(/\s+/).filter(Boolean);
  const match = (s) => tokens.every(t => s.includes(t));

  // Commands — float to the top when the text clearly names one.
  const cmds = COMMANDS
    .map(c => {
      const t = c.title.toLowerCase();
      const score = t.startsWith(ql) || t.split(/\s+/).some(w => w.startsWith(ql) && ql.length >= 3) ? 2 : match(t) ? 1 : 0;
      return { c, score };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ c, score }) => ({ kind: 'command', id: c.id, title: c.title, key: c.key, hint: commandHint(c.id), strong: score === 2 }));
  const strongCmds = q.length >= 3 ? cmds.filter(c => c.strong) : [];

  // History, ranked by visits + recency, with "autocomplete" when the text starts a domain.
  const now = Date.now();
  const hist = [];
  for (const e of store.history.values()) {
    const hay = ((e.title || '') + ' ' + e.url).toLowerCase();
    if (!match(hay)) continue;
    const host = prettyUrl(e.url).toLowerCase();
    let score = Math.log2(1 + (e.visits || 1)) * 2 + Math.max(0, 6 - (now - e.last) / 86400e3);
    if (host.startsWith(ql)) score += 20;
    if ((e.url.replace(/^https?:\/\/(www\.)?/, '').toLowerCase()).startsWith(ql)) score += 5;
    hist.push({ e, score, host });
  }
  hist.sort((a, b) => b.score - a.score);

  const top = hist[0];
  const autocomplete = top && top.host.startsWith(ql) && !/\s/.test(q)
    ? { kind: 'history', url: top.e.url, title: top.e.title || top.e.url, primary: true }
    : null;

  out.push(...strongCmds);
  if (autocomplete) out.push(autocomplete);
  if (looksLikeUrl(q)) out.push({ kind: 'url', url: normalizeUrl(q), title: normalizeUrl(q) });
  else out.push({ kind: 'search', text: q, title: q });

  const seen = new Set(out.map(r => r.url).filter(Boolean));
  const privateIds = new Set();
  for (const ps of S().spaces.filter(x => x.private && x.id !== S().activeSpaceId)) {
    const walk = (l) => l.forEach(it => (it.type === 'folder' ? walk(it.children) : privateIds.add(it.id)));
    walk(ps.pinned); walk(ps.today);
  }
  for (const t of store.allTabs().filter(x => !privateIds.has(x.id))) {
    if (out.filter(r => r.kind === 'tab').length >= 5) break;
    if (match(((t.customTitle || '') + ' ' + (t.title || '') + ' ' + t.url).toLowerCase())) {
      out.push(tabResult(t));
      seen.add(t.url);
    }
  }
  out.push(...cmds.filter(c => !strongCmds.includes(c)));
  let h = 0;
  for (const { e } of hist) {
    if (h >= 6) break;
    if (seen.has(e.url)) continue;
    out.push({ kind: 'history', url: e.url, title: e.title || e.url });
    seen.add(e.url);
    h++;
  }
  let a = 0;
  for (const x of S().archive) {
    if (a >= 3) break;
    if (seen.has(x.url) || !match(((x.title || '') + ' ' + x.url).toLowerCase())) continue;
    out.push({ kind: 'archived', title: x.title || x.url, url: x.url, favicon: store.iconSrc(x.favicon), closedAt: x.closedAt });
    seen.add(x.url);
    a++;
  }
  return out;
}

async function fetchSuggestions(text) {
  if (!S().settings.searchSuggestions) return [];
  const q = String(text || '').trim();
  if (!q || looksLikeUrl(q) || q.length > 200) return [];
  const enc = encodeURIComponent(q);
  const url = S().settings.searchEngine === 'duckduckgo'
    ? `https://duckduckgo.com/ac/?type=list&q=${enc}`
    : `https://suggestqueries.google.com/complete/search?client=firefox&ie=utf-8&oe=utf-8&q=${enc}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await net.fetch(url, { signal: ctrl.signal, session: sessionFor(space().profile) });
    const j = await res.json();
    return (Array.isArray(j) && Array.isArray(j[1]) ? j[1] : [])
      .filter(s => typeof s === 'string' && s.toLowerCase() !== q.toLowerCase())
      .slice(0, 4);
  } catch { return []; } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------------------
// Commands (menu, shortcuts and the command bar all land here)
function runCommand(id) {
  const fw = BrowserWindow.getFocusedWindow();
  if (id === 'close-tab' && !fw && engine.call('win.closeOther', {})) return;
  if (fw && fw !== win) {
    const m = [...minis.values()].find(x => x.win === fw);
    if (m) { if (runMiniCommand(m, id)) return; }
    else if (id === 'close-tab') return fw.close(); // a sign-in pop-up: close that, not a tab
  }
  if (id === 'recent-next') return stepSwitcher(1);
  if (id === 'recent-prev') return stepSwitcher(-1);
  if (paletteMode && id === 'close-tab') return hidePalette();
  if (preview && id === 'close-tab') return closePreview();
  if (preview && id === 'copy-url') { clipboard.writeText(preview.view.webContents.getURL()); toast('Copied URL'); return; }

  const wc = activeWC();
  const it = activeItem();
  const sp = space();
  const s = S().settings;
  if (id.startsWith('toggle-mute:')) {
    const tid = id.slice(12);
    const v = views.get(tid);
    if (v) {
      v.webContents.setAudioMuted(!v.webContents.isAudioMuted());
      live[tid] = { ...live[tid], muted: v.webContents.isAudioMuted() };
      changed({ persist: false });
    }
    return;
  }
  if (/^tab-\d$/.test(id)) {
    const t = store.tabsInOrder(sp, { openFoldersOnly: true })[Number(id.slice(4)) - 1];
    if (t) selectTab(t.id);
    return;
  }
  if (id.startsWith('media-')) {
    const [op, tid] = id.split(':');
    if (op === 'media-toggle') return toggleMedia(tid);
    if (op === 'media-float') return floatVideo(tid);
    if (op === 'media-dismiss' && playing.has(tid)) { playing.get(tid).dismissed = true; changed({ persist: false }); }
    return;
  }
  if (/^space-\d$/.test(id)) {
    const target = S().spaces[Number(id.slice(6)) - 1];
    if (target) switchSpace(target.id);
    return;
  }
  if (id.startsWith('archive-')) {
    s.archiveAfterHours = Number(id.slice(8)) || 0;
    toast(s.archiveAfterHours ? `Unpinned tabs archive after ${id === 'archive-168' ? '7 days' : id === 'archive-720' ? '30 days' : s.archiveAfterHours + ' hours'}` : 'Auto-archive is off');
    changed(); autoArchive(); return;
  }
  if (/^sleep-\d+$/.test(id)) {
    s.sleepAfterMinutes = Number(id.slice(6)) || 0;
    toast(s.sleepAfterMinutes ? `Tabs sleep after ${s.sleepAfterMinutes >= 60 ? '1 hour' : s.sleepAfterMinutes + ' minutes'} in the background` : 'Tabs never sleep');
    changed();
    return;
  }
  if (id.startsWith('engine-')) {
    const k = id.slice(7);
    if (ENGINES[k]) { s.searchEngine = k; toast(`Searching with ${ENGINES[k].name}`); changed(); }
    return;
  }
  switch (id) {
    case 'new-tab': return showPalette({ mode: 'new' });
    case 'open-location': return it ? showPalette({ mode: 'edit', text: it.url }) : showPalette({ mode: 'new' });
    case 'close-tab': return it && closeTab(it.id);
    case 'reopen-tab': {
      const a = S().archive.shift();
      if (a) openTab(a.url);
      return;
    }
    case 'toggle-sidebar': s.sidebarVisible = !docked(); side.peek = false; changed(); return layoutViews();
    case 'pin-tab': return it && togglePin(it.id);
    case 'favorite': return it && addFavorite(it.id);
    case 'copy-url': if (it) { clipboard.writeText(it.url); toast('Copied URL'); } return;
    case 'find': return showPalette({ mode: 'find' });
    case 'split': return toggleSplit();
    case 'split-add': return sp.split ? undefined : toggleSplit();
    case 'split-close': return sp.split ? toggleSplit() : undefined;
    case 'split-next': {
      if (!sp.split) return;
      const other = sp.split.focus === 'a' ? sp.split.b : sp.split.a;
      onTabFocus(other); focusSoon(other);
      return;
    }
    case 'open-mini': openMini(); return;
    case 'paste-and-go': {
      Promise.resolve(clipboard.readText()).then((raw) => {
        const text = String(raw || '').trim().slice(0, 2000);
        if (text) openTab(looksLikeUrl(text) ? normalizeUrl(text) : searchUrl(text)); else toast('The clipboard is empty');
      }).catch(() => toast('Couldn’t read the clipboard'));
      return;
    }
    case 'copy-markdown': if (it) { clipboard.writeText(`[${(it.customTitle || it.title || it.url).replace(/([\[\]])/g, '\\$1')}](${it.url})`); toast('Copied URL as Markdown'); } return;
    case 'float-video': return it && floatVideo(it.id);
    case 'toggle-auto-pip': s.autoPip = !s.autoPip; engine.op('setAutoPictureInPicture', { enabled: !!s.autoPip }); toast(s.autoPip ? 'Videos float when you leave their tab' : 'Videos stay in their tab'); return changed();
    case 'toggle-link-previews': s.linkPreviews = !s.linkPreviews; toast(s.linkPreviews ? 'Links from pinned tabs to other sites open in a preview' : 'Links from pinned tabs open as tabs'); return changed();
    case 'toggle-small-window': s.smallWindow = !s.smallWindow; toast(s.smallWindow ? 'Links from other apps open in a small window' : 'Links from other apps open as tabs'); return changed();
    case 'back': case 'forward': case 'reload': case 'hard-reload': return nav(id);
    case 'zoom-in': if (wc) wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5)); return;
    case 'zoom-out': if (wc) wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -5)); return;
    case 'zoom-reset': if (wc) wc.setZoomLevel(0); return;
    case 'next-tab': return cycleTab(1);
    case 'prev-tab': return cycleTab(-1);
    case 'next-space': return cycleSpace(1);
    case 'prev-space': return cycleSpace(-1);
    case 'devtools': if (wc) wc.toggleDevTools(); return;
    case 'new-space': return createSpace();
    case 'new-private-tab': return openPrivate();
    case 'close-private': return closePrivate();
    case 'check-updates': return checkEngineUpdate({ manual: true });
    case 'toggle-update-checks':
      s.checkUpdates = s.checkUpdates === false;
      toast(s.checkUpdates ? 'Drift will check for updates once a day' : 'Automatic update checks are off');
      return changed();
    case 'load-extension': return loadExtensionFromDialog();
    case 'get-extensions': openTab('https://chromewebstore.google.com/category/extensions'); return;
    case 'show-extensions': return void readExtensions().then(() => showPalette({ mode: 'new', text: 'extensions: ', hint: 'Enter opens an extension’s menu' }));
    case 'rename-space': return win.webContents.send('edit', { kind: 'space', id: sp.id });
    case 'new-folder': {
      const folder = newFolder('New Folder');
      sp.pinned.unshift(folder);
      changed();
      setTimeout(() => win.webContents.send('edit', { kind: 'item', id: folder.id }), 80);
      return;
    }
    case 'clear-today': return clearToday();
    case 'show-archive': return setTimeout(() => showPalette({ mode: 'new', text: 'archived: ' }), 30);
    case 'show-passwords': return void loginStore.refresh().then(() => showPalette({ mode: 'new', text: 'passwords: ', hint: 'Enter copies the password (after Touch ID)' }));
    case 'add-passkey': return it && addPasskeyHere(it.url);
    case 'show-passkeys': return setTimeout(() => showPalette({ mode: 'new', text: 'passkeys: ', hint: 'Enter deletes a passkey' }), 30);
    case 'toggle-passkeys': s.passkeys = s.passkeys === false; toast(s.passkeys ? 'Drift saves and uses passkeys' : 'Drift ignores passkey requests'); return changed();
    case 'delete-password': return void loginStore.refresh().then(() => showPalette({ mode: 'new', text: 'delete-password: ', hint: 'Choose a login to delete' }));
    case 'sleep-now': {
      const n = sleepTabs(0);
      toast(n ? `Put ${n} background tab${n === 1 ? '' : 's'} to sleep` : 'No background tabs to put to sleep');
      return;
    }
    case 'export-passwords': return exportPasswords();
    case 'show-downloads': return setTimeout(() => showPalette({ mode: 'new', text: 'downloads: ', hint: 'Enter shows a file in Finder' }), 30);
    case 'toggle-ask-downloads':
      s.askWhereToSave = s.askWhereToSave === false;
      downloads.applyAll();
      toast(s.askWhereToSave ? 'Drift will ask where to save each download' : `Downloads save straight to ${path.basename(downloads.folders().fixed)}`);
      return changed();
    case 'choose-download-folder': {
      dialog.showOpenDialog(win, { title: 'Choose Download Folder', defaultPath: downloads.folders().fixed, properties: ['openDirectory', 'createDirectory'] })
        .then(r => { if (!r.canceled && r.filePaths[0]) { s.downloadDir = r.filePaths[0]; downloads.applyAll(); toast(`Downloads go to ${path.basename(r.filePaths[0])} when Drift doesn’t ask`); changed(); } });
      return;
    }
    case 'save-page': return savePage();
    case 'print': if (wc) wc.print(); return;
    case 'toggle-site-adblock': {
      if (!it || !isWebUrl(it.url)) return;
      const off = toggleSiteAdblock(it.url, wc);
      if (wc) setTimeout(() => { if (!wc.isDestroyed()) wc.reload(); }, 700); // once uBlock knows
      toast(`Ad blocker ${off ? 'off' : 'on'} for ${siteKey(it.url)}${isPrivateTab(it.id) ? ' in the Private space' : ''}`);
      return;
    }
    case 'theater': return it && isWebUrl(it.url) && wc ? toggleSafariEngine(it.url, wc) : undefined;
    case 'open-in-safari': case 'open-in-chrome': case 'open-in-firefox':
      if (it && isWebUrl(it.url)) compat.openInBrowser(id.slice(8), it.url).then(ok => { if (!ok) toast('That browser isn’t installed'); });
      return;
    case 'open-blocked-popup': if (blockedPopup) { blockedPopup.page.op('openBlockedPopup', { popupId: blockedPopup.p.id || '', always: false }); blockedPopup = null; } return;
    case 'toggle-battery-saver':
      s.batterySaver = !s.batterySaver;
      toast(s.batterySaver ? 'Battery Saver on: when unplugged, tabs sleep sooner and the sidebar goes opaque' : 'Battery Saver off');
      changed();
      return;
    case 'import-arc': return importFromArc();
    case 'import-arc-file': return importArcExportFile();
    case 'move-in': return moveIn({ again: true });
    case 'toggle-adblock':
      s.adblock = !s.adblock; changed();
      setupAdblock().then(() => toast(s.adblock ? 'Ad blocker on' : 'Ad blocker off'));
      return;
    case 'toggle-suggestions': s.searchSuggestions = !s.searchSuggestions; toast(`Search suggestions ${s.searchSuggestions ? 'on' : 'off'}`); return changed();
    case 'allow-notifications': {
      if (!it) return;
      const origin = originOf(it.url);
      if (!origin) return;
      if (isPrivateTab(it.id)) privatePerms.set(origin + '|notifications', true); // memory only
      else sitePerms()[origin + '|notifications'] = true;
      if (wc) wc.session.service('ac_site_settings_set', { origin, type: 'notifications', value: 'allow' }).catch(e => console.error('notifications', e));
      engine.call('notify.allow', {});
      toast(`Notifications allowed for ${prettyUrl(it.url)}`); changed();
      if (wc) wc.reload();
      return;
    }
    case 'reset-permissions': {
      if (!it) return;
      const origin = originOf(it.url);
      if (!origin) return;
      if (isPrivateTab(it.id)) {
        for (const k of [...privatePerms.keys()]) if (k.startsWith(origin + '|')) privatePerms.delete(k);
      } else {
        for (const k of Object.keys(sitePerms())) if (k.startsWith(origin + '|')) delete sitePerms()[k];
      }
      if (wc) wc.session.service('ac_site_settings_reset', { origin }).catch(e => console.error('permissions', e));
      toast(`Permissions reset for ${prettyUrl(it.url)}`); changed();
      return;
    }
    case 'default-browser': {
      const ok = app.setAsDefaultProtocolClient('http') && app.setAsDefaultProtocolClient('https');
      toast(ok ? 'Asked your system to make Drift the default browser' : 'Couldn’t change the default browser');
      return;
    }
    case 'open-downloads': shell.openPath(app.getPath('downloads')); return;
    case 'clear-history': store.clearHistory(); toast('History cleared'); return;
    case 'reset-site': return it && isWebUrl(it.url) && wc ? resetSite(it, wc) : undefined;
    case 'clear-site-data': {
      const r = dialog.showMessageBoxSync(win, {
        type: 'warning', buttons: ['Cancel', 'Clear'], defaultId: 0, cancelId: 0,
        message: 'Clear all cookies and site data?', detail: 'You will be signed out of every site.',
      });
      if (r === 1) {
        const profiles = new Set(['Default', ...S().spaces.map(x => x.profile || 'Default')]);
        Promise.all([...profiles].map(p => sessionFor(p).clearStorageData())).then(() => toast('Cookies and site data cleared'));
      }
      return;
    }
    default: return;
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts. On macOS they live in the menu bar; elsewhere we catch keys directly.
const SHORTCUTS = [
  ['new-tab', 'New Tab', 'CmdOrCtrl+T'],
  ['new-private-tab', 'New Private Tab', 'CmdOrCtrl+Shift+N'],
  ['open-location', 'Open Location…', 'CmdOrCtrl+L'],
  ['close-tab', 'Close Tab', 'CmdOrCtrl+W'],
  ['reopen-tab', 'Reopen Closed Tab', 'CmdOrCtrl+Shift+T'],
  ['toggle-sidebar', 'Keep Sidebar Open', 'CmdOrCtrl+S'],
  ['split', 'Split View', 'CmdOrCtrl+\\'],
  ['pin-tab', 'Pin / Unpin Tab', 'CmdOrCtrl+D'],
  ['copy-url', 'Copy URL', 'CmdOrCtrl+Shift+C'],
  ['find', 'Find…', 'CmdOrCtrl+F'],
  ['back', 'Back', 'CmdOrCtrl+['],
  ['forward', 'Forward', 'CmdOrCtrl+]'],
  ['reload', 'Reload', 'CmdOrCtrl+R'],
  ['hard-reload', 'Hard Reload', 'CmdOrCtrl+Shift+R'],
  ['zoom-in', 'Zoom In', 'CmdOrCtrl+='],
  ['zoom-out', 'Zoom Out', 'CmdOrCtrl+-'],
  ['zoom-reset', 'Actual Size', 'CmdOrCtrl+0'],
  ['next-tab', 'Next Tab', 'CmdOrCtrl+Alt+Down'],
  ['prev-tab', 'Previous Tab', 'CmdOrCtrl+Alt+Up'],
  ['next-space', 'Next Space', 'CmdOrCtrl+Alt+Right'],
  ['prev-space', 'Previous Space', 'CmdOrCtrl+Alt+Left'],
  ['devtools', 'Developer Tools', isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I'],
  ['open-mini', 'New Small Window', 'CmdOrCtrl+Alt+N'],
  ['print', 'Print…', 'CmdOrCtrl+P'],
  ['clear-today', 'Clear Unpinned Tabs', 'CmdOrCtrl+Shift+K'],
  ['copy-markdown', 'Copy URL as Markdown', 'CmdOrCtrl+Alt+Shift+C'],
  ['paste-and-go', 'Open What’s on the Clipboard', 'CmdOrCtrl+Alt+V'],
  ['theater', 'Best Picture for This Site On/Off', 'CmdOrCtrl+Alt+T'],
];
const EXTRA_KEYS = [
  ['recent-next', 'Ctrl+Tab'], ['recent-prev', 'Ctrl+Shift+Tab'], ['zoom-in', 'CmdOrCtrl+Plus'],
  ['next-tab', 'CmdOrCtrl+Shift+]'], ['prev-tab', 'CmdOrCtrl+Shift+['],
  ['split-add', 'Ctrl+Shift+='], ['split-close', 'Ctrl+Shift+-'], ['split-next', 'Ctrl+Shift+\\'],
  ...Array.from({ length: 9 }, (_, i) => [`tab-${i + 1}`, `CmdOrCtrl+${i + 1}`]),
  ...(isMac ? [] : [['reload', 'F5'], ['devtools', 'F12'], ['back', 'Alt+Left'], ['forward', 'Alt+Right']]),
  ...Array.from({ length: 9 }, (_, i) => [`space-${i + 1}`, isMac ? `Ctrl+${i + 1}` : `Alt+${i + 1}`]),
];
const KEYNAMES = { down: 'arrowdown', up: 'arrowup', left: 'arrowleft', right: 'arrowright', plus: '+' };
const BINDINGS = [...SHORTCUTS.map(([id, , a]) => [id, a]), ...EXTRA_KEYS].map(([id, accel]) => {
  const parts = accel.split('+');
  let key = parts.pop();
  if (key === '' && accel.endsWith('++')) key = '+';
  const mods = new Set(parts.map(p => p.toLowerCase()));
  return {
    id,
    key: KEYNAMES[key.toLowerCase()] || key.toLowerCase(),
    cmd: mods.has('cmdorctrl') || mods.has('cmd'),
    ctrl: mods.has('ctrl') || mods.has('cmdorctrl'),
    alt: mods.has('alt'),
    shift: mods.has('shift'),
  };
});

function handleKeyInput(e, input) {
  if (switcher && ((input.type === 'keyUp' && input.key === 'Control') || (input.type === 'keyDown' && !input.control && input.key !== 'Control'))) {
    e.preventDefault();
    if (input.key === 'Escape') hidePalette(); else commitSwitcher();
    return;
  }
  if (isMac || input.type !== 'keyDown' || input.meta) return;
  const key = String(input.key || '').toLowerCase();
  for (const b of BINDINGS) {
    if (b.key === key && b.ctrl === !!input.control && b.alt === !!input.alt && (b.shift === !!input.shift || b.key === '+')) {
      e.preventDefault();
      runCommand(b.id);
      return;
    }
  }
}

const RESERVED = new Set(['new-tab', 'new-private-tab', 'close-tab', 'reopen-tab', 'recent-next', 'recent-prev', 'toggle-sidebar', 'open-location', 'next-space', 'prev-space', 'next-tab', 'prev-tab', ...Array.from({ length: 9 }, (_, i) => `space-${i + 1}`)]);
const ARROWS = { '\uF700': 'arrowup', '\uF701': 'arrowdown', '\uF702': 'arrowleft', '\uF703': 'arrowright', '\t': 'tab', '\u0019': 'tab' };
engine.answer('reservedKey', (q) => {
  const k = q.event || q;
  const flags = Number(k.modifiers) || 0; // NSEventModifierFlags
  const raw = String(k.unshiftedKey || k.charactersIgnoringModifiers || k.key || '').toLowerCase();
  const key = ARROWS[raw] || ARROWS[raw.toUpperCase()] || raw;
  const cmd = !!(flags & (1 << 20)); const ctrl = !!(flags & (1 << 18)); const alt = !!(flags & (1 << 19)); const shift = !!(flags & (1 << 17));
  if (cmd && key === 'q') return true;
  return BINDINGS.some(b => RESERVED.has(b.id) && b.key === key && b.alt === alt && b.shift === shift && (b.cmd ? cmd && !ctrl : ctrl && !cmd));
});

let menuSignature = '';
function maybeRebuildMenu() {
  if (!isMac) return;
  const sig = S().spaces.map(s => s.id + s.name + s.icon).join('|') + S().activeSpaceId + docked();
  if (sig !== menuSignature) { menuSignature = sig; buildMenu(); }
}

function buildMenu() {
  if (!isMac) { Menu.setApplicationMenu(null); return; }
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate()));
}

// On macOS, keyboard shortcuts only work if they're in the menu bar. Any shortcut not placed
// in a menu below is added as a hidden item, so a new shortcut can't silently stop working.
function menuTemplate() {
  const placed = new Set();
  const item = (id) => {
    const s = SHORTCUTS.find(x => x[0] === id);
    placed.add(id);
    return { label: s[1], accelerator: s[2], click: () => runCommand(id), ...(id === 'toggle-sidebar' ? { type: 'checkbox', checked: docked() } : {}) };
  };
  const hidden = EXTRA_KEYS.filter(([id]) => !id.startsWith('space-')).map(([id, accel]) => ({
    label: id, accelerator: accel, visible: false, acceleratorWorksWhenHidden: true, click: () => runCommand(id),
  }));
  const template = [
    {
      label: 'Drift',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Make Drift the Default Browser', click: () => runCommand('default-browser') },
        { label: 'Import from Arc…', click: () => runCommand('import-arc') },
        { label: 'Import Arc Export File…', click: () => runCommand('import-arc-file') },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [item('new-tab'), item('open-mini'), item('new-private-tab'), item('open-location'), item('reopen-tab'), { type: 'separator' }, item('print'), { type: 'separator' }, item('close-tab')],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' }, { role: 'selectAll' },
        { type: 'separator' }, item('find'), item('copy-url'), item('copy-markdown'),
      ],
    },
    {
      label: 'View',
      submenu: [
        item('toggle-sidebar'), item('split'), { type: 'separator' },
        item('reload'), item('hard-reload'), { type: 'separator' },
        item('zoom-in'), item('zoom-out'), item('zoom-reset'), { type: 'separator' },
        { role: 'togglefullscreen' }, item('devtools'), ...hidden,
      ],
    },
    {
      label: 'Tabs',
      submenu: [item('back'), item('forward'), { type: 'separator' }, item('pin-tab'),
        { label: 'Add to Favorites', click: () => runCommand('favorite') },
        { type: 'separator' }, item('next-tab'), item('prev-tab'),
        { type: 'separator' }, item('clear-today')],
    },
    {
      label: 'Spaces',
      submenu: [
        ...S().spaces.map((sp, i) => ({
          label: `${sp.icon} ${sp.name}`, type: 'radio', checked: sp.id === S().activeSpaceId,
          accelerator: i < 9 ? `Ctrl+${i + 1}` : undefined, click: () => switchSpace(sp.id),
        })),
        { type: 'separator' }, item('next-space'), item('prev-space'), { type: 'separator' },
        { label: 'New Space', click: () => createSpace() },
      ],
    },
    { role: 'windowMenu' },
  ];
  const missing = SHORTCUTS.filter(([id]) => !placed.has(id)).map(([id, label, accel]) => ({
    label, accelerator: accel, visible: false, acceleratorWorksWhenHidden: true, click: () => runCommand(id),
  }));
  if (missing.length) template.find(m => m.label === 'View').submenu.push(...missing);
  return template;
}

// ---------------------------------------------------------------------------
// Context menus
function sidebarContextMenu(p) {
  let tpl = [];
  const sep = { type: 'separator' };
  if (p.kind === 'item') {
    const f = store.find(p.id);
    if (!f) return;
    const it = f.item;
    if (it.type === 'folder') {
      tpl = [
        { label: 'Rename Folder', click: () => win.webContents.send('edit', { kind: 'item', id: it.id }) },
        { label: it.open ? 'Collapse' : 'Expand', click: () => { it.open = !it.open; changed(); } },
        sep,
        { label: 'Ungroup', click: () => { f.list.splice(f.index, 1, ...it.children); changed(); } },
        { label: 'Delete Folder and Tabs', click: () => {
          const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Cancel', 'Delete'], defaultId: 1, cancelId: 0, message: `Delete “${it.title}” and everything in it?` });
          if (r === 1) deleteItem(it.id);
        } },
      ];
    } else {
      const otherSpaces = S().spaces.filter(s => s.id !== (f.space && f.space.id));
      const aId = activeId();
      tpl = [
        { label: 'Open in Split View', enabled: !!aId && aId !== it.id,
          click: () => { if (space().split) toggleSplit(); toggleSplit(it.id); } },
        { label: 'Copy Link', click: () => { clipboard.writeText(it.url); toast('Copied URL'); } },
        { label: 'Duplicate', click: () => duplicate(it.id) },
        sep,
        f.section === 'today' ? { label: 'Pin Tab', click: () => togglePin(it.id) }
          : f.section === 'pinned' ? { label: 'Unpin Tab', click: () => togglePin(it.id) }
            : { label: 'Remove from Favorites', click: () => { store.move(it.id, { section: 'today', spaceId: space().id, atTop: true }); changed(); } },
        f.section !== 'favorites' ? { label: 'Add to Favorites', click: () => addFavorite(it.id) } : null,
        f.section === 'pinned' && it.homeUrl && it.homeUrl !== it.url
          ? { label: 'Go Back to Pinned URL', click: () => { selectTab(it.id); setTimeout(() => nav('reset'), 60); } } : null,
        f.section === 'pinned' && it.homeUrl !== it.url
          ? { label: 'Make Current Page the Pinned URL', click: () => { it.homeUrl = it.url; changed(); } } : null,
        { label: 'Rename…', click: () => win.webContents.send('edit', { kind: 'item', id: it.id }) },
        f.section !== 'favorites' && otherSpaces.length
          ? { label: 'Move to Space', submenu: otherSpaces.map(s => ({ label: `${s.icon} ${s.name}`, click: () => moveToSpace(it.id, s.id) })) } : null,
        sep,
        f.section === 'today'
          ? { label: 'Close Tab', click: () => closeTab(it.id) }
          : { label: 'Unload Tab', enabled: views.has(it.id), click: () => closeTab(it.id) },
        f.section !== 'today' ? { label: f.section === 'favorites' ? 'Delete Favorite' : 'Delete Pinned Tab', click: () => deleteItem(it.id) } : null,
      ];
    }
  } else if (p.kind === 'space') {
    const sp = store.space(p.id);
    if (!sp) return;
    if (sp.private) {
      Menu.buildFromTemplate([{ label: 'Close Private Space and Delete Its Data', click: () => closePrivate() }]).popup({ window: win });
      return;
    }
    const colorNames = ['Violet', 'Pink', 'Green', 'Amber', 'Blue', 'Purple', 'Coral', 'Slate'];
    tpl = [
      { label: 'Rename Space', click: () => { switchSpace(sp.id); setTimeout(() => win.webContents.send('edit', { kind: 'space', id: sp.id }), 60); } },
      { label: 'Icon', submenu: [
        ...SPACE_ICONS.map(ic => ({ label: ic, type: 'radio', checked: sp.icon === ic, click: () => { sp.icon = ic; changed(); } })),
        sep,
        { label: 'Custom Emoji…', click: () => { switchSpace(sp.id); setTimeout(() => win.webContents.send('edit', { kind: 'space-icon', id: sp.id }), 60); } },
      ] },
      { label: 'Color', submenu: SPACE_COLORS.map((c, i) => ({ label: colorNames[i], type: 'radio', checked: sp.color === c, click: () => { sp.color = c; delete sp.theme; delete sp.strength; changed(); } })) },
      sp.theme ? { label: 'Color Strength', submenu: [['full', 'Full (as Saved in Arc)'], ['medium', 'Medium'], ['soft', 'Soft']].map(([k, label]) => ({
        label, type: 'radio', checked: (sp.strength || 'full') === k, click: () => { if (k === 'full') delete sp.strength; else sp.strength = k; changed(); } })) } : null,
      { label: 'Profile', submenu: [
        ...knownProfiles().map(p => ({ label: p === 'Default' ? 'Default' : p, type: 'radio', checked: (sp.profile || 'Default') === p, click: () => setSpaceProfile(sp.id, p) })),
        sep,
        { label: 'New Separate Profile', click: () => setSpaceProfile(sp.id, newProfileName()) },
      ] },
      sep,
      { label: 'New Space', click: () => createSpace() },
      { label: 'Delete Space…', enabled: S().spaces.length > 1, click: () => deleteSpace(sp.id) },
    ];
  } else if (p.kind === 'pinned') {
    tpl = [{ label: 'New Folder', click: () => runCommand('new-folder') }];
  } else if (p.kind === 'today') {
    tpl = [{ label: 'Clear Unpinned Tabs', click: () => clearToday() }];
  } else if (p.kind === 'favorites') {
    tpl = [{ label: 'Add Current Tab to Favorites', enabled: !!activeItem(), click: () => runCommand('favorite') }];
  }
  tpl = tpl.filter(Boolean);
  if (tpl.length) Menu.buildFromTemplate(tpl).popup({ window: win });
}

const it0 = (id) => { const f = store.find(id); return f && isWebUrl(f.item.url) ? f.item : null; };
// A page's right-click menu is Chromium's own (spelling, images, links, Inspect…). Drift adds these.
engine.hooks.menuItems = (wc, on, value) => {
  if (on === 'selection') {
    const t = value.trim();
    const short = t.slice(0, 30) + (t.length > 30 ? '…' : '');
    return t ? [{ id: 'search', title: `Search for “${short}”`, replaces: 'search' }] : [];
  }
  const url = wc.getURL();
  if (!isWebUrl(url)) return [];
  return [
    { id: 'copy-url', title: 'Copy Page URL' },
    { id: 'reset', title: 'Reset This Site…' },
    ...compat.installedBrowsers().map(b => ({ id: 'in:' + b.id, title: `Open Page in ${b.name}` })),
  ];
};
engine.hooks.menuPicked = (wc, what, text) => {
  const id = wcToTab.get(wc.id);
  if (what === 'search') return void openTab(searchUrl(text.trim()));
  if (what === 'copy-url') { clipboard.writeText(wc.getURL()); return toast('Copied URL'); }
  if (what === 'reset' && it0(id)) return resetSite(it0(id), wc);
  if (what.startsWith('in:')) return compat.openInBrowser(what.slice(3), wc.getURL());
};

// ---------------------------------------------------------------------------
// Import from Arc — spaces (with colours and profiles), tabs, folders, favorites,
// history, bookmarks, and optionally logins (cookies) and saved passwords.
let importing = false;
// A copy of your spaces and tabs from just before an import (the last three are kept).
function backupState() {
  try {
    store.saveNow();
    const dir = path.join(app.getPath('userData'), 'Backups');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['state.json', 'icons.json']) {
      const from = path.join(app.getPath('userData'), f);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')} ${f}`));
    }
    for (const kind of ['state.json', 'icons.json']) {
      fs.readdirSync(dir).filter(f => f.endsWith(' ' + kind)).sort().slice(0, -3).forEach(f => fs.unlinkSync(path.join(dir, f)));
    }
  } catch (e) { console.error('backup failed', e); }
}

// Arc's "Export Data" file. Only ever adds what's missing: matched by space and folder name.
const urlKey = (u) => String(u || '').replace(/\/$/, '');
async function importArcExportFile(file) {
  if (importing) return;
  if (!file) {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose your Arc export', message: 'Choose the file Arc’s “Export Data” saved (Arc_Data_Export.md)',
      properties: ['openFile'], filters: [{ name: 'Arc export', extensions: ['md', 'markdown', 'txt'] }],
    });
    if (r.canceled || !r.filePaths[0]) return;
    file = r.filePaths[0];
  }
  let list;
  try { list = arc.parseArcExport(fs.readFileSync(file, 'utf8')); } catch (e) {
    dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t import the Arc export', detail: e.message });
    return;
  }
  backupState();
  const st = S();
  const pristine = st.spaces.length === 1 && !st.spaces[0].pinned.length && !st.spaces[0].today.length && !st.favorites.length;
  const got = { spaces: 0, favorites: 0, folders: 0, pinned: 0, today: 0 };
  const mk = (x) => newTab(x.url, { title: x.title || prettyUrl(x.url), homeUrl: x.url, fromExport: true });
  const has = (l, url) => l.some(x => (x.type === 'folder' ? has(x.children, url) : urlKey(x.homeUrl || x.url) === urlKey(url) || urlKey(x.url) === urlKey(url)));
  const folderNamed = (l, title) => {
    for (const x of l) if (x.type === 'folder') { if (x.title.trim() === title) return x; const r = folderNamed(x.children, title); if (r) return r; }
    return null;
  };
  const made = [];
  list.forEach((e, i) => {
    let sp = pristine ? null : st.spaces.find(x => !x.private && x.name.trim().toLowerCase() === e.name.toLowerCase());
    if (!sp) {
      sp = newSpace(e.name, i);
      sp.profile = pristine && i === 0 ? 'Default' : e.name; // each space had its own favorites in Arc
      made.push(sp);
      got.spaces++;
    }
    const profile = sp.profile || 'Default';
    for (const f of e.favorites) {
      if (has(st.favorites.filter(x => (x.profile || 'Default') === profile), f.url)) continue;
      const t = mk(f); t.profile = profile;
      st.favorites.push(t);
      got.favorites++;
    }
    for (const x of e.pinned) {
      if (x.type !== 'folder') { if (!has(sp.pinned, x.url)) { sp.pinned.push(mk(x)); got.pinned++; } continue; }
      let fo = folderNamed(sp.pinned, x.title);
      if (!fo) { fo = newFolder(x.title); fo.open = false; fo.fromExport = true; sp.pinned.push(fo); got.folders++; }
      for (const c of x.children) if (!has(fo.children, c.url)) { fo.children.push(mk(c)); got.pinned++; }
    }
    for (const x of e.today) if (!has(sp.today, x.url)) { const t = mk(x); delete t.homeUrl; sp.today.push(t); got.today++; }
  });
  if (pristine) {
    for (const id of [...views.keys()]) destroyView(id);
    st.spaces = made;
    st.activeSpaceId = made[0].id;
  } else st.spaces.push(...made);
  changed();
  fillIcons({ readArc: true });
  const total = got.spaces + got.favorites + got.folders + got.pinned + got.today;
  const n = (k, one, many) => (got[k] ? `${got[k]} ${got[k] === 1 ? one : many}` : null);
  dialog.showMessageBox(win, {
    type: 'info', message: total ? 'Added from your Arc export' : 'You already have everything in this export',
    detail: total ? [n('spaces', 'space', 'spaces'), n('favorites', 'favorite', 'favorites'), n('folders', 'folder', 'folders'), n('pinned', 'pinned tab', 'pinned tabs'), n('today', 'unpinned tab', 'unpinned tabs')].filter(Boolean).join('\n') : 'Nothing was changed.',
  });
  return got;
}

async function importFromArc() {
  if (importing) return;
  let file = arc.findArcSidebarFile();
  if (!file) {
    const r = await dialog.showOpenDialog(win, {
      title: 'Find your Arc data',
      message: 'Choose StorableSidebar.json (in ~/Library/Application Support/Arc, or in your backup of that folder), or the file Arc’s “Export Data” saved.',
      properties: ['openFile', 'showHiddenFiles'],
      filters: [{ name: 'Arc data', extensions: ['json', 'md', 'markdown', 'txt'] }],
    });
    if (r.canceled || !r.filePaths[0]) return;
    file = r.filePaths[0];
    if (!/\.json$/i.test(file)) return importArcExportFile(file);
  }
  let data;
  try { data = arc.importArcFile(file, { machineId: await arc.machineId() }); } catch (e) {
    dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t import from Arc', detail: e.message });
    return;
  }

  const st0 = S();
  const reimport = st0.spaces.some(x => x.arcId);
  // Arc has shut down: if its file has been emptied, updating from it would remove the tabs
  // you imported earlier. Stop instead.
  const countTabs = (l) => l.reduce((n, x) => n + (x.type === 'folder' ? countTabs(x.children) : 1), 0);
  const inArc = data.spaces.reduce((n, x) => n + countTabs(x.pinned), 0) + Object.values(data.favorites).reduce((n, l) => n + l.length, 0);
  const mine = (l) => l.reduce((n, x) => n + (x.type === 'folder' ? mine(x.children) : x.fromArc ? 1 : 0), 0);
  const inDrift = st0.spaces.reduce((n, x) => n + mine(x.pinned.filter(it => !it.arcBookmarks)), 0) + mine(st0.favorites);
  if (reimport && inDrift >= 5 && inArc < inDrift * 0.4) {
    dialog.showMessageBox(win, {
      type: 'warning', message: 'Arc’s data looks incomplete, so nothing was changed',
      detail: `Arc’s folder now has ${inArc} pinned tabs and favorites, but you already have ${inDrift} from Arc in Drift. Updating would have removed the rest.\n\nIf you have a backup of Arc’s folder or an Arc export file, use “Import Arc Export File…” instead.`,
    });
    return;
  }
  const running = await arc.isArcRunning();
  const { response: choice } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Cancel', 'Import Without Logins', 'Import Everything'],
    defaultId: 2, cancelId: 0,
    message: `${reimport ? 'Update' : 'Import'} ${data.spaces.length} space${data.spaces.length === 1 ? '' : 's'} from Arc`,
    detail: (running ? '⚠︎ Arc is open. For the most complete import, quit Arc first (⌘Q in Arc), then click Import.\n\n' : '')
      + (reimport ? 'You’ve imported from Arc before: those spaces are updated, not duplicated, and tabs you added in Drift are kept.\n\n' : '')
      + 'Brings over spaces, pinned tabs, folders, favorites, unpinned tabs, history and bookmarks.\n\n'
      + '“Import Everything” also brings your logins (so you stay signed in) and saved passwords. '
      + 'macOS will ask to let “security” use “Arc Safe Storage” from your keychain: enter your Mac password and click Allow.',
  });
  if (choice === 0) return;
  toast('Importing from Arc…');
  let report;
  try { report = await applyArc({ file, data, logins: choice === 2 }); } finally { changed(); }
  dialog.showMessageBox(win, { type: 'info', message: 'Imported from Arc', detail: report.join('\n') });
}

// Puts Arc's spaces, tabs, folders and favorites into Drift. `file` is Arc's own sidebar file
// when its folder is on this Mac: icons, history, bookmarks and logins come from there.
// `exact`: the favorites of Arc's spaces become exactly Arc's; any others there go to the archive.
async function applyArc({ file, data, logins, exact = false }) {
  backupState();
  importing = true;
  const reimport = S().spaces.some(x => x.arcId);
  const report = [];
  if (file) try { arc.attachFavicons(file, data); } catch (e) { console.error('favicon import failed', e); }
  const st0 = S();
  let profilesUsed = ['Default'];
  let arcProfiles = [];
  try {
    const st = S();
    const pristine = !reimport && st.spaces.length === 1 && !st.spaces[0].pinned.length && !st.spaces[0].today.length && !st.favorites.length;
    // `reuse` maps URL → an existing imported tab, so tabs that are open keep their page.
    const mkWith = (reuse) => {
      const mk = (x) => {
        if (x.type === 'folder') {
          const fo = newFolder(x.title, x.children.map(mk));
          fo.open = !!x.open;
          fo.fromArc = true;
          return fo;
        }
        const old = reuse && reuse.get(x.url);
        if (old) {
          reuse.delete(x.url);
          Object.assign(old, { homeUrl: x.url, customTitle: x.customTitle, fromArc: true });
          if (!old.customTitle) delete old.customTitle;
          if (x.favicon && needsIcon(old)) old.favicon = store.iconRef(x.favicon);
          return old;
        }
        return newTab(x.url, { title: x.title || prettyUrl(x.url), customTitle: x.customTitle, homeUrl: x.url, fromArc: true, favicon: store.iconRef(x.favicon) });
      };
      return mk;
    };
    const mk = mkWith(null);
    const walkTabs = (list, fn) => list.forEach(it => (it.type === 'folder' ? walkTabs(it.children, fn) : fn(it)));

    let pinnedCount = 0;
    let todayCount = 0;
    let newSpaces = 0;
    let updatedSpaces = 0;
    const count = (l) => l.forEach(x => (x.type === 'folder' ? count(x.children) : pinnedCount++));
    const fresh = [];
    data.spaces.forEach((s, i) => {
      count(s.pinned);
      todayCount += s.today.length;
      // The same space from an earlier import; failing that, one with its name and profile.
      const named = (x) => !x.arcId && !x.private && x.name.trim() === s.name.trim() && (x.profile || 'Default') === (s.profile || 'Default');
      const existing = pristine ? null : (s.arcId && st.spaces.find(x => x.arcId === s.arcId)) || st.spaces.find(named) || null;
      if (existing && s.arcId) existing.arcId = s.arcId;
      if (!existing) {
        const sp = newSpace(s.name, (pristine ? 0 : st.spaces.length) + fresh.length);
        sp.arcId = s.arcId;
        if (s.icon) sp.icon = s.icon;
        if (s.color) sp.color = s.color;
        if (s.theme) sp.theme = s.theme;
        sp.profile = s.profile || 'Default';
        sp.pinned = s.pinned.map(mk);
        sp.today = s.today.map(x => { const t = mk(x); delete t.homeUrl; return t; });
        fresh.push(sp);
        newSpaces++;
        return;
      }
      // Update a space imported earlier: Arc's pinned tabs replace the previously imported
      // ones; anything you added in Drift stays; unpinned tabs are merged.
      updatedSpaces++;
      existing.name = s.name;
      if (s.icon) existing.icon = s.icon;
      if (s.color) existing.color = s.color;
      if (s.theme) existing.theme = s.theme; else delete existing.theme;
      const reuse = new Map();
      walkTabs(existing.pinned.filter(it => it.fromArc), (t) => { if (t.fromArc && t.homeUrl && !reuse.has(t.homeUrl)) reuse.set(t.homeUrl, t); });
      // Tabs you put into an imported folder yourself are kept too.
      const rescued = [];
      const rescue = (list) => list.forEach(it => {
        if (it.type === 'folder') { if (it.fromArc) rescue(it.children); else rescued.push(it); }
        else if (!it.fromArc) rescued.push(it);
      });
      existing.pinned.filter(it => it.fromArc && it.type === 'folder').forEach(f => rescue(f.children));
      const pinned = s.pinned.map(mkWith(reuse));
      for (const t of reuse.values()) { destroyView(t.id); } // removed in Arc
      const inArcNow = new Set();
      walkTabs(s.pinned, (t) => inArcNow.add(urlKey(t.url)));
      const titles = new Set();
      const noteTitles = (l) => l.forEach(x => { if (x.type === 'folder') { titles.add(x.title.trim()); noteTitles(x.children); } });
      noteTitles(s.pinned);
      // Things the export file added that Arc's folder also has: Arc's version is used.
      const notCovered = (it) => {
        if (it.type !== 'folder') return !(it.fromExport && inArcNow.has(urlKey(it.homeUrl)));
        if (!it.fromExport) return true;
        it.children = it.children.filter(notCovered);
        return it.children.length > 0 || !titles.has(it.title.trim());
      };
      const keep = [...existing.pinned.filter(it => !it.fromArc && !it.arcBookmarks), ...rescued].filter(notCovered);
      existing.pinned = [...pinned, ...keep];
      const haveToday = new Set(existing.today.map(t => t.url));
      for (const x of s.today) if (!haveToday.has(x.url)) { const t = mk(x); delete t.homeUrl; existing.today.push(t); }
      if ((existing.profile || 'Default') !== (s.profile || 'Default')) setSpaceProfile(existing.id, s.profile || 'Default');
    });
    if (fresh.length) {
      if (pristine) {
        for (const id of [...views.keys()]) destroyView(id);
        st.spaces = fresh;
        st.activeSpaceId = fresh[0].id;
      } else st.spaces.push(...fresh);
    }
    // Imported spaces follow Arc's order; spaces made in Drift keep their places.
    const arcOrder = new Map(data.spaces.map((s, i) => [s.arcId, i]));
    const slots = st.spaces.map((s, i) => (arcOrder.has(s.arcId) ? i : -1)).filter(i => i >= 0);
    const sorted = slots.map(i => st.spaces[i]).sort((a, b) => arcOrder.get(a.arcId) - arcOrder.get(b.arcId));
    slots.forEach((slot, k) => { st.spaces[slot] = sorted[k]; });
    profilesUsed = [...new Set(['Default', ...data.spaces.map(s => s.profile || 'Default')])];
    report.push(`${newSpaces} new space${newSpaces === 1 ? '' : 's'}${updatedSpaces ? `, ${updatedSpaces} updated` : ''} (${profilesUsed.length} profile${profilesUsed.length === 1 ? '' : 's'})`);
    report.push(`${pinnedCount} pinned tabs and ${todayCount} unpinned tabs`);

    // Favorites: Arc's current set replaces what an earlier import brought in (open ones keep
    // their page); favorites you added in Drift stay, after Arc's.
    let favCount = 0;
    const favReuse = new Map();
    // An older import may have brought in another Mac's favorites, unmarked: those go too.
    const otherMac = new Set(Object.entries(data.otherFavorites || {}).flatMap(([p, urls]) => urls.map(u => `${p}\n${u}`)));
    for (const f of st.favorites) {
      const key = `${f.profile || 'Default'}\n${f.homeUrl || f.url}`;
      if (f.fromArc || otherMac.has(key)) { f.fromArc = true; favReuse.set(key, f); }
      else if (f.fromExport && !favReuse.has(key)) favReuse.set(key, f);
    }
    const arcFavs = [];
    for (const [prof, list] of Object.entries(data.favorites)) {
      for (const f of list) {
        const key = `${prof}\n${f.url}`;
        const old = favReuse.get(key);
        if (old) {
          favReuse.delete(key);
          Object.assign(old, { homeUrl: f.url, fromArc: true, profile: prof });
          if (f.customTitle) old.customTitle = f.customTitle;
          if (f.favicon && needsIcon(old)) old.favicon = store.iconRef(f.favicon);
          if (!arcFavs.includes(old)) arcFavs.push(old);
          continue;
        }
        if (arcFavs.some(x => (x.profile || 'Default') === prof && (x.homeUrl || x.url) === f.url)) continue;
        const t = mk(f);
        t.profile = prof;
        arcFavs.push(t);
        favCount++;
      }
    }
    const goneFavs = [...favReuse.values()].filter(f => f.fromArc);
    for (const t of goneFavs) { destroyView(t.id); }
    let favRemoved = goneFavs.length;
    let kept = st.favorites.filter(f => !f.fromArc && !arcFavs.includes(f));
    if (exact) {
      // Keep only favorites of spaces you made in Drift yourself, on profiles Arc doesn't use.
      const arcs = new Set(data.spaces.map(x => x.profile || 'Default'));
      const yours = new Set(st.spaces.filter(x => !x.private).map(x => x.profile || 'Default').filter(p => !arcs.has(p)));
      const extra = kept.filter(f => !yours.has(f.profile || 'Default'));
      for (const t of extra) { store.archiveItem(t); destroyView(t.id); }
      kept = kept.filter(f => !extra.includes(f));
      favRemoved += extra.length;
    }
    st.favorites = [...arcFavs, ...kept];
    report.push(`${favCount} new favorites${favRemoved ? `, ${favRemoved} old ones removed` : ''}`
      + (data.skippedFavorites ? ` (${data.skippedFavorites} from another Mac left out)` : ''));

    if (!file) return report;
    let histCount = 0;
    try {
      for (const e of arc.importArcHistory(file)) {
        const cur = store.history.get(e.url);
        if (!cur) { store.history.set(e.url, e); histCount++; }
        else { cur.visits = Math.max(cur.visits, e.visits); cur.last = Math.max(cur.last, e.last); if (!cur.title) cur.title = e.title; }
      }
      store.saveHistory();
    } catch (e) { console.error('history import failed', e); }
    report.push(`${histCount.toLocaleString()} new history entries`);

    // Bookmarks: one collapsed "Arc Bookmarks" folder per profile, replaced on re-import.
    let bmCount = 0;
    arcProfiles = [...new Set([...arc.listProfiles(file), ...profilesUsed])];
    for (const p of arcProfiles) {
      const bms = arc.importArcBookmarks(file, p);
      if (!bms.length) continue;
      for (const sp of st.spaces) {
        const old = sp.pinned.filter(it => it.arcBookmarks === p);
        old.forEach(f => walkTabs([f], (t) => destroyView(t.id)));
        if (old.length) sp.pinned = sp.pinned.filter(it => it.arcBookmarks !== p);
      }
      const target = st.spaces.find(s => (s.profile || 'Default') === p) || st.spaces[0];
      const folder = newFolder('Arc Bookmarks', bms.map(mk));
      folder.open = false;
      folder.arcBookmarks = p;
      target.pinned.push(folder);
      walkTabs(bms, () => bmCount++);
    }
    if (bmCount) report.push(`${bmCount.toLocaleString()} bookmarks`);
    changed();

    if (logins) report.push(...await importArcLogins(file, arcProfiles, profilesUsed));
  } finally {
    importing = false;
    st0.iconTries = {}; // a fresh start for sites that didn't answer before
    fillIcons({ readArc: true });
  }
  return report;
}

// Site logins (cookies) and saved passwords. macOS asks for permission to read Arc's key.
async function importArcLogins(file, arcProfiles, profilesUsed) {
  const report = [];
  let key = null;
  try { key = await arc.getArcKey(); } catch (e) { report.push(`Logins and passwords skipped: ${e.message}`); }
  if (!key) return report;
  let cookieCount = 0;
  let pwList = [];
  for (const p of arcProfiles) {
    if (profilesUsed.includes(p)) {
      try { cookieCount += await sessionFor(p).importCookies(cookiesToBring(p, arc.importArcCookies(file, p, key))); } catch (e) { console.error('cookies', p, e); }
    }
    try { pwList = pwList.concat(arc.importArcPasswords(file, p, key)); } catch (e) { console.error('passwords', p, e); }
  }
  report.push(`${cookieCount.toLocaleString()} site logins (cookies)`);
  report.push(`${(await loginStore.importMany(pwList, [...new Set(profilesUsed)].map(p => sessionFor(p)))).toLocaleString()} new saved passwords`);
  return report;
}

// Arc data prepared in advance (arc-data.json in Drift's folder): install.sh leaves it here and
// Drift brings it in once, the next time it opens. Running install.sh again later doesn't repeat
// it, so changes you've made since are safe.
async function importOnLaunch() {
  const file = path.join(app.getPath('userData'), 'import-on-launch.json');
  if (!fs.existsSync(file)) return;
  const st = S().settings;
  try {
    const seed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!seed || !seed.id || !seed.data || !Array.isArray(seed.data.spaces) || !seed.data.spaces.length) throw new Error('not a Drift import file');
    if ((st.importedSeeds || []).includes(seed.id)) { fs.unlinkSync(file); return; }
    const arcFile = arc.findArcSidebarFile();
    const report = await applyArc({ file: arcFile, data: seed.data, logins: false, exact: seed.exactFavorites === true });
    st.importedSeeds = [...(st.importedSeeds || []), seed.id];
    store.saveNow();
    fs.unlinkSync(file);
    changed();
    const used = [...new Set(['Default', ...seed.data.spaces.map(x => x.profile || 'Default')])];
    const ask = arcFile && used.some(p => !askedLogins.has(p)); // not if that was settled a moment ago
    const more = ask ? ['Bring Logins Too', 'Not Now'] : ['Done'];
    const { response } = await dialog.showMessageBox(win, {
      type: 'info', buttons: more, defaultId: 0, cancelId: more.length - 1, message: 'Your Arc data is in Drift',
      detail: report.join('\n') + (arcFile && !ask ? '' : arcFile
        ? '\n\nArc’s logins and saved passwords are still on this Mac. To bring them over, macOS will ask to let “security” use “Arc Safe Storage”: enter your Mac password and click Allow.'
        : '\n\nArc’s own folder isn’t on this Mac any more, so history, logins and saved passwords couldn’t be brought over.'),
    });
    if (ask && response === 0) {
      const lines = await importArcLogins(arcFile, [...new Set([...arc.listProfiles(arcFile), ...used])], used);
      dialog.showMessageBox(win, { type: 'info', message: 'Logins from Arc', detail: lines.join('\n') });
      const wc = activeWC();
      if (wc) wc.reload();
    }
  } catch (e) {
    console.error('import on launch failed', e);
    try { fs.renameSync(file, file.replace(/\.json$/, '-failed.json')); } catch { /* leave it */ }
    dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t bring in your Arc data', detail: `${e.message}\n\nNothing was lost. Use “Import from Arc” or “Import Arc Export File…” in the command bar instead.` });
  }
}

// The first time this version opens: your sign-ins from the earlier Drift and from Arc, before any
// page loads. macOS asks for each one's key. It can be run again from the command bar.
const askedLogins = new Set(); // profiles whose Arc logins you were asked about since Drift opened
async function moveIn({ again = false } = {}) {
  const st = S();
  if (st.movedIn && !again) return;
  const profiles = [...new Set(['Default', ...st.spaces.filter(x => !x.private).map(x => x.profile || 'Default')])];
  const old = oldProfiles(app.getPath('userData'), profiles, partitionFor);
  const arcFile = arc.findArcSidebarFile();
  if (!old.length && !arcFile) { st.movedIn = Date.now(); store.save(); if (again) toast('Nothing to bring in: there’s no earlier Drift or Arc data on this Mac'); return; }
  const from = [old.length ? 'the earlier Drift' : '', arcFile ? 'Arc' : ''].filter(Boolean);
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Bring Them Over', 'Not Now'], defaultId: 0, cancelId: 1,
    message: `Bring your sign-ins from ${from.join(' and ')}?`,
    detail: `This keeps you signed in to your sites and brings your saved passwords. Nothing leaves this Mac.\n\nmacOS will ask for your Mac’s password ${from.length > 1 ? 'twice, once for each' : 'once'}. Click Always Allow.`,
  });
  if (arcFile) profiles.forEach(p => askedLogins.add(p));
  if (response !== 0) { st.movedIn = Date.now(); store.save(); if (!again) toast('You can do this later: “Bring Sign-Ins From Arc and the Earlier Drift”'); return; }
  toast('Bringing your sign-ins over…');
  const lines = [];
  if (old.length) {
    try {
      await vaultReady;
      const key = await engine.oldKey();
      const r = await fromOldDrift({ userData: app.getPath('userData'), profiles, partitionFor, sessionFor, loginStore, vault, key });
      lines.push(`From the earlier Drift: ${r.cookies.toLocaleString()} site logins (cookies), ${r.passwords.toLocaleString()} passwords`);
    } catch (e) { console.error('earlier Drift', e); lines.push('From the earlier Drift: skipped, because macOS didn’t give access to its key'); }
  }
  if (arcFile) lines.push(...(await importArcLogins(arcFile, [...new Set([...arc.listProfiles(arcFile), ...profiles])], profiles)).map(l => 'From Arc: ' + l));
  st.movedIn = Date.now();
  store.saveNow();
  await dialog.showMessageBox(win, { type: 'info', message: 'Your sign-ins are in Drift', detail: lines.join('\n') });
}
const blockerReady = async (profile) => { const s = sessionFor(profile); await s.load(); return engine.hooks.beforePages(s); };

// Arc's logins only fill gaps: the engine never replaces a cookie by an older one, and a site you
// reset here is left alone.
function cookiesToBring(profile, list) {
  const reset = new Set((S().resetSites || {})[profile] || []);
  return list.filter(c => !reset.has(siteKey(c.url)));
}

// ---------------------------------------------------------------------------
// Sessions (one per profile): permissions, downloads, ad blocking, password autofill
function sitePerms() {
  if (!S().sitePermissions) S().sitePermissions = {};
  return S().sitePermissions;
}
function originOf(url) { try { const u = new URL(url); return u.origin === 'null' ? '' : u.origin; } catch { return ''; } }

const privatePerms = new Map(); // permission choices made in the Private space (memory only)

function sessionFor(profile = 'Default') {
  const key = profile || 'Default';
  if (sessions.has(key)) return sessions.get(key);
  const s = session.fromPartition(partitionFor(key));
  sessions.set(key, s);
  setupSession(s, key === PRIVATE);
  return s;
}

function setupSession(ses, isPrivate = false) {
  const perms = {
    has: (k) => (isPrivate ? privatePerms.has(k) : k in sitePerms()),
    get: (k) => (isPrivate ? privatePerms.get(k) : sitePerms()[k]),
    set: (k, v) => { if (isPrivate) privatePerms.set(k, v); else { sitePerms()[k] = v; store.save(); } },
  };
  const ASK = {
    media: 'use your camera or microphone',
    geolocation: 'use your location',
    notifications: 'use notifications',
    'clipboard-read': 'use your clipboard',
    midi: 'use MIDI devices',
    multipleDownloads: 'download several files',
    localFonts: 'use the fonts on your Mac',
    'idle-detection': 'use idle detection',
    storageAccess: 'use what it saved while you were on other sites',
    windowManagement: 'manage windows on all your displays',
    fileSystem: 'change files on your Mac',
    keyboardLock: 'use your keyboard shortcuts (it will capture keys like ⌘Tab while full screen)',
    protocolHandler: 'open links of a certain type',
    sensors: 'use motion sensors',
    localNetwork: 'look for devices on your network',
    vr: 'use virtual reality devices', ar: 'use augmented reality', handTracking: 'track your hands',
    identityProvider: 'sign you in with another site', webAppInstallation: 'install apps',
    capturedSurfaceControl: 'scroll and zoom what you share', diskQuota: 'keep a lot of data on your Mac',
    cameraPanTiltZoom: 'move and zoom your camera',
  };
  const AUTO_ALLOW = new Set(['pointerLock']);
  const noteMedia = (wc, permission, allow) => {
    if (allow && (permission === 'media' || permission === 'display-capture')) {
      const tid = wcToTab.get(wc.id);
      if (tid) mediaTabs.set(tid, Date.now()); // keep calls alive
    }
  };
  ses.setPermissionRequestHandler(async (wc, permission, cb, details) => {
    if (AUTO_ALLOW.has(permission)) return cb(true);
    if (!ASK[permission]) return cb(false, false);
    const origin = originOf(details.requestingUrl || wc.getURL());
    const key = origin + '|' + permission;
    if (permission === 'notifications') { const say = cb; cb = (yes, keep) => { if (yes) engine.call('notify.allow', {}); say(yes, keep); }; } // now macOS may ask too
    if (origin && perms.has(key)) { noteMedia(wc, permission, !!perms.get(key)); return cb(!!perms.get(key)); }
    let what = ASK[permission];
    if (permission === 'media') {
      const t = details.mediaTypes || [];
      what = t.includes('video') && t.includes('audio') ? 'use your camera and microphone' : t.includes('video') ? 'use your camera' : 'use your microphone';
    }
    const host = prettyUrl(details.requestingUrl || wc.getURL()) || 'This page';
    const { response, checkboxChecked } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Block', 'Allow'], defaultId: 1, cancelId: 0,
      message: `${host} wants to ${what}`,
      checkboxLabel: 'Remember for this site', checkboxChecked: true,
    });
    const allow = response === 1;
    if (origin && checkboxChecked) perms.set(key, allow);
    noteMedia(wc, permission, allow);
    cb(allow, checkboxChecked);
  });
}

// What every profile gets as soon as the engine has it ready.
engine.Session.prepare = (s) => {
  s.op('setFlag', { flag: 'preloadPages', on: false }); // no loading pages you haven't opened: it costs power
  s.op('setFlag', { flag: 'passwordsOffered', on: !s.isPrivate });
  downloads.apply(s);
  s.service('ac_downloads_list', {}).catch(() => {}); // starts the engine's reports about downloads
  // Chrome and Arc come with a list of sites whose videos may start with sound; this engine has none.
  for (const h of ['www', 'music']) s.service('ac_site_settings_set', { origin: `https://${h}.youtube.com`, type: 'sound', value: 'allow' }).catch(e => console.error('sound', e && e.message));
};
engine.on('service', ({ topic, json }) => {
  if (!topic.startsWith('downloads.')) return;
  let d;
  try { d = JSON.parse(json); } catch { return; }
  if (topic === 'downloads.changed' && d.download) {
    const s = [...sessions.values()].find(x => (d.download.offTheRecord ? x.isPrivate : x.folder && path.basename(d.profile || 'Default') === x.folder)) || sessionFor('Default');
    downloads.note(s, d.download);
  }
});

// Sites where you've turned the ad blocker off (stored by registrable domain).
function siteKey(url) {
  try {
    const h = new URL(url).hostname;
    return getDomain(h, { allowPrivateDomains: true }) || h;
  } catch { return ''; }
}
const privateAdblockOff = new Set(); // sites switched off from Private tabs (memory only)
function wcIsPrivate(wc) {
  try { const tid = wc && wcToTab.get(wc.id); return !!(tid && isPrivateTab(tid)); } catch { return false; }
}
// wc (optional): the tab asking. Private tabs also honour their own in-memory list.
function adblockOffFor(url, wc) {
  const k = siteKey(url);
  if (!k) return false;
  if ((S().settings.adblockOffSites || []).includes(k)) return true;
  // Streaming services are left alone: the filter lists change how their players and sign-ins work.
  if (compat.isVideoService(url)) return !(S().settings.adblockOnSites || []).includes(k);
  return privateAdblockOff.has(k) && wcIsPrivate(wc);
}
function toggleSiteAdblock(url, wc) {
  const key = siteKey(url);
  if (!key) return false;
  if (compat.isVideoService(url)) {
    const st = S().settings;
    const on = adblockOffFor(url, wc); // off now, so switch it on
    st.adblockOffSites = (st.adblockOffSites || []).filter(x => x !== key);
    st.adblockOnSites = (st.adblockOnSites || []).filter(x => x !== key).concat(on ? key : []);
    changed();
    updateBlocker();
    return !on;
  }
  const priv = wcIsPrivate(wc);
  const list = priv ? privateAdblockOff : new Set(S().settings.adblockOffSites || []);
  const off = !list.has(key);
  if (off) list.add(key); else list.delete(key);
  if (!priv) S().settings.adblockOffSites = [...list];
  changed();
  updateBlocker();
  return off;
}
function pageUrlOf(wc) {
  try { return wc && !wc.isDestroyed() ? wc.getURL() : ''; } catch { return ''; }
}
// Which sites the blocker leaves alone: yours, and streaming services.
const blockerWants = (s) => ({
  on: !!S().settings.adblock,
  sites: [...new Set([
    ...(S().settings.adblockOffSites || []),
    ...compat.VIDEO_SERVICES.filter(h => !(S().settings.adblockOnSites || []).includes(h)),
    ...privateAdblockOff,
  ])],
});
function makeBlocker() {
  blocker = blocker || new Blocker({
    folder: path.join(process.resourcesPath, 'ublock'),
    open: async (s, url) => { // an engine tab that is never shown
      for (let i = 0; ; i++) {
        engine.TabContents.making++;
        let tab = 0;
        try { tab = engine.call('window', { window: win.engine, op: 'openTab', url, profile: s.profile, foreground: false }); } finally { engine.TabContents.making--; }
        if (tab) return tab;
        if (i > 20) throw new Error('the engine took no new tab');
        await engine.whenRoom();
      }
    },
    close: (tab) => { engine.call('tab', { tab, op: 'closeNow' }); },
    evaluate: async (tab, code) => {
      for (let i = 0; i < 200; i++) { // the page has to be there first
        const info = engine.call('tab', { tab, op: 'info' });
        if (!info) throw new Error('uBlock Origin’s page closed');
        if (!info.loading && String(info.committedUrl).startsWith('chrome-extension:')) break;
        await new Promise(r => setTimeout(r, 25));
      }
      return engine.evaluate(tab, code);
    },
  });
  return blocker;
}
// The private space needs none of its own: the ordinary profile's looks after its pages too.
function startBlocker(s) { if (s.isPrivate) s = sessionFor('Default'); return makeBlocker().add(s, blockerWants(s)).catch(e => { console.error('Ad blocker unavailable:', e && e.message); return false; }); }
// It takes memory in every profile it runs in, so it's only started where there's a page to show.
// That page waits for it, two and a half seconds at most.
engine.hooks.beforePages = (s) => {
  if (!S().settings.adblock) return null;
  const at = s.isPrivate ? sessionFor('Default') : s;
  if (at.guarded && at.guarded === at.alive()) return null;
  at.guarding = at.guarding || Promise.race([startBlocker(at), new Promise(r => setTimeout(r, 2500))]).then(() => { at.guarded = at.alive(); at.guarding = null; });
  return at.guarding;
};
const showsPages = (s) => s.guarded === s.profile || [...views.values()].some(v => v.webContents.session === s || (s === sessions.get('Default') && v.webContents.session.isPrivate));
let blockerTimer = null;
function updateBlocker() { // several changes in a row are sent as one
  clearTimeout(blockerTimer);
  return new Promise((resolve) => { blockerTimer = setTimeout(() => { Promise.all([...sessions.values()].filter(s => !s.isPrivate && s.alive() && showsPages(s)).map(s => startBlocker(s).then(() => { s.guarded = s.alive(); }))).then(resolve); }, 50); }); // the others hear it when they're next loaded
}
async function setupAdblock() { if (S().settings.adblock || blocker) await updateBlocker(); }

// ---------------------------------------------------------------------------
// Passwords. Chromium fills them in and notices new ones; Drift asks whether to keep them.
const savePrompts = new Set();
engine.hooks.passwordPrompt = async (wc, p) => {
  if ((p.state !== 'save' && p.state !== 'update') || !p.origin) return;
  const tid = wcToTab.get(wc.id);
  const answer = (action, username) => engine.call('tab.password', { tab: wc.tab, action, username: username || '' });
  if (tid && isPrivateTab(tid)) { answer('dismiss'); return; } // never from the Private space
  const key = p.origin + '|' + p.username;
  if (savePrompts.has(key)) return;
  savePrompts.add(key);
  try {
    const { response } = await dialog.showMessageBox((tid && minis.has(tid) && minis.get(tid).win) || win, {
      type: 'question',
      buttons: [p.state === 'update' ? 'Update Password' : 'Save Password', 'Not Now', 'Never for This Site'],
      defaultId: 0, cancelId: 1,
      message: p.state === 'update' ? `Update your saved password for ${hostOf(p.origin)}?` : `Save your password for ${hostOf(p.origin)}?`,
      detail: (p.username ? `Username: ${p.username}\n\n` : '') + 'Drift keeps passwords encrypted with a key stored in your Mac’s keychain.',
    });
    if (wc.isDestroyed()) return;
    if (response === 0) { answer(p.state, p.username); toast('Password saved'); loginStore.refresh(); }
    else answer(response === 2 ? (p.state === 'update' ? 'nope' : 'never') : 'dismiss', p.username);
  } finally { savePrompts.delete(key); }
};
engine.hooks.autofillPrompt = (wc, p) => { // addresses and cards: not kept unless you say so
  if (!p || p.closed || !p.id) return;
  dialog.showMessageBox(win, { type: 'question', message: p.title || 'Save this?', detail: [p.message, ...(p.lines || [])].filter(Boolean).join('\n'), buttons: [p.accept || 'Save', p.decline || 'No Thanks'], defaultId: 0, cancelId: 1 })
    .then(({ response }) => { if (!wc.isDestroyed()) wc.op('resolveAutofillPrompt', { promptId: p.id, action: response === 0 ? 'accept' : 'decline' }); });
};

// Touch ID (or a confirmation on Macs without it) before revealing or changing passwords.
async function confirmIdentity(reason, fallbackMessage) {
  return !!(await verifyUser(reason, fallbackMessage));
}
// 'verified' (Touch ID or the Mac's password), 'present' (only clicked Continue, on a computer
// without Touch ID), or null if cancelled.
async function verifyUser(reason, fallbackMessage) {
  try {
    if (isMac && systemPreferences.canPromptTouchID()) {
      await systemPreferences.promptTouchID(reason);
      return 'verified';
    }
  } catch { return null; } // cancelled
  const r = dialog.showMessageBoxSync(win, {
    type: 'question', buttons: ['Cancel', 'Continue'], defaultId: 1, cancelId: 0, message: fallbackMessage,
  });
  return r === 1 ? 'present' : null;
}

// ---------------------------------------------------------------------------
// Passkeys (see passkeys.js). A page asks; Drift checks which site it really is, asks you with
// Touch ID, and answers. One request at a time, and only from a page you're looking at.
let pkBusy = null; // { id, wc, cancelled }
const pkNoticeAt = new Map(); // webContents id -> when "no passkey here" was last shown
let pkVerify = (reason, message) => verifyUser(reason, message); // replaced in tests
const NOT_ALLOWED = { error: 'NotAllowedError' };

function pkPage(e) {
  const wc = e.sender;
  const f = e.senderFrame;
  if (!f || f.parent || wc.isDestroyed()) return null; // top-level pages only
  if (wc.popup) return { wc, origin: f.origin, looking: true, isPrivate: wc.isPrivate, win: null }; // a sign-in window of its own
  const tid = wcToTab.get(wc.id);
  const looking = !!tid && (attached.has(tid) || minis.has(tid) || !!(preview && preview.id === tid));
  return { wc, tid, origin: f.origin, looking, isPrivate: tid ? isPrivateTab(tid) : false, win: (tid && minis.has(tid) && minis.get(tid).win) || win };
}
async function pkHandle(e, req, fn) {
  try {
    if (S().settings.passkeys === false) return { native: true };
    const page = pkPage(e);
    if (!page || !req || typeof req !== 'object' || !isB64u(req.challenge, 4096)) return NOT_ALLOWED;
    const rpId = checkSite(page.origin, req.rpId);
    if (!page.looking || pkBusy) return NOT_ALLOWED;
    await passkeysReady;
    const job = pkBusy = { id: String(req.requestId || ''), wc: page.wc, cancelled: false };
    try {
      const out = await fn({ ...page, rpId, job, gone: () => job.cancelled || page.wc.isDestroyed() || originOf(page.wc.getURL()) !== page.origin });
      return job.cancelled ? NOT_ALLOWED : out;
    } finally { pkBusy = null; }
  } catch (err) {
    if (err instanceof PasskeyError) return { error: err.name, message: err.message };
    console.error('passkey request failed', err);
    return NOT_ALLOWED;
  }
}
function pkStoreReady() {
  if (passkeys.available()) return true;
  toast(passkeys.locked ? 'Your passkeys are locked: macOS didn’t let Drift use its keychain key. Quit and reopen Drift, then click Always Allow.' : 'Passkeys need this Mac’s keychain, which isn’t available to Drift.');
  return false;
}

ipcMain.handle('drift-pk:available', async () => {
  await passkeysReady;
  return { ok: S().settings.passkeys !== false && passkeys.available() && (!isMac || systemPreferences.canPromptTouchID()) };
});
ipcMain.handle('drift-pk:cancel', (e, req) => { if (pkOffer && req && pkOffer.wc === e.sender && pkOffer.id === req.id) pkOffer = null; if (pkBusy && pkBusy.wc === e.sender && req && pkBusy.id === req.id) pkBusy.cancelled = true; });

ipcMain.handle('drift-pk:create', (e, req) => pkHandle(e, req, async (p) => {
  if (req.attachment === 'cross-platform') return { native: true }; // the site wants a USB key
  if (!req.user || !isB64u(req.user.id, 86)) return { error: 'TypeError', message: 'Invalid user id' };
  const algs = Array.isArray(req.algs) ? req.algs : [];
  if (algs.length && !algs.includes(-7)) return { error: 'NotSupportedError', message: 'No supported key type' };
  if (p.isPrivate) { toast('Passkeys aren’t saved from the Private space'); return NOT_ALLOWED; }
  if (!pkStoreReady()) return NOT_ALLOWED;
  const who = cleanText(req.user.name || req.user.displayName) || 'your account';
  const ok = await pkVerify(`save a passkey for ${p.rpId} (${who})`, `Save a passkey for ${p.rpId}?`);
  if (!ok || p.gone()) return NOT_ALLOWED;
  if (ok !== 'verified' && req.userVerification === 'required') { toast(`${p.rpId} needs Touch ID for passkeys`); return NOT_ALLOWED; }
  const exclude = (Array.isArray(req.exclude) ? req.exclude : []).filter(x => isB64u(x, 1400));
  if (exclude.length && passkeys.forSite(p.rpId, exclude).length) {
    toast(`You already have a passkey for this ${p.rpId} account in Drift`);
    return { error: 'InvalidStateError', message: 'A passkey for this account already exists' };
  }
  const { entry, reply } = makePasskey({ origin: p.origin, rpId: p.rpId, rpName: req.rpName, user: req.user, challenge: req.challenge, verified: ok === 'verified' });
  if (!(await passkeys.add(entry))) { toast('Couldn’t save the passkey, so nothing was changed on the site'); return NOT_ALLOWED; }
  toast(`Passkey for ${p.rpId} saved in Drift, on this Mac only. Keep another way to sign in too.`);
  return { ok: reply };
}));

// Sites that sign you in from the name field ask for a passkey as soon as the page opens. If Drift
// has one, it offers it at the bottom of the window; if not, the page just waits, as it expects to.
let pkOffer = null; // { wc, id, use }
ipcMain.handle('drift-pk:known', async (e) => {
  await passkeysReady;
  const page = S().settings.passkeys !== false && passkeys.available() && pkPage(e);
  if (!page) return { ok: false };
  const host = new URL(page.origin).hostname;
  return { ok: passkeys.list().some(x => x.rpId === host || host.endsWith('.' + x.rpId)) };
});
ipcMain.handle('drift-pk:offer', async (e, req) => {
  await passkeysReady;
  const page = pkPage(e);
  if (!page || !req || !passkeys.available() || !isB64u(req.challenge, 4096)) return { wait: true };
  let mine = [];
  try { mine = passkeys.forSite(checkSite(page.origin, req.rpId), (Array.isArray(req.allow) ? req.allow : []).map(a => a && a.id)); } catch { return { wait: true }; }
  if (!mine.length) return { wait: true };
  return new Promise((resolve) => {
    pkOffer = {
      wc: page.wc, id: String(req.requestId || ''),
      use: async () => { const r = await ipcMain.handlers.get('drift-pk:get')(e, req); resolve(r && r.ok ? r : { wait: true }); },
    };
    toast(`Sign in to ${mine[0].rpId}${mine[0].userName ? ` as ${mine[0].userName}` : ''} with your passkey: click here`, { type: 'use-passkey' });
  });
});

ipcMain.handle('drift-pk:get', (e, req) => pkHandle(e, req, async (p) => {
  const allow = (Array.isArray(req.allow) ? req.allow : []).filter(a => a && isB64u(a.id, 1400));
  const mine = passkeys.available() ? passkeys.forSite(p.rpId, allow.map(a => a.id)) : [];
  if (!mine.length) {
    if (passkeys.locked) { pkStoreReady(); return NOT_ALLOWED; }
    return noPasskey(p);
  }
  let entry = mine[0];
  if (mine.length > 1) {
    const pick = await compat.pickFromMenu(Menu, p.win, `Sign in to ${p.rpId} as:`, mine.map(m => ({ label: m.userName || m.displayName || 'Unnamed account', value: m.id })));
    entry = mine.find(m => m.id === pick);
    if (!entry || p.gone()) return NOT_ALLOWED;
  }
  const who = entry.userName || entry.displayName;
  const ok = await pkVerify(`sign in to ${p.rpId}${who ? ` as ${who}` : ''}`, `Sign in to ${p.rpId}${who ? ` as ${who}` : ''}?`);
  if (!ok || p.gone()) return NOT_ALLOWED;
  if (ok !== 'verified' && req.userVerification === 'required') { toast(`${p.rpId} needs Touch ID for passkeys`); return NOT_ALLOWED; }
  const reply = signIn(entry, { origin: p.origin, challenge: req.challenge, verified: ok === 'verified' });
  if (!p.isPrivate) { entry.used = Date.now(); passkeys.save(); }
  return { ok: reply };
}));

// What Drift's script inside a page says (src/page.js). `origin` comes from the engine, not the page.
engine.hooks.message = async (wc, kind, d, { origin, frame, main }) => {
  if (kind === 'drift-passkey' && d && ['create', 'get', 'cancel', 'available', 'known', 'offer'].includes(d.op)) {
    const fn = ipcMain.handlers.get('drift-pk:' + d.op);
    const value = await fn({ sender: wc, senderFrame: { origin, url: wc.getURL(), parent: main ? null : {} } }, d.req);
    if (!wc.isDestroyed()) wc.callFrame(frame, 'drift-answer', { id: d.id, value: value === undefined ? null : value });
  } else if (kind === 'drift-split' && d) {
    const tid = wcToTab.get(wc.id);
    if (!tid || !isWebUrl(d.url)) return;
    if (tid !== activeId() || space().split) openTab(d.url); else openTab(d.url, { split: true });
  } else if (kind === 'drift-media' && d) wc.heardMedia(d, frame);
  else if (kind === 'drift-protected') offerSafariEngine(wc).catch(e => console.error('protected', e));
};

// The site wants a passkey Drift doesn't have. One on your phone or on a USB key works through
// Chromium's own window; one that's only in iCloud Keychain on this Mac opens in Safari alone.
async function noPasskey(p) {
  const last = pkNoticeAt.get(p.wc.id) || 0;
  if (Date.now() - last < 1200) return NOT_ALLOWED; // the page asking again by itself, not you
  const buttons = ['Use a Phone or Security Key', 'Open in Safari', 'Choose Another Way'];
  const { response } = await dialog.showMessageBox(p.win, {
    type: 'info', buttons, defaultId: 0, cancelId: buttons.length - 1,
    message: `Drift has no passkey for ${p.rpId}`,
    detail: 'Passkeys saved in Apple’s Passwords can only be read by browsers Apple has approved. The same passkey on your iPhone works: Drift shows a code to scan with its camera (Bluetooth has to be on, on both).\n\nTo use Touch ID here, sign in another way once, press ⌘T and choose “Add a Passkey for This Site”.',
  });
  pkNoticeAt.set(p.wc.id, Date.now());
  if (p.gone()) return NOT_ALLOWED;
  if (buttons[response] === 'Open in Safari') compat.openInBrowser('safari', p.wc.getURL());
  if (buttons[response] === 'Use a Phone or Security Key') return { native: true };
  return NOT_ALLOWED;
}

// Opens the page where a site lets you create a passkey. Many sites publish its address in a
// standard place (/.well-known/passkey-endpoints); a few big ones are known here.
const PASSKEY_PAGES = {
  'google.com': 'https://myaccount.google.com/signinoptions/passkeys',
  'youtube.com': 'https://myaccount.google.com/signinoptions/passkeys',
  'github.com': 'https://github.com/settings/security',
};
async function passkeyPage(url, get = (u, o) => net.fetch(u, o)) {
  const site = siteKey(url);
  if (!site) return null;
  if (PASSKEY_PAGES[site]) return PASSKEY_PAGES[site];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    for (const host of [...new Set([site, new URL(url).hostname])]) {
      try {
        const res = await get(`https://${host}/.well-known/passkey-endpoints`, { signal: ctrl.signal, credentials: 'omit', redirect: 'error' });
        if (!res.ok) continue;
        const j = JSON.parse((await res.text()).slice(0, 20000));
        const page = [j.enroll, j.manage].find(u => typeof u === 'string' && /^https:/i.test(u) && siteKey(u) === site); // never another site
        if (page) return page;
      } catch { /* not published there */ }
    }
  } finally { clearTimeout(timer); }
  return null;
}
async function addPasskeyHere(url) {
  if (S().settings.passkeys === false) { toast('Passkeys are switched off in Drift'); return; }
  if (!/^https:/i.test(url)) { toast('Open a website first'); return; }
  const page = await passkeyPage(url);
  if (page) { openTab(page); toast('Choose “Create a passkey” here. Drift saves it with Touch ID.'); }
  else toast(`Look for “Passkeys” in ${siteKey(url)}’s security settings. Drift saves it with Touch ID.`);
}

async function deletePasskey(id) {
  const entry = passkeys && passkeys.get(id);
  if (!entry) return;
  const who = entry.userName || 'this account';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Cancel', 'Delete Passkey'], defaultId: 0, cancelId: 0,
    message: `Delete the passkey for ${entry.rpId}?`,
    detail: `${who} won’t be able to sign in with it any more, and it can’t be recovered. Make sure you have another way to sign in.`,
  });
  if (response !== 1 || !(await confirmIdentity(`delete your ${entry.rpId} passkey`, `Delete the passkey for ${entry.rpId}?`))) return;
  await passkeys.remove(id);
  toast('Passkey deleted');
}

// Reading the clipboard is asynchronous in current Electron versions.
function clearClipboardLater(secret, ms = 30000) {
  setTimeout(async () => {
    try { if ((await clipboard.readText()) === secret) await clipboard.clear(); } catch { /* clipboard busy */ }
  }, ms);
}

async function copyPassword(id) {
  const entry = loginStore && loginStore.get(id);
  if (!entry) return;
  const password = await loginStore.reveal(id).catch(() => ''); // macOS asks for Touch ID or your password first
  if (!password) return;
  clipboard.writeText(password);
  toast('Password copied. The clipboard clears in 30 seconds.');
  clearClipboardLater(password);
}

async function deletePassword(id) {
  const entry = loginStore && loginStore.get(id);
  if (!entry) return;
  const host = hostOf(entry.origin);
  if (!(await confirmIdentity(`delete your ${host} password`, `Delete the saved password for ${host}?`))) return;
  await loginStore.remove(id);
  toast('Password deleted');
}

async function exportPasswords() {
  await loginStore.refresh();
  if (!loginStore.list().length) { toast('No saved passwords to export'); return; }
  const r = await dialog.showSaveDialog(win, {
    title: 'Export Passwords',
    defaultPath: path.join(app.getPath('desktop'), 'Drift Passwords.csv'),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (r.canceled || !r.filePath) return;
  try { await loginStore.exportTo(r.filePath); } catch (e) { if (!/reauth|cancel/i.test(e.message)) toast('Couldn’t export the passwords'); return; } // macOS asks for Touch ID first
  dialog.showMessageBox(win, {
    type: 'warning',
    message: 'Passwords exported',
    detail: 'This file holds your passwords unencrypted. Import it into Apple Passwords or another password manager, then move it to the Trash and empty the Trash.',
  });
}

// ---------------------------------------------------------------------------
// Drift's own "can't open this page" screen
const ERROR_PAGE_URL = 'file://' + ERROR_PAGE;
function fromErrorPage(e) {
  const wc = e.sender;
  return wc && wcToTab.has(wc.id) && wc.getURL().startsWith(ERROR_PAGE_URL) ? wc : null;
}
ipcMain.on('drift-err:open-elsewhere', (e, browserId) => {
  const wc = fromErrorPage(e);
  if (!wc) return;
  const url = new URL(wc.getURL()).searchParams.get('url') || '';
  compat.openInBrowser(String(browserId), url).then(ok => { if (!ok) toast('Couldn’t open that browser'); });
});
ipcMain.on('drift-err:adblock-off', (e) => {
  const wc = fromErrorPage(e);
  if (!wc) return;
  const url = new URL(wc.getURL()).searchParams.get('url') || '';
  if (!isWebUrl(url)) return;
  if (!adblockOffFor(url, wc)) toggleSiteAdblock(url, wc);
  setTimeout(() => { if (!wc.isDestroyed()) wc.loadURL(url).catch(() => {}); }, 700);
});

// ---------------------------------------------------------------------------
// Downloads list (type "downloads:" in the command bar)
async function openDownload(id) {
  const d = downloads.get(id);
  if (!d) return;
  if (d.state === 'completed') {
    if (fs.existsSync(d.path)) shell.showItemInFolder(d.path); else toast('That file has been moved or deleted');
  } else if (d.state === 'progressing') {
    const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep Downloading', 'Cancel Download'], defaultId: 0, cancelId: 0, message: `Cancel downloading ${d.name}?` });
    if (r === 1) downloads.cancel(id);
  } else {
    downloads.resume(id).catch(() => { const wc = activeWC(); if (wc) wc.downloadURL(d.url); else toast('Open any tab, then try again'); });
  }
}

async function savePage() { const wc = activeWC(); if (wc && activeItem()) wc.savePage(); }

// Files from a page in Safari's engine: the same settings and the same list.
engine.hooks.whereToSave = () => { const { fixed, last } = downloads.folders(); const ask = S().settings.askWhereToSave !== false; return { ask, folder: ask ? last : fixed }; };
engine.hooks.webDownload = (wc, about) => { if (about && about.id) downloads.note(wc.session, about); };

// Streaming services open in Safari's engine, inside the same tab: Apple's copy protection is what
// gets a Mac its best picture. You can switch any site over, or back to Chromium.
function inSafariEngine(url) {
  const st = S().settings;
  const k = siteKey(url);
  if (!k || !/^https:/i.test(url)) return false;
  if ((st.safariEngineOff || []).includes(k)) return false;
  return compat.isVideoService(url) || (st.safariEngineOn || []).includes(k) || privateSafariEngine.has(k);
}
const privateSafariEngine = new Set(); // sites switched over from Private tabs (memory only)
engine.hooks.webkitFor = (url) => !!store && inSafariEngine(url);
function toggleSafariEngine(url, wc) {
  const st = S().settings;
  const k = siteKey(url);
  if (!/^https:/i.test(url)) return toast('Only secure (https) sites can use it');
  const on = !inSafariEngine(url);
  if (wcIsPrivate(wc) && (on || privateSafariEngine.has(k))) { // leaves no trace
    if (on) privateSafariEngine.add(k); else privateSafariEngine.delete(k);
  } else {
    st.safariEngineOn = (st.safariEngineOn || []).filter(x => x !== k).concat(on && !compat.isVideoService(url) ? k : []);
    st.safariEngineOff = (st.safariEngineOff || []).filter(x => x !== k).concat(on ? [] : k);
  }
  changed();
  toast(on ? `${k} now uses Safari’s video engine. You sign in there once.` : `${k} now uses Chromium`);
  wc.loadURL(url).catch(() => {});
}

// A player on this site needs a key system, which only Safari's engine has here (see page.js).
const protectedAsked = new Set(); // sites, until Drift is closed
async function offerSafariEngine(wc) {
  const url = wc.getURL();
  const k = siteKey(url);
  const m = miniOf(wc);
  if (!k || !/^https:/i.test(url) || inSafariEngine(url) || protectedAsked.has(k) || (S().settings.safariEngineOff || []).includes(k)) return;
  if (!m && !attached.has(wcToTab.get(wc.id)) && !(preview && preview.view.webContents === wc)) return; // not on screen
  protectedAsked.add(k);
  const { response } = await dialog.showMessageBox(m ? m.win : win, {
    type: 'info', buttons: ['Use Safari’s Engine', 'Not Now'], defaultId: 0, cancelId: 1,
    message: 'Play this in Safari’s engine?',
    detail: `This video or music is copy-protected, and Chromium can’t play it here. Drift can open ${k} with Safari’s engine instead, in this same tab. If you’re signed in there, you’ll sign in once more.`,
  });
  if (response !== 0 || wc.isDestroyed() || siteKey(wc.getURL()) !== k) return;
  toggleSafariEngine(wc.getURL(), wc);
}

// ---------------------------------------------------------------------------
// Site icons (see icons.js). A tab's `favicon` is a stored icon ("icon:<hash>"). Until that's
// been fetched, it can be the icon's address, or empty (the sidebar then shows a letter).
const iconState = new Map(); // tab id -> { host, token, since, n }: what an open page last showed
const iconByUrl = new Map(); // icon address -> stored icon, so a page reload fetches nothing
const needsIcon = (t) => !String(t.favicon || '').startsWith('icon:');
const eachTab = (list, fn) => list.forEach(it => (it.type === 'folder' ? eachTab(it.children, fn) : fn(it)));

// An open page says which icon it uses.
async function pageIcon(id, wc, favs) {
  const f = store.find(id);
  if (!f || !favs || !favs[0] || wc.isDestroyed() || isErrorPage(wc.getURL())) return;
  const isPrivate = isPrivateTab(id);
  const host = siteIcons.hostOf(wc.getURL());
  const st = iconState.get(id) || { host, token: 0, since: 0, n: 0 };
  iconState.set(id, st);
  // Some sites animate their icon. Unread badges get through; a flood would only use power.
  if (st.host !== host || Date.now() - st.since > 10 * 60000) { st.since = Date.now(); st.n = 0; }
  if (++st.n > 8) return;
  const token = ++st.token;
  const set = (value) => {
    const now = store.find(id);
    st.host = host;
    if (now && now.item.favicon !== value) { now.item.favicon = value; changed({ quiet: true }); }
  };
  const key = (isPrivate ? 'private ' : '') + favs[0];
  const known = iconByUrl.get(key);
  if (known && store.iconSrc(known)) return set(known);
  if (st.host !== host || needsIcon(f.item)) set(favs[0].startsWith('data:') ? '' : favs[0]); // while it loads
  let icon = '';
  for (const u of favs.slice(0, 3)) if ((icon = await siteIcons.fetchIcon(u, { session: wc.session }))) break;
  if (!icon || st.token !== token || wc.isDestroyed() || siteIcons.hostOf(wc.getURL()) !== host || !store.find(id)) return;
  const ref = store.iconRef(icon, { isPrivate });
  if (iconByUrl.size > 500) iconByUrl.clear();
  iconByUrl.set(key, ref);
  set(ref);
}

// Finds an icon for every favorite and saved tab that hasn't got one, so none has to be opened
// first: from Arc, from another tab of the same site, or from the site. It runs once after
// Drift opens or imports, and once every tab has its icon it does nothing at all.
let iconRun = null;
function fillIcons({ readArc = false } = {}) {
  iconRun = iconRun || fillIconsNow(readArc).catch(e => console.error('icons', e)).finally(() => { iconRun = null; });
  return iconRun;
}
async function fillIconsNow(readArc) {
  const st = S();
  const all = [];
  const add = (t) => { if (isWebUrl(t.url)) all.push(t); };
  eachTab(st.favorites, add);
  for (const sp of st.spaces) if (!sp.private) { eachTab(sp.pinned, add); eachTab(sp.today, add); }
  let missing = all.filter(needsIcon);
  if (!missing.length) return;
  const give = (t, icon) => { if (icon && needsIcon(t)) t.favicon = icon.startsWith('icon:') ? icon : store.iconRef(icon); };

  if (readArc || !st.arcIconsRead) {
    const file = arc.findArcSidebarFile();
    if (file) {
      const found = arc.arcIconsFor(file, missing.map(t => t.url));
      for (const t of missing) give(t, found.get(t.url));
      st.arcIconsRead = true;
    }
  }
  // Google Docs, Sheets and Slides share an address but not an icon, so those must match further.
  const place = (u) => { const x = new URL(u); return siteIcons.hostOf(u) + (/^(docs|www)\.google\.com$/.test(x.hostname) ? '/' + x.pathname.split('/')[1] : ''); };
  const have = new Map(all.filter(t => !needsIcon(t)).map(t => [place(t.url), t.favicon]));
  for (const t of missing) give(t, have.get(place(t.url)));
  missing = missing.filter(needsIcon);
  changed({ quiet: true });

  // What's left comes from the sites themselves, each asked once, four at a time. A site that
  // doesn't answer is tried again on another day, five times at most.
  if (!missing.length || !net.isOnline()) return;
  const tries = st.iconTries = st.iconTries || {};
  const groups = new Map();
  for (const t of missing) { const k = place(t.url); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  const queue = [...groups].filter(([k]) => !tries[k] || (tries[k][0] < 5 && Date.now() - tries[k][1] > 20 * 3600000));
  const ses = sessionFor('Default');
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next; (next = queue.shift());) {
      const [k, tabs] = next;
      const known = tabs.map(t => t.favicon).find(u => /^https?:/i.test(u || ''));
      const icon = (known && await siteIcons.fetchIcon(known, { session: ses })) || await siteIcons.siteIcon(tabs[0].url, { session: ses });
      if (icon) { delete tries[k]; for (const t of tabs) give(t, icon); } else tries[k] = [(tries[k] ? tries[k][0] : 0) + 1, Date.now()];
      changed({ quiet: true });
    }
  }));
}

// Google decides by itself which browsers may sign in. When it turns one down, its page only says
// "Try again", so say what helps.
let refusedAt = 0;
async function googleRefused(id, url) {
  if (Date.now() - refusedAt < 60000 || !win || win.isDestroyed()) return;
  refusedAt = Date.now();
  const f = store.find(id) || (preview && preview.id === id ? store.find(preview.fromId) : null);
  const target = compat.googleRefused(url).to || (f && isWebUrl(f.item.homeUrl) ? f.item.homeUrl : 'https://accounts.google.com/');
  const others = compat.installedBrowsers();
  const arcFile = arc.findArcSidebarFile();
  const buttons = [...others.map(b => `Open in ${b.name}`), ...(arcFile ? ['Bring Logins from Arc…'] : []), 'Not Now'];
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', buttons, defaultId: 0, cancelId: buttons.length - 1,
    message: 'Google didn’t accept this sign-in',
    detail: 'Google decides which browsers may sign in, and trying again rarely helps.\n\nYou can use this page in another browser instead.'
      + (arcFile ? ' If you were still signed in to this account in Arc, bringing Arc’s logins over may work, because it isn’t a new sign-in.' : '')
      + '\n\nOn other websites, choose email, a password or a passkey instead of “Sign in with Google”.',
  });
  if (response < others.length) compat.openInBrowser(others[response].id, target);
  else if (buttons[response].startsWith('Bring')) importFromArc();
}

// Forgets everything one site saved in this profile (cookies, storage, offline data), then opens
// it afresh. For sites stuck on old sign-in data, such as Netflix's "Something's not quite right".
async function resetSite(it, wc) {
  const site = siteKey(it.url);
  if (!site) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'question', buttons: ['Reset', 'Cancel'], defaultId: 0, cancelId: 1,
    message: `Reset ${site}?`,
    detail: `This signs you out of ${site} and deletes what it saved in this profile. Then sign in again. Other sites, your tabs and your saved passwords aren’t affected.`,
  });
  if (response !== 0 || wc.isDestroyed()) return;
  const s = wc.session;
  const go = isWebUrl(it.homeUrl) && siteKey(it.homeUrl) === site ? it.homeUrl : new URL(it.url).origin + '/';
  wc.stop();
  await Promise.allSettled([s.clearSite(new URL(it.url).origin), s.clearSite(`https://${site}`), engine.start('web.clearSite', { store: s.store, site })]);
  if (!isPrivateTab(it.id)) { // and a later import from Arc leaves it alone
    const all = S().resetSites = S().resetSites || {};
    const p = viewProfile.get(it.id) || store.profileOf(it.id);
    all[p] = [...new Set([...(all[p] || []), site])];
    store.save();
  }
  toast(`${site} was reset. Sign in again.`);
  if (!wc.isDestroyed()) wc.loadURL(go).catch(() => {});
}

// ---------------------------------------------------------------------------
// Extensions: real Chrome extensions, from the Chrome Web Store or a folder.
let extensionList = []; // what the command bar shows
async function readExtensions() {
  try {
    const r = await sessionFor(space().private ? 'Default' : space().profile).service('ac_extensions_list', { summary: true });
    extensionList = (r.extensions || []).filter(x => !/component/i.test(x.location || '')).map(x => ({ id: x.id, name: x.shortName || x.name, version: x.version, enabled: x.enabled !== false, options: x.optionsUrl || x.optionsPage || '' }));
  } catch (e) { console.error('extensions', e); extensionList = []; }
  return extensionList;
}
engine.on('engine.extensionInstallPrompt', ({ prompt }) => {
  const what = [...(prompt.permissions || []), ...(prompt.warnings || [])].map(x => (typeof x === 'string' ? x : x.message || x.text || '')).filter(Boolean);
  dialog.showMessageBox(win, {
    type: 'question', message: prompt.title || `Add “${prompt.name || 'this extension'}”?`, buttons: ['Cancel', 'Add Extension'], defaultId: 1, cancelId: 0,
    detail: what.length ? 'It can:\n' + what.map(x => '• ' + x).join('\n') : prompt.message || '',
  }).then(({ response }) => { engine.op('resolveExtensionInstall', { requestId: String(prompt.requestId || '') /* `id` is the extension's */, accepted: response === 1 }); if (response === 1) { toast('Extension added'); setTimeout(readExtensions, 3000); } });
});
engine.on('engine.extensionInstallFailed', ({ message }) => { dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t add that extension', detail: message || '' }); });

async function loadExtensionFromDialog() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Load Unpacked Extension', message: 'Choose the extension folder (the one with manifest.json)', properties: ['openDirectory'],
  });
  const dir = !r.canceled && r.filePaths[0];
  if (!dir) return;
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
    dialog.showMessageBox(win, { type: 'error', message: 'That folder has no manifest.json', detail: 'Choose an unpacked extension: the folder that contains manifest.json.' });
    return;
  }
  try {
    await sessionFor(space().private ? 'Default' : space().profile).service('ac_extensions_install', { path: dir });
    toast('Extension loaded');
  } catch (e) { dialog.showMessageBox(win, { type: 'error', message: 'Couldn’t load that extension', detail: e.message }); }
}

// What you can do with an extension, from the command bar.
function extensionMenu(id) {
  const x = extensionList.find(e => e.id === id);
  if (!x) return;
  const ses = sessionFor(space().private ? 'Default' : space().profile);
  const done = (text) => () => { toast(text); readExtensions(); };
  const wc = activeWC();
  Menu.buildFromTemplate([
    { label: x.name, enabled: false }, { type: 'separator' },
    ...(x.enabled && wc && wc.tab ? [{ label: 'Open', click: () => { wc.op('executeExtensionAction', { extensionId: id }); } }] : []),
    ...(x.enabled && x.options ? [{ label: 'Options', click: () => openTab(/^chrome-extension:/.test(x.options) ? x.options : `chrome-extension://${id}/${x.options}`) }] : []),
    { label: x.enabled ? 'Turn Off' : 'Turn On', click: () => { ses.service('ac_extensions_set_enabled', { id, enabled: !x.enabled }).then(done(`${x.name} is ${x.enabled ? 'off' : 'on'}`), e => toast(e.message)); } },
    { label: 'Remove…', click: () => {
      const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Cancel', 'Remove'], defaultId: 1, cancelId: 0, message: `Remove ${x.name}?` });
      if (r === 1) ses.service('ac_extensions_uninstall', { id }).then(done('Extension removed'), e => toast(e.message));
    } },
  ]).popup({ window: win });
}
// An extension's own small window opens in one of Drift's.
engine.answer('extensionActionPopup', () => true);
engine.on('engine.extensionActionPopup', ({ popup }) => { if (popup && popup.url) openMini(popup.url); });

// ---------------------------------------------------------------------------
// Updates: once a day Drift asks GitHub whether the engine has a newer version (nothing about you is
// sent). "Update Now" runs update.sh, which gets the new engine, tries it out in a copy of Drift, and
// only then puts it in place.
const ENGINE_FILE = /^ArdiaCore-[0-9a-f]+\.tar\.xz$/; // the one for Apple silicon Macs; others have more in their name
const ENGINE_REST = 7 * 24 * 3600e3; // a new build, often with security fixes, appears several times a day; Drift mentions one a week at most
const ENGINE_TAGS = 'https://api.github.com/repos/ardia-browser/ardia/releases?per_page=30';
let update = null; // { tag, chromium }
const buildInfo = () => { try { return JSON.parse(fs.readFileSync(path.join(process.resourcesPath, 'build.json'), 'utf8')); } catch { return {}; } };

async function checkEngineUpdate({ manual = false } = {}) {
  if (!manual && S().settings.checkUpdates === false) return;
  const mine = buildInfo();
  let list = [];
  try {
    const res = await net.fetch(ENGINE_TAGS, { headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(String(res.status));
    list = await res.json();
  } catch {
    if (manual) dialog.showMessageBox(win, { type: 'warning', message: 'Couldn’t check for updates', detail: 'Drift couldn’t reach GitHub. Check your connection and try again.' });
    return;
  }
  const engines = (Array.isArray(list) ? list : []).filter(r => !r.draft && /^engine-/.test(r.tag_name) && (r.assets || []).some(a => ENGINE_FILE.test(a.name)))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
  const newest = engines[0];
  update = newest && newest.tag_name !== mine.engineTag && String(newest.published_at) > String(mine.engineDate || '') ? { tag: newest.tag_name, notes: String(newest.name || newest.body || '').slice(0, 200) } : null;
  if (!update) {
    if (manual) dialog.showMessageBox(win, { type: 'info', message: 'Drift is up to date', detail: `Drift ${app.getVersion()}, Chromium ${process.versions.chrome}.` });
    return;
  }
  if (!manual) {
    if (Date.parse(newest.published_at) - (Date.parse(mine.engineDate) || 0) < ENGINE_REST || Date.now() - (Number(S().settings.lastEngineNotice) || 0) < ENGINE_REST) return;
    S().settings.lastEngineNotice = Date.now();
    store.save();
    toast('A newer Chromium engine is available. Click to update.', { type: 'update-engine' });
    return;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', buttons: ['Later', 'Update Now'], defaultId: 1, cancelId: 0, message: 'A newer Chromium engine is available',
    detail: `Drift uses Chromium ${process.versions.chrome}. Updates bring security fixes.\n\n“Update Now” downloads it (about 110 MB) in Terminal, tries it out first, and reopens Drift. Your spaces, tabs and passwords are kept.`,
  });
  if (response !== 1) return;
  const file = path.join(app.getPath('temp'), 'Update Drift.command'); // opens in Terminal, so you can watch
  fs.writeFileSync(file, `#!/bin/bash\nexec bash '${path.join(process.resourcesPath, 'update.sh').replace(/'/g, `'\\''`)}' '${update.tag.replace(/[^\w.-]/g, '')}'\n`, { mode: 0o755 });
  shell.openPath(file);
}

// ---------------------------------------------------------------------------
// Window
function savedBoundsOnScreen(b) {
  if (!b || !b.width || !b.height) return null;
  const visible = screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y < a.y + a.height - 40 && b.y + b.height > a.y;
  });
  return visible ? b : null;
}

function createWindow() {
  const b = savedBoundsOnScreen(S().settings.windowBounds);
  win = new BrowserWindow({
    width: b ? b.width : 1360,
    height: b ? b.height : 860,
    x: b ? b.x : undefined,
    y: b ? b.y : undefined,
    minWidth: 640,
    minHeight: 420,
    title: 'Drift',
    show: false,
    backgroundColor: '#00000000',
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 }, vibrancy: 'sidebar', sidebar: S().settings.sidebarWidth,
    webPreferences: { preload: PRELOAD },
  });
  engine.call('app.home', { window: win.engine });
  win.webContents.on('before-input-event', (e, input) => handleKeyInput(e, input));
  win.loadFile(path.join(UI_DIR, 'index.html'));
  side.at = 'away';
  edgeWatched = false;
  emptySent = '';
  vibrancyOn = null;
  layoutViews();
  win.once('ready-to-show', () => { win.show(); syncWindowChrome(); });
  win.webContents.on('did-finish-load', () => { uiVisible = true; forgetSent(); pushState({ anyway: true }); });

  let boundsTimer = null;
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return;
      S().settings.windowBounds = win.getNormalBounds();
      store.save();
    }, 500);
  };
  win.on('resize', () => { saveBounds(); layoutViews(); positionPalette(); changed({ persist: false, quiet: true }); });
  win.on('move', saveBounds);
  for (const ev of ['show', 'focus', 'restore']) win.on(ev, () => { uiVisible = true; if (pushWaiting) pushState(); });
  win.on('side', (inside) => { side.over = inside; leaveSoon(inside ? 1200 : 220); });
  win.on('blur', () => leaveSoon());
  win.on('empty', () => showPalette({ mode: 'new' }));
  win.on('notice', () => { const a = noticeAction; noticeAction = null; if (a) act(a); });
  win.on('enter-full-screen', () => changed({ persist: false }));
  win.on('leave-full-screen', () => changed({ persist: false }));
  win.on('close', (e) => {
    if (isMac && !isQuitting) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => { win = null; });
}

// ---------------------------------------------------------------------------
// IPC
function fromOurUi(e) {
  return (win && e.sender === win.webContents) || (palette && e.sender === palette.webContents);
}

ipcMain.on('preview', (e, op) => {
  if (!preview || e.sender !== preview.chrome.webContents) return;
  if (op === 'keep') keepPreview(); else if (op === 'split') keepPreview({ split: true }); else closePreview();
});
ipcMain.on('mini', (e, a) => {
  const m = miniOf(e.sender);
  if (!m || e.sender !== m.win.webContents || !a) return;
  if (a.op === 'go' && a.text) {
    const t = String(a.text).trim().slice(0, 4000);
    m.view.webContents.loadURL(looksLikeUrl(t) ? normalizeUrl(t) : searchUrl(t)).catch(() => {});
    m.view.webContents.focus();
  } else if (a.op === 'keep') keepMini(m);
  else if (a.op === 'back') runMiniCommand(m, 'back');
});
ipcMain.on('context-menu', (e, p) => { if (fromOurUi(e) && p) sidebarContextMenu(p); });
ipcMain.handle('palette:query', (e, text) => (fromOurUi(e) ? buildResults(String(text || '')) : []));
ipcMain.handle('palette:suggest', (e, text) => (fromOurUi(e) ? fetchSuggestions(text) : []));

ipcMain.on('action', (e, a) => { if (fromOurUi(e) && a && typeof a.type === 'string') act(a); });
function act(a) {
  switch (a.type) {
    case 'select': return selectTab(a.id);
    case 'close': return closeTab(a.id);
    case 'command': return runCommand(String(a.id));
    case 'ui-visible':
      uiVisible = a.visible !== false;
      if (uiVisible && pushWaiting) pushState();
      return;
    case 'use-passkey': { const o = pkOffer; pkOffer = null; if (o) o.use(); return; }
    case 'ui-editing': side.editing = !!a.on; return;
    case 'look':
      look = { color: String(a.color), ink: String(a.ink), mark: String(a.mark) };
      return syncEmpty();
    case 'split-with': return a.id && a.id !== activeId() && !space().split ? toggleSplit(a.id) : selectTab(a.id);
    case 'reset-pinned': selectTab(a.id); return void setTimeout(() => nav('reset'), 60);
    case 'switcher-pick': return commitSwitcher(a.id);
    case 'open-palette': return showPalette({ mode: a.mode === 'edit' ? 'edit' : 'new', text: a.text });
    case 'palette-submit': return paletteSubmit(a);
    case 'palette-close': return hidePalette();
    case 'auth-submit': {
      const id = a.id;
      hidePalette({ submitted: true });
      return finishAuth(id, { username: String(a.username || ''), password: String(a.password || '') });
    }
    case 'find': return find(a);
    case 'nav': return nav(a.op);
    case 'move': if (a.target && store.move(a.id, a.target)) changed(); return;
    case 'move-to-space': return moveToSpace(a.id, a.spaceId);
    case 'switch-space':
      if (a.turn) { uiTurn = Number(a.turn) || 0; changed({ persist: false }); }
      return switchSpace(a.id);
    case 'new-space': return createSpace();
    case 'toggle-folder': {
      const f = store.find(a.id);
      if (f && f.item.type === 'folder') { f.item.open = !f.item.open; changed(); }
      return;
    }
    case 'rename': {
      const title = String(a.title || '').trim().slice(0, 200);
      if (a.kind === 'space') { const sp = store.space(a.id); if (sp && title) { sp.name = title; changed(); } return; }
      if (a.kind === 'space-icon') { const sp = store.space(a.id); if (sp && title) { sp.icon = [...title].slice(0, 2).join(''); changed(); } return; }
      const f = store.find(a.id);
      if (!f) return;
      if (f.item.type === 'folder') { if (title) f.item.title = title; }
      else if (title) f.item.customTitle = title; else delete f.item.customTitle;
      changed();
      return;
    }
    case 'sidebar-width': { // while its edge is dragged, a docked page is moved but not resized
      const w = clamp(Math.round(Number(a.width)) || 260, 200, 440);
      side.dragged = a.live ? w : 0;
      if (!a.live) { S().settings.sidebarWidth = w; changed(); }
      return layoutViews();
    }
    case 'update-engine': return checkEngineUpdate({ manual: true });
    case 'show-file': {
      const p = path.resolve(String(a.path || ''));
      if (downloads.knows(p)) shell.showItemInFolder(p); // only files Drift downloaded
      return;
    }
    case 'window':
      if (!win) return;
      if (a.op === 'minimize') win.minimize();
      else if (a.op === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
      else if (a.op === 'close') win.close();
      return;
    default: return;
  }
}

// ---------------------------------------------------------------------------
// App lifecycle
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('open-url', (e, url) => {
    e.preventDefault();
    if (!store || !win || !viewsEnabled) { pendingUrls.push(url); return; }
    if (S().settings.smallWindow && isWebUrl(url)) openMini(url); else { win.show(); openTab(url); }
  });

  app.whenReady().then(() => {
    store = new Store(app.getPath('userData'));
    downloads = createDownloads({
      app, settings: () => S().settings, save: () => store.save(), toast, changed: () => changed({ persist: false }), sessions: () => [...sessions.values()],
      keep: async (d) => (await dialog.showMessageBox(win, {
        type: 'warning', buttons: ['Keep', 'Discard'], defaultId: 0, cancelId: 1, message: `Keep “${d.name}”?`,
        detail: `Files of this kind can harm your Mac. Keep it if you trust ${siteIcons.hostOf(d.url) || 'the site it came from'}.`,
      })).response === 0,
    });
    vault = new Vault(app.getPath('userData'));
    vaultReady = vault.init();
    passkeys = new PasskeyStore(app.getPath('userData'));
    passkeysReady = vaultReady.then(() => passkeys.init());
    loginStore = new EngineVault(() => [...new Set(['Default', ...S().spaces.filter(x => !x.private).map(x => x.profile || 'Default')])].map(p => [p, sessionFor(p)]));
    createWindow();
    sessionFor('Default'); // the others when their space is first opened
    onBattery = powerMonitor.isOnBatteryPower();
    const powerChanged = (b) => { onBattery = b; changed({ persist: false }); if (b) sleepTabs(); };
    powerMonitor.on('on-battery', () => powerChanged(true));
    powerMonitor.on('on-ac', () => powerChanged(false));
    createPalette();
    buildMenu();
    engine.op('setPageScript', { script: fs.readFileSync(path.join(process.resourcesPath, 'page.js'), 'utf8') });
    engine.op('setAutoPictureInPicture', { enabled: !!S().settings.autoPip });
    // Restore what was on screen; everything else loads lazily on click.
    for (const sp of S().spaces) {
      if (sp.activeTabId) touch(sp, sp.activeTabId);
    }
    autoArchive();
    setInterval(autoArchive, 15 * 60e3);
    if (!CHECKING) { setTimeout(() => checkEngineUpdate(), 20e3); setInterval(() => checkEngineUpdate(), 24 * 3600e3); }
    changed({ persist: false });

    // Your old sign-ins are brought in before the first page opens (only the first time), and pages
    // wait for the ad blocker, which is ready in well under a second after that.
    const first = CHECKING ? Promise.resolve() : moveIn().catch(e => console.error('bringing sign-ins over', e));
    const quick = Promise.all([first, blockerReady('Default').catch(e => console.error('ad blocker', e))]);
    Promise.race([quick, first.then(() => new Promise(r => setTimeout(r, 2500)))]).then(() => {
      viewsEnabled = true;
      const launchUrls = [...pendingUrls];
      pendingUrls.length = 0;
      launchUrls.forEach(u => openTab(u));
      changed({ persist: false });
      importOnLaunch();
      if (store.sidebarIsNew) setTimeout(() => { openSidebar(7000); toast('The sidebar floats over the page now: touch the left edge of the window and it comes out. ⌘S keeps it open.'); }, 1200);
      setTimeout(() => fillIcons(), 5000); // only does something if a saved tab has no icon yet
    });

  });

  app.on('activate', () => { if (win) win.show(); });
  app.on('before-quit', () => {
    isQuitting = true;
    if (win && !win.isDestroyed() && !win.isFullScreen() && !win.isMinimized()) S().settings.windowBounds = win.getNormalBounds();
    if (store) store.saveNow();
  });
}

// For the tests (test/), unused in normal runs.
module.exports.__test = {
  openTab, selectTab, closeTab, runCommand, showPalette, hidePalette, toggleSplit, createSpace, changed, importFromArc, importOnLaunch, importArcExportFile, sleepTabs, sessionFor, paletteSubmit,
  store: () => store, win: () => win, palette: () => palette, views, asleep, live, attached, viewsEnabled: () => viewsEnabled, downloads: () => downloads, loginStore: () => loginStore, blocker: () => blocker,
  setBattery: (b) => { onBattery = b; changed({ persist: false }); }, openPrivate, closePrivate, isPrivateTab, openPreview, closePreview, keepPreview, preview: () => preview, openMini, keepMini, minis,
  passkeys: () => passkeys, setVerify: (f) => { pkVerify = f; }, stepSwitcher, commitSwitcher, switcher: () => switcher, playing, floating, toggleMedia, mediaSummary, switchSpace,
  pointAtSidebar: (v) => { pretendInside = v; }, side: () => side, makeBlocker, toggleSiteAdblock, updateBlocker, resetSite, fillIcons, menuTemplate, deleteItem, togglePin, inSafariEngine, activeWC, activeItem, space, engine, electron: require('electron'),
};
