'use strict';
// Drift — state model and persistence.
// Everything the sidebar shows lives in one JSON file in the app's data folder.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SPACE_COLORS = ['#7c6cf2', '#f26c8a', '#3fb28f', '#f2a33c', '#4a9df2', '#b36cf2', '#e8684a', '#5c6b7a'];
const SPACE_ICONS = ['🌿', '💼', '🎧', '📚', '🧪', '🏠', '✈️', '🎨', '🛒', '🔥', '⭐️', '🌙'];

const uid = () => crypto.randomUUID();

function newSpace(name, i = 0) {
  return {
    id: uid(),
    name,
    icon: SPACE_ICONS[i % SPACE_ICONS.length],
    color: SPACE_COLORS[i % SPACE_COLORS.length],
    profile: 'Default', // spaces on different profiles keep separate logins and cookies
    pinned: [],
    today: [],
    activeTabId: null,
    split: null,
  };
}

function newTab(url, extra = {}) {
  return { id: uid(), type: 'tab', url, title: '', favicon: '', lastActive: Date.now(), ...extra };
}

function newFolder(title, children = []) {
  return { id: uid(), type: 'folder', title, open: true, children };
}

function defaultState() {
  const s = newSpace('Personal', 0);
  return {
    version: 1,
    favorites: [],
    spaces: [s],
    activeSpaceId: s.id,
    archive: [],
    settings: {
      archiveAfterHours: 12,
      searchEngine: 'google',
      searchSuggestions: true,
      sidebarWidth: 260,
      sidebarVisible: false, // stays beside the page; otherwise it floats over it when the pointer's at the left edge
      sidebarFloats: true, // it's been explained
      adblock: true,
      sleepAfterMinutes: 30, // unload tabs you haven't looked at for this long
      batterySaver: true, // on battery: sleep tabs after 10 minutes, no window translucency
      askWhereToSave: true, // show a Save dialog for every download
      downloadDir: null, // where downloads go when Drift doesn't ask (default: Downloads)
      lastDownloadDir: null, // the Save dialog starts here
      adblockOffSites: [], // sites where you've switched the ad blocker off
      adblockOnSites: [], // streaming services where you've switched it on (it's off there otherwise)
      checkUpdates: true, // look for a newer castLabs engine once a day
      lastEngineNotice: null, // newest engine version you've been told about
      autoPip: true, // a playing video floats on when you leave its tab
      linkPreviews: true, // links from pinned tabs and favorites to other sites open in a preview
      smallWindow: true, // links from other apps open in a small window
      passkeys: true, // save and use passkeys in Drift, with Touch ID
      extensions: [], // folders of unpacked extensions to load (experimental)
      windowBounds: null,
    },
  };
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'state.json');
    this.histFile = path.join(dir, 'history.json');
    this.iconFile = path.join(dir, 'icons.json');
    // Site icons, kept apart from the tabs that use them: "icon:<hash>" -> data URL. Tabs only
    // hold the short name, so saving or showing the sidebar never copies the pictures around.
    this.icons = new Map(Object.entries(readJSON(this.iconFile) || {}));
    this.privateIcons = new Set(); // seen only in the Private space: kept in memory, never saved
    this._iconsDirty = false;
    this._histDirty = false;
    this._lastSaved = '';
    const loaded = readJSON(this.file);
    const base = defaultState();
    this.state = loaded && Array.isArray(loaded.spaces) && loaded.spaces.length
      ? { ...base, ...loaded, settings: { ...base.settings, ...(loaded.settings || {}) } }
      : base;
    // Before 1.1 the sidebar could only stand beside the page.
    this.sidebarIsNew = !(loaded && loaded.settings && loaded.settings.sidebarFloats);
    if (this.sidebarIsNew) { this.state.settings.sidebarVisible = false; this.state.settings.sidebarFloats = true; }
    if (!this.state.spaces.find(s => s.id === this.state.activeSpaceId)) {
      this.state.activeSpaceId = this.state.spaces[0].id;
    }
    // history: url -> { url, title, visits, last }
    this.history = new Map();
    const h = readJSON(this.histFile);
    if (Array.isArray(h)) for (const e of h) if (e && e.url) this.history.set(e.url, e);
    this._saveTimer = null;
    this._saveDue = 0;
    this._histTimer = null;
    this.tidyIcons();
  }

  // ---------- icons ----------
  // Returns what to store on a tab: a short reference for embedded icons, or the URL as it is.
  iconRef(fav, { isPrivate = false } = {}) {
    if (typeof fav !== 'string' || !fav.startsWith('data:')) return fav || '';
    const key = 'icon:' + crypto.createHash('sha1').update(fav).digest('hex').slice(0, 20);
    if (!this.icons.has(key)) {
      this.icons.set(key, fav);
      if (isPrivate) this.privateIcons.add(key); else this._iconsDirty = true;
    } else if (!isPrivate && this.privateIcons.delete(key)) this._iconsDirty = true;
    return key;
  }
  iconSrc(ref) { return typeof ref === 'string' && ref.startsWith('icon:') ? this.icons.get(ref) || '' : ref || ''; }

  // Moves embedded icons (from older versions) into the icon store and drops unused ones.
  tidyIcons() {
    const used = new Set();
    const visit = (it) => {
      if (it.type === 'folder') { it.children.forEach(visit); return; }
      it.favicon = this.iconRef(it.favicon);
      if (it.favicon.startsWith('icon:')) used.add(it.favicon);
    };
    this.state.favorites.forEach(visit);
    for (const sp of this.state.spaces) { sp.pinned.forEach(visit); sp.today.forEach(visit); }
    this.state.archive.forEach(visit);
    for (const k of [...this.icons.keys()]) if (!used.has(k)) { this.icons.delete(k); this._iconsDirty = true; }
  }

  // ---------- persistence ----------
  // `lazy`: for things that change on their own (page titles, icons). They're written within
  // 10 s, together, instead of waking the disk every time.
  save({ lazy = false } = {}) {
    const due = Date.now() + (lazy ? 10000 : 400);
    if (lazy && this._saveTimer && this._saveDue <= due) return;
    clearTimeout(this._saveTimer);
    this._saveDue = due;
    this._saveTimer = setTimeout(() => this.saveNow(), due - Date.now());
  }
  saveNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    try {
      const json = JSON.stringify(this.persistable());
      if (json !== this._lastSaved) { writeAtomic(this.file, json); this._lastSaved = json; }
      if (this._iconsDirty) {
        const keep = [...this.icons].filter(([k]) => !this.privateIcons.has(k));
        writeAtomic(this.iconFile, JSON.stringify(Object.fromEntries(keep)));
        this._iconsDirty = false;
      }
    } catch (e) { console.error('save failed', e); }
    if (this._histDirty) this.saveHistoryNow();
  }
  // Everything except the Private space, which is never written to disk.
  persistable() {
    const st = this.state;
    if (!st.spaces.some(sp => sp.private)) return st;
    const spaces = st.spaces.filter(sp => !sp.private);
    const activeSpaceId = spaces.some(sp => sp.id === st.activeSpaceId) ? st.activeSpaceId : (spaces[0] && spaces[0].id);
    return { ...st, spaces, activeSpaceId };
  }

  saveHistory(delay = 5000) {
    this._histDirty = true;
    if (this._histTimer) return; // already due soon: changes are written together
    this._histTimer = setTimeout(() => this.saveHistoryNow(), delay);
  }
  saveHistoryNow() {
    clearTimeout(this._histTimer);
    this._histTimer = null;
    this._histDirty = false;
    try {
      let list = [...this.history.values()];
      if (list.length > 5000) {
        list.sort((a, b) => b.last - a.last);
        list = list.slice(0, 5000);
        this.history = new Map(list.map(e => [e.url, e]));
      }
      writeAtomic(this.histFile, JSON.stringify(list));
    } catch (e) { console.error('history save failed', e); }
  }

  // ---------- lookups ----------
  get settings() { return this.state.settings; }
  get activeSpace() { return this.state.spaces.find(s => s.id === this.state.activeSpaceId) || this.state.spaces[0]; }
  space(id) { return this.state.spaces.find(s => s.id === id); }

  // Returns { item, list, index, section, space, parent } or null.
  find(id) {
    if (!id) return null;
    const scan = (list, section, space, parent) => {
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        if (it.id === id) return { item: it, list, index: i, section, space, parent };
        if (it.type === 'folder') {
          const r = scan(it.children, section, space, it);
          if (r) return r;
        }
      }
      return null;
    };
    let r = scan(this.state.favorites, 'favorites', null, null);
    if (r) return r;
    for (const sp of this.state.spaces) {
      r = scan(sp.pinned, 'pinned', sp, null) || scan(sp.today, 'today', sp, null);
      if (r) return r;
    }
    return null;
  }

  // All tab items (not folders), in sidebar order, for a space (favorites first).
  tabsInOrder(space, { openFoldersOnly = false } = {}) {
    const out = [];
    const walk = (list) => {
      for (const it of list) {
        if (it.type === 'folder') { if (!openFoldersOnly || it.open) walk(it.children); }
        else out.push(it);
      }
    };
    walk(this.favoritesFor(space));
    walk(space.pinned);
    walk(space.today);
    return out;
  }

  // Like Arc, each profile has its own favorites; a space shows its profile's set.
  favoritesFor(space) {
    const p = (space && space.profile) || 'Default';
    return this.state.favorites.filter(f => (f.profile || 'Default') === p);
  }

  profileOf(id) {
    const f = this.find(id);
    if (!f) return 'Default';
    if (f.section === 'favorites') return f.item.profile || 'Default';
    return (f.space && f.space.profile) || 'Default';
  }

  allTabs() {
    const out = [];
    const walk = (list) => { for (const it of list) it.type === 'folder' ? walk(it.children) : out.push(it); };
    walk(this.state.favorites);
    for (const sp of this.state.spaces) { walk(sp.pinned); walk(sp.today); }
    return out;
  }

  // ---------- mutations ----------
  remove(id) {
    const f = this.find(id);
    if (!f) return null;
    f.list.splice(f.index, 1);
    return f;
  }

  isDescendant(folder, id) {
    if (folder.type !== 'folder') return false;
    for (const c of folder.children) {
      if (c.id === id) return true;
      if (c.type === 'folder' && this.isDescendant(c, id)) return true;
    }
    return false;
  }

  // target: { section: 'favorites'|'pinned'|'today', spaceId, parentId, beforeId }
  move(id, target) {
    const f = this.find(id);
    if (!f) return false;
    const item = f.item;
    if (target.section === 'favorites' && item.type === 'folder') return false;
    if (target.section === 'favorites' && this.activeSpace.private) return false; // favorites are saved; private tabs aren't
    if (target.section === 'today' && item.type === 'folder') return false;
    if (target.parentId && (target.parentId === id || this.isDescendant(item, target.parentId))) return false;
    if (target.beforeId === id) return false;

    let list;
    if (target.parentId) {
      const pf = this.find(target.parentId);
      if (!pf || pf.item.type !== 'folder') return false;
      list = pf.item.children;
      pf.item.open = true;
    } else if (target.section === 'favorites') {
      list = this.state.favorites;
    } else {
      const sp = this.space(target.spaceId) || this.activeSpace;
      list = target.section === 'pinned' ? sp.pinned : sp.today;
    }

    f.list.splice(f.index, 1);
    let idx = target.beforeId ? list.findIndex(x => x.id === target.beforeId) : -1;
    if (target.atTop) idx = 0;
    if (idx < 0) list.push(item); else list.splice(idx, 0, item);

    if (item.type === 'tab') {
      if (target.section === 'today') delete item.homeUrl;
      else if (!item.homeUrl) item.homeUrl = item.url;
      if (target.section === 'favorites') item.profile = target.profile || item.profile || this.activeSpace.profile || 'Default';
      else delete item.profile;
      item.lastActive = Date.now();
    }
    return true;
  }

  archiveItem(item) {
    if (!item || item.type !== 'tab' || !item.url) return;
    this.state.archive.unshift({ title: item.customTitle || item.title, url: item.url, favicon: item.favicon, closedAt: Date.now() });
    if (this.state.archive.length > 300) this.state.archive.length = 300;
  }

  // ---------- history ----------
  addVisit(url, title) {
    if (!/^https?:/i.test(url)) return;
    const e = this.history.get(url) || { url, title: '', visits: 0, last: 0 };
    e.visits += 1;
    e.last = Date.now();
    if (title) e.title = title;
    this.history.set(url, e);
    this.saveHistory();
  }
  setHistoryTitle(url, title) {
    const e = this.history.get(url);
    if (e && title && e.title !== title) { e.title = title; this.saveHistory(20000); }
  }
  clearHistory() { this.history.clear(); this.saveHistoryNow(); }
}

module.exports = { Store, newSpace, newTab, newFolder, uid, SPACE_COLORS, SPACE_ICONS };
