'use strict';
/* global drift, ICONS */
// Sidebar renderer. State comes from the main process; every user action goes back as a dispatch.

const $ = (s, el = document) => el.querySelector(s);
const isMac = drift.platform === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl';
document.documentElement.classList.toggle('mac', isMac);

let state = null;
let lastSpaceId = null;
let lastProfile = null;
let swipeSpeed = 0; // how fast, in space-widths per second
let swipeDir = 0; // set when a swipe switches space, so the new space slides in from that side
const failedIcons = new Set();
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let editing = false;
let dragging = false;
let pendingRender = false;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url || ''; } };
const titleOf = (t) => t.customTitle || t.title || host(t.url) || 'New Tab';
const samePage = (a, b) => String(a || '').replace(/[#?].*$|\/$/g, '').replace(/\/$/, '') === String(b || '').replace(/[#?].*$|\/$/g, '').replace(/\/$/, '');
const activeSpace = () => state.spaces.find(s => s.id === state.activeSpaceId) || state.spaces[0];

function findItem(id) {
  const scan = (list) => {
    for (const it of list) {
      if (it.id === id) return it;
      if (it.type === 'folder') { const r = scan(it.children); if (r) return r; }
    }
    return null;
  };
  if (!state) return null;
  let r = scan(state.favorites);
  for (const sp of state.spaces) r = r || scan(sp.pinned) || scan(sp.today);
  return r;
}

// ------------------------------------------------------------------ static chrome
$('#btn-sidebar').innerHTML = ICONS.sidebar;
$('#btn-back').innerHTML = ICONS.back;
$('#btn-forward').innerHTML = ICONS.forward;
$('#btn-reload').innerHTML = ICONS.reload;
$('#btn-archive').innerHTML = ICONS.archive;
$('#btn-newspace').innerHTML = ICONS.plus;
$('#url-copy').innerHTML = ICONS.link;
$('#btn-downloads').insertAdjacentHTML('afterbegin', ICONS.download);
$('#newtab .fav').innerHTML = ICONS.plus;
$('kbd.mod').textContent = MOD;
$('#btn-sidebar').title = `Hide sidebar (${MOD}S)`;
if (!isMac) {
  $('#traffic').innerHTML =
    '<button class="win-dot close" data-win="close" title="Close"></button>' +
    '<button class="win-dot min" data-win="minimize" title="Minimize"></button>' +
    '<button class="win-dot max" data-win="maximize" title="Maximize"></button>';
}

// ------------------------------------------------------------------ rendering
// Saved site icons arrive once each and are kept here as blobs; rows just refer to them.
const icons = new Map(); // "icon:<hash>" -> blob: URL
function addIcons(list) {
  for (const [key, data] of Object.entries(list)) {
    if (icons.has(key)) continue;
    const m = /^data:([^;,]*)(;[^,]*)?,(.*)$/s.exec(data);
    if (!m) continue;
    try {
      const body = /;base64/i.test(m[2] || '') ? Uint8Array.from(atob(m[3]), c => c.charCodeAt(0)) : decodeURIComponent(m[3]);
      icons.set(key, URL.createObjectURL(new Blob([body], { type: m[1] || 'image/png' })));
    } catch { icons.set(key, data); }
  }
}

function favIcon(t, size = 16) {
  const name = titleOf(t).replace(/^\(\d+\+?\)\s*/, ''); // "(3) Inbox" → "Inbox"
  const letter = esc(((name.match(/[\p{L}\p{N}]/u) || name || '•')[0]).toUpperCase());
  const src = icons.get(t.favicon) || t.favicon;
  const img = src && /^(https?:|data:|blob:)/.test(src) && !failedIcons.has(src)
    ? `<img src="${esc(src)}" width="${size}" height="${size}" data-letter="${letter}">`
    : `<span class="letter">${letter}</span>`;
  return img;
}

function tabRow(t, section, sp) {
  const lv = state.live[t.id] || {};
  const loaded = state.loaded.includes(t.id);
  const isActive = sp.activeTabId === t.id || (sp.split && (sp.split.a === t.id || sp.split.b === t.id));
  const moved = section === 'pinned' && loaded && t.homeUrl && !samePage(t.url, t.homeUrl);
  const cls = ['row', 'tab', isActive ? 'active' : '', !loaded && section !== 'today' ? 'unloaded' : '', moved ? 'moved' : ''].join(' ');
  const xIcon = section === 'today' ? ICONS.close : ICONS.minus;
  const xTitle = section === 'today' ? 'Close tab' : 'Unload tab';
  const showX = section === 'today' || loaded;
  const audio = lv.audible || lv.muted
    ? `<button class="speaker" data-act="mute" title="${lv.muted ? 'Unmute' : 'Mute'}">${lv.muted ? ICONS.muted : ICONS.speaker}</button>` : '';
  return `<div class="${cls}" data-id="${t.id}" draggable="true" title="${esc(titleOf(t))}\n${esc(t.url)}">
    <span class="fav"${moved ? ' data-act="reset" title="Back to the pinned page"' : ''}>${favIcon(t)}${lv.loading && loaded ? '<span class="spinner"></span>' : ''}${moved ? `<span class="back">${ICONS.reset}</span>` : ''}</span>
    <span class="title">${esc(titleOf(t))}</span>${audio}
    ${showX ? `<button class="x" data-act="close" title="${xTitle}">${xIcon}</button>` : ''}
  </div>`;
}

function renderList(list, section, sp) {
  return list.map(it => {
    if (it.type === 'folder') {
      return `<div class="folder-wrap ${it.open ? 'open' : ''}" data-id="${it.id}">
        <div class="row folder" data-id="${it.id}" draggable="true">
          <span class="fav">${it.open ? ICONS.folderOpen : ICONS.folder}</span>
          <span class="title">${esc(it.title)}</span>
          <span class="chev">${ICONS.chevron}</span>
        </div>
        <div class="children-wrap"><div class="list children" data-section="${section}" data-parent="${it.id}">${renderList(it.children, section, sp)}</div></div>
      </div>`;
    }
    return tabRow(it, section, sp);
  }).join('');
}

// Lists are updated in place rather than rebuilt: rows that stay are the same elements, so
// hover, folder opening and highlight changes animate, and new rows can slide in.
const lastHTML = {};
const tpl = document.createElement('template');
const TRANSIENT = ['appear', 'leaving']; // classes set here that a re-render must not strip
const keyOf = (n) => (n.nodeType === 1 && n.getAttribute('data-id') ? `${n.nodeName}#${n.getAttribute('data-id')}` : null);

function syncAttrs(a, b) {
  for (const at of [...a.attributes]) if (!b.hasAttribute(at.name)) a.removeAttribute(at.name);
  for (const at of [...b.attributes]) {
    let v = at.value;
    if (at.name === 'class') {
      const keep = TRANSIENT.filter(c => a.classList.contains(c));
      if (keep.length) v = `${v} ${keep.join(' ')}`.trim();
    }
    if (a.getAttribute(at.name) !== v) a.setAttribute(at.name, v);
  }
}

function morphChildren(from, to, added) {
  const keyed = new Map();
  for (const c of from.childNodes) { const k = keyOf(c); if (k) keyed.set(k, c); }
  let i = 0;
  for (const nk of [...to.childNodes]) {
    const ref = from.childNodes[i] || null;
    const k = keyOf(nk);
    let match = null;
    if (k) { match = keyed.get(k) || null; if (match) keyed.delete(k); }
    else if (ref && !keyOf(ref) && ref.nodeType === nk.nodeType && ref.nodeName === nk.nodeName) match = ref;
    if (match) {
      if (match !== ref) from.insertBefore(match, ref);
      if (nk.nodeType === 1) { syncAttrs(match, nk); morphChildren(match, nk, null); }
      else if (match.nodeValue !== nk.nodeValue) match.nodeValue = nk.nodeValue;
    } else {
      from.insertBefore(nk, ref);
      if (added && nk.nodeType === 1) added.push(nk);
    }
    i++;
  }
  while (from.childNodes.length > i) from.lastChild.remove();
}

function iconFailed(img) {
  failedIcons.add(img.getAttribute('src'));
  const s = document.createElement('span');
  s.className = 'letter';
  s.textContent = img.dataset.letter;
  img.replaceWith(s);
}

function setHTML(el, html, { animateNew = false } = {}) {
  if (lastHTML[el.id] === html) return;
  const first = !(el.id in lastHTML);
  lastHTML[el.id] = html;
  tpl.innerHTML = html;
  const added = [];
  morphChildren(el, tpl.content, added);
  el.querySelectorAll('img[data-letter]').forEach(img => { if (!img.onerror) img.onerror = () => iconFailed(img); });
  if (animateNew && !first && !reduceMotion()) {
    for (const n of added) {
      const row = n.classList.contains('row') ? n : n.querySelector(':scope > .row');
      if (!row) continue;
      row.classList.add('appear');
      row.addEventListener('animationend', () => row.classList.remove('appear'), { once: true });
    }
  }
}

function restartAnimation(el, cls) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

// ------------------------------------------------------------------ colours
// "#rrggbb" or "color(srgb r g b)" → [r, g, b] as 0–1 numbers.
function rgbOf(c) {
  const h = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(c || '');
  if (h) return h.slice(1, 4).map(x => parseInt(x, 16) / 255);
  const m = /^color\(srgb ([-\d.]+) ([-\d.]+) ([-\d.]+)/.exec(c || '');
  return m ? m.slice(1, 4).map(Number) : null;
}
const lum = (rgb) => rgb.map(v => Math.max(0, Math.min(1, v))).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
// How strongly a space's Arc colours show. "Full" is what Arc saved: its colours and its own
// intensity setting, nothing added.
const STRENGTH = { full: 1, medium: 0.7, soft: 0.42 };
function themeLook(sp) {
  const th = !sp.private && sp.theme && Array.isArray(sp.theme.base) && sp.theme.base.length ? sp.theme : null;
  if (!th) return null;
  const darkBase = th.appearance === 'dark';
  const show = (typeof th.intensity === 'number' ? th.intensity : 1) * (STRENGTH[sp.strength] || 1);
  const under = darkBase ? [0.07, 0.07, 0.09] : [1, 1, 1];
  const seen = th.base.map(rgbOf).filter(Boolean).map(c => c.map((v, i) => v * show + under[i] * (1 - show)));
  // Arc's own text colour, unless it can't be read on these colours; then white (or near-black).
  const ink = (darkBase ? th.dark?.title : th.light?.title) || (darkBase ? '#f2f0f7' : '#1d1b24');
  const other = darkBase ? '#17151d' : '#ffffff';
  const worst = (c) => Math.min(...seen.map(s => contrast(rgbOf(c), s)));
  const use = seen.length && worst(ink) < 2.6 && worst(other) > worst(ink) ? other : ink;
  return { th, show, under, ink: use, lightInk: lum(rgbOf(use)) > 0.4 };
}

// Puts a space's look on an element (see ui.css). Background layers also get the gradient.
function dress(el, sp, { background = false } = {}) {
  const look = themeLook(sp);
  const th = look && look.th;
  // Like Arc, a coloured space looks the same whether the Mac is in light or dark mode.
  el.classList.toggle('theme-dark', !!look && look.lightInk);
  el.classList.toggle('theme-light', !!look && !look.lightInk);
  el.classList.toggle('private', !!sp.private);
  const set = (k, v) => el.style.setProperty(k, v || 'initial');
  set('--space', sp.color);
  set('--ink', look && look.ink);
  if (!background) return;
  set('--g1', th && th.base[0]);
  set('--g2', th && (th.base[1] || th.base[0]));
  set('--g3', th && th.overlay);
  set('--wash', look && `rgb(${look.under.map(v => Math.round(v * 255)).join(' ')} / ${(1 - look.show).toFixed(3)})`);
  el.classList.toggle('solid', !!look); // the desktop doesn't show through, which would shift the colours
  set('--grain', th ? String(Math.min(0.5, (th.noise || 0) * 0.45)) : '0');
}

// Two background layers: the current space's, and the one it's turning into.
const bg = { on: $('#bg').children[0], next: $('#bg').children[1], key: '', nextKey: '', t: 0, anims: [] };
for (const el of [bg.on, bg.next]) el.classList.add('themed');
const lookOf = (sp) => JSON.stringify([sp.color, sp.theme || 0, sp.strength || 0, !!sp.private]);
const under = (t) => 1 - t ** 3; // the old layer stays nearly full until the new one covers it
function stopBg() { bg.anims.forEach(a => a.cancel()); bg.anims = []; }
function blendBg(sp, t) { // t: 0 = current space's colours, 1 = sp's
  stopBg();
  const key = lookOf(sp);
  if (bg.nextKey !== key) { dress(bg.next, sp, { background: true }); bg.nextKey = key; }
  bg.t = t;
  bg.next.classList.add('fading');
  bg.on.classList.add('fading');
  bg.next.style.opacity = String(t);
  bg.on.style.opacity = String(under(t));
}
function settleBg() {
  bg.anims = [];
  bg.t = 0;
  for (const el of [bg.on, bg.next]) { el.style.opacity = ''; el.classList.remove('fading'); }
}
function finishBg(ms, back = false) { // carry on from wherever the swipe left it
  if (!bg.next.classList.contains('fading')) return;
  stopBg();
  const from = bg.t;
  const steps = [0, 0.25, 0.5, 0.75, 1].map(k => (back ? from * (1 - k) : from + (1 - from) * k));
  const o = { duration: ms, easing: 'ease-out', fill: 'both' };
  const a = bg.next.animate(steps.map(t => ({ opacity: t })), o);
  const b = bg.on.animate(steps.map(t => ({ opacity: under(t) })), o);
  bg.anims = [a, b];
  a.onfinish = () => {
    if (!back) { [bg.on, bg.next] = [bg.next, bg.on]; bg.on.classList.add('on'); bg.next.classList.remove('on'); bg.key = bg.nextKey; bg.nextKey = ''; }
    a.cancel(); b.cancel();
    settleBg();
  };
}
function setBg(sp) {
  const key = lookOf(sp);
  if (bg.key === key && !bg.anims.length) return;
  if (!bg.key || reduceMotion()) {
    stopBg(); settleBg();
    dress(bg.on, sp, { background: true });
    bg.on.classList.add('on');
    bg.key = key; bg.nextKey = '';
    return;
  }
  if (bg.anims.length && bg.nextKey === key) return; // already on its way there
  blendBg(sp, bg.nextKey === key ? bg.t : 0);
  finishBg(380);
}

// ------------------------------------------------------------------ motion
// Movement follows a spring that starts at the speed your fingers had. The curve is handed to
// the browser as one animation, so it runs on the GPU without waking this page every frame.
const STIFF = 17; // 1/s: how firmly it settles
const springAt = (sec, v) => 1 - (1 + (STIFF - v) * sec) * Math.exp(-STIFF * sec); // 0 → 1
function springCurve(v = 0) {
  const speed = Math.max(-6, Math.min(STIFF * 1.35, v));
  const ms = 420;
  const pts = Array.from({ length: 29 }, (_, i) => (i === 28 ? 1 : springAt((i / 28) * (ms / 1000), speed)).toFixed(4));
  return { duration: ms, easing: `linear(${pts.join(', ')})` };
}
const shiftOf = (el) => { const t = getComputedStyle(el).transform; return t === 'none' ? 0 : new DOMMatrix(t).m41; };

// ------------------------------------------------------------------ moving between spaces
const spaceView = $('#space-view');
const pager = $('#pager');
let ghost = null; // { el, dir, spaceId }: a still copy of the neighbouring space
const pageW = () => pager.clientWidth + 14;

function dropGhost() { if (ghost) { ghost.el.remove(); ghost = null; } }
function stopSlide() {
  const x = shiftOf(spaceView);
  for (const el of [spaceView, ghost && ghost.el]) if (el) el.getAnimations().forEach(a => a.cancel());
  return x;
}
function fillGhost(el, sp) {
  $('.space-icon', el).textContent = sp.icon;
  $('.space-name', el).textContent = sp.name;
  const profile = sp.profile || 'Default';
  $('.space-profile', el).textContent = profile === 'Default' ? '' : profile;
  $('#pinned', el).innerHTML = renderList(sp.pinned, 'pinned', sp);
  $('#today', el).innerHTML = renderList(sp.today, 'today', sp);
}
function makeGhost(sp, dir) {
  if (ghost && ghost.spaceId === sp.id && ghost.dir === dir) return;
  dropGhost();
  const el = spaceView.cloneNode(true);
  el.removeAttribute('style');
  el.className = 'ghost themed';
  el.setAttribute('aria-hidden', 'true');
  fillGhost(el, sp);
  dress(el, sp);
  pager.appendChild(el);
  ghost = { el, dir, spaceId: sp.id };
}
// While swiping: x is how far the current space has been moved (negative = towards the next).
function dragSpaces(x) {
  const ids = state.spaces;
  const i = ids.findIndex(s => s.id === activeSpace().id);
  const dir = x < 0 ? 1 : -1;
  const target = x === 0 ? null : ids[i + dir];
  if (target) {
    makeGhost(target, dir);
    ghost.el.style.transform = `translateX(${(x + dir * pageW()).toFixed(1)}px)`;
    blendBg(target, Math.min(1, Math.abs(x) / pageW()));
  } else { dropGhost(); if (bg.t) blendBg(activeSpace(), 0); }
  spaceView.style.transform = x ? `translateX(${x.toFixed(1)}px)` : '';
}
function slide(el, from, to, curve) {
  el.style.transform = to ? `translateX(${to}px)` : '';
  return el.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], curve);
}
function springBack(v = 0) {
  const x = stopSlide();
  if (!x || reduceMotion()) { spaceView.style.transform = ''; dropGhost(); if (bg.next.classList.contains('fading')) { stopBg(); settleBg(); } return; }
  const curve = springCurve(v);
  const g = ghost;
  slide(spaceView, x, 0, curve).onfinish = () => { if (g && ghost === g) dropGhost(); };
  if (g) slide(g.el, x + g.dir * pageW(), g.dir * pageW(), curve);
  finishBg(curve.duration * 0.7, true);
}
// Called while drawing a different space: `old` is a copy of the space being left.
function slideToSpace(old, x, dir, v) {
  if (reduceMotion()) return;
  const w = pageW();
  old.className = 'ghost themed';
  dropGhost();
  pager.appendChild(old);
  ghost = { el: old, dir: -dir, spaceId: null };
  const g = ghost;
  const curve = springCurve(v);
  slide(old, x, -dir * w, curve);
  slide(spaceView, x + dir * w, 0, curve).onfinish = () => { if (ghost === g) dropGhost(); };
}

function render() {
  if (!state) return;
  if (editing || dragging) { pendingRender = true; return; }
  pendingRender = false;
  const sp = activeSpace();
  const st = state.settings;
  const root = document.documentElement;
  const spaceChanged = !!lastSpaceId && lastSpaceId !== sp.id;
  let leaving = null; // a copy of the space we're leaving, and where it was on screen
  if (spaceChanged && !reduceMotion()) {
    const x = stopSlide();
    const el = spaceView.cloneNode(true);
    const was = state.spaces.find(x2 => x2.id === lastSpaceId);
    if (was) dress(el, was); else el.style.cssText = root.style.cssText;
    leaving = { el, x };
  }
  root.classList.toggle('lowpower', !!state.lowPower);
  dress(root, sp);
  setBg(sp);
  root.style.setProperty('--sidebar-w', st.sidebarWidth + 'px');
  root.classList.toggle('fs', !!state.windowFullscreen);
  syncSidebar(st.sidebarVisible !== false);

  // favorites (each profile has its own set, like Arc); they fade over when the profile changes
  const profile = sp.profile || 'Default';
  if (lastProfile !== null && lastProfile !== profile && !reduceMotion()) restartAnimation($('#favorites'), 'fade-in');
  lastProfile = profile;
  setHTML($('#favorites'), state.favorites.filter(f => f.type === 'tab' && (f.profile || 'Default') === profile).map(f => {
    const loaded = state.loaded.includes(f.id);
    const act = sp.activeTabId === f.id || (sp.split && (sp.split.a === f.id || sp.split.b === f.id));
    return `<div class="fav-tile ${act ? 'active' : ''} ${loaded ? '' : 'unloaded'}" data-id="${f.id}" draggable="true" title="${esc(titleOf(f))}">${favIcon(f, 18)}</div>`;
  }).join(''));

  // space header
  if (!editing) {
    $('#space-header .space-icon').textContent = sp.icon;
    $('#space-header .space-name').textContent = sp.name;
    $('#space-header .space-profile').textContent = profile === 'Default' ? '' : profile;
    $('#space-header .space-profile').title = profile === 'Default' ? '' : `This space signs in with the separate “${profile}” profile`;
  }

  setHTML($('#pinned'), renderList(sp.pinned, 'pinned', sp), { animateNew: !spaceChanged });
  setHTML($('#today'), renderList(sp.today, 'today', sp), { animateNew: !spaceChanged });
  $('#btn-clear').style.display = sp.today.length ? '' : 'none';

  // spaces bar
  setHTML($('#spaces'), state.spaces.map((s, i) =>
    `<button class="space-btn ${s.id === sp.id ? 'active' : ''}" data-space="${s.id}" title="${esc(s.name)}${i < 9 ? ` (Ctrl+${i + 1})` : ''}">${esc(s.icon)}</button>`).join(''));
  $('#btn-archive').title = `Archived tabs (${state.archiveCount})`;

  // downloads button
  const dl = state.downloads || { count: 0, active: 0, progress: null };
  const dlb = $('#btn-downloads');
  dlb.hidden = !dl.count;
  dlb.classList.toggle('active', dl.active > 0);
  dlb.style.setProperty('--p', dl.progress == null ? 0.25 : dl.progress);
  dlb.title = dl.active ? `Downloading ${dl.active} file${dl.active === 1 ? '' : 's'}${dl.progress != null ? ` (${Math.round(dl.progress * 100)}%)` : ''}` : 'Downloads';

  renderMedia(state.media);

  // slide when the space changes (direction follows the order of the space icons)
  if (spaceChanged) {
    const ids = state.spaces.map(x => x.id);
    const from = ids.indexOf(lastSpaceId);
    const dir = swipeDir || (from < 0 || ids.indexOf(sp.id) > from ? 1 : -1);
    if (leaving) {
      leaving.el.style.top = `${-$('#scroll').scrollTop}px`;
      $('#scroll').scrollTop = 0;
      slideToSpace(leaving.el, leaving.x, dir, swipeSpeed);
    } else $('#scroll').scrollTop = 0;
  }
  swipeDir = 0;
  swipeSpeed = 0;
  lastSpaceId = sp.id;

  // url bar + nav buttons
  const active = sp.activeTabId ? findItem(sp.activeTabId) : null;
  const lv = active ? state.live[active.id] || {} : {};
  const urlText = $('#url-text');
  if (active) {
    urlText.textContent = host(active.url) || active.url;
    urlText.classList.remove('placeholder');
    $('#url-lock').innerHTML = /^https:/.test(active.url) ? ICONS.lock : '';
    $('#urlbar').title = active.url;
    $('#url-copy').classList.add('on');
  } else {
    $('#url-copy').classList.remove('on');
    urlText.textContent = 'Search or enter URL';
    urlText.classList.add('placeholder');
    $('#url-lock').innerHTML = '';
    $('#urlbar').title = '';
  }
  $('#btn-back').disabled = !lv.canGoBack;
  $('#btn-forward').disabled = !lv.canGoForward;
  $('#btn-reload').innerHTML = lv.loading ? ICONS.stop : ICONS.reload;
  $('#btn-reload').title = lv.loading ? 'Stop' : 'Reload';

  // content panes
  const content = $('#content');
  const wantPanes = sp.split ? 2 : 1;
  let panes = [...content.querySelectorAll('.pane')];
  while (panes.length < wantPanes) { const p = document.createElement('div'); p.className = 'pane'; content.insertBefore(p, $('#empty')); panes.push(p); }
  while (panes.length > wantPanes) panes.pop().remove();
  panes.forEach((p, i) => p.classList.toggle('focused', !!sp.split && ((i === 0 && sp.split.focus === 'a') || (i === 1 && sp.split.focus === 'b'))));
  document.body.classList.toggle('no-tab', !sp.activeTabId);

  // Under a page that fills the window, no animation frames may come: don't wait for one.
  if (document.hidden || document.body.classList.contains('undocked')) reportLayout(); else requestAnimationFrame(reportLayout);
}

// Where the page goes. While the sidebar is moving, the page only shifts sideways (`dx`): it
// isn't resized until the end, so the site lays itself out once instead of on every frame.
let baseRects = [];
function measure() {
  baseRects = [...document.querySelectorAll('#content .pane')].map(p => {
    const r = p.getBoundingClientRect();
    return { x: r.left - side.dx, y: r.top - side.dy, width: r.width, height: r.height };
  });
}
let lastLayout = '';
function sendLayout() {
  const panes = baseRects.map(r => ({ ...r, x: r.x + side.dx, y: r.y + side.dy, radius: side.radius }));
  const key = JSON.stringify(panes);
  if (key === lastLayout) return;
  lastLayout = key;
  drift.reportLayout(panes);
}
function reportLayout() { if (side.busy) return; measure(); sendLayout(); }

// ------------------------------------------------------------------ showing and hiding the sidebar
// p: 0 = away, 1 = fully out. "undocked" = the page fills the whole window, edge to edge, and
// the sidebar, if it's out, has pushed it aside (and down a little, with rounded corners, so it
// lines up with where the page sits when the sidebar stays).
const side = { docked: null, p: 1, dx: 0, dy: 0, radius: 10, target: 1, busy: false, raf: 0, edge: false };
const gapPx = 8;
const sideWidth = () => (state ? state.settings.sidebarWidth : 260);
function placeSidebar(p) {
  side.p = p;
  const undocked = document.body.classList.contains('undocked');
  side.dx = undocked ? Math.round(sideWidth() * p) : 0;
  side.dy = undocked ? Math.round(gapPx * p) : 0;
  side.radius = undocked ? Math.round(10 * p) : 10;
  $('#sidebar').style.transform = p >= 1 ? '' : `translateX(${((p - 1) * (sideWidth() + 2)).toFixed(1)}px)`;
  $('#content').style.transform = side.dx ? `translate(${side.dx}px, ${side.dy}px)` : '';
  $('#content').style.setProperty('--pane-r', side.radius + 'px');
  $('#sidebar').classList.toggle('away', p <= 0);
}
// Uncovers a sliver of this document, so it wakes up and can draw the animation that follows.
function wake() {
  if (!document.hidden || reduceMotion()) return Promise.resolve();
  placeSidebar(0.02);
  sendLayout();
  return new Promise((r) => { document.addEventListener('visibilitychange', r, { once: true }); setTimeout(r, 150); });
}
function moveSidebar(to, done) {
  cancelAnimationFrame(side.raf);
  clearTimeout(side.guard);
  side.target = to;
  const from = side.p;
  if (from === to || reduceMotion() || document.hidden) { placeSidebar(to); side.busy = false; sendLayout(); done(); return; }
  side.busy = true;
  const end = () => { clearTimeout(side.guard); cancelAnimationFrame(side.raf); side.busy = false; done(); };
  clearTimeout(side.guard);
  side.guard = setTimeout(() => { placeSidebar(to); sendLayout(); end(); }, 900); // if no frames come
  const t0 = performance.now();
  const step = (now) => {
    const sec = Math.max(0, now - t0) / 1000;
    const k = sec >= 0.36 ? 1 : springAt(sec, 0) / springAt(0.36, 0);
    placeSidebar(from + (to - from) * k);
    sendLayout();
    if (k < 1) side.raf = requestAnimationFrame(step);
    else end();
  };
  side.raf = requestAnimationFrame(step);
}
function undock() {
  if (document.body.classList.contains('undocked')) return;
  document.body.classList.add('undocked');
  side.dx = 0;
  side.dy = 0;
  $('#content').style.transform = '';
  measure(); // the page's full size, with the sidebar away
}
function dock() { document.body.classList.remove('undocked'); placeSidebar(1); reportLayout(); }
function syncSidebar(visible) {
  if (side.docked === visible) return;
  const first = side.docked === null;
  side.docked = visible;
  closeEdge({ stay: true });
  if (visible) { if (first) { side.p = 1; dock(); } else wake().then(() => { if (side.docked) moveSidebar(1, dock); }); return; }
  undock();
  placeSidebar(first ? 0 : side.p);
  if (first) reportLayout(); else moveSidebar(0, reportLayout);
}

// With the sidebar hidden, touching the window's left edge brings it out; leaving puts it away.
let edgeTimer = null;
function openEdge() {
  if (side.docked || side.edge) return;
  side.edge = true;
  dispatch('edge-open', { open: true });
  wake().then(() => { if (side.edge) moveSidebar(1, () => {}); });
  watchEdge();
}
function closeEdge({ stay = false } = {}) {
  clearTimeout(edgeTimer);
  if (!side.edge) return;
  side.edge = false;
  dispatch('edge-open', { open: false });
  if (!stay) moveSidebar(0, reportLayout);
}
async function watchEdge() {
  clearTimeout(edgeTimer);
  if (!side.edge) return;
  const inside = editing || dragging || sw || await drift.cursorInSidebar(sideWidth() + 6);
  if (!side.edge) return;
  if (inside) edgeTimer = setTimeout(watchEdge, 400); else closeEdge();
}
drift.onEdge(openEdge); // over a page
$('#edge').addEventListener('mouseenter', () => { clearTimeout(edgeTimer); edgeTimer = setTimeout(openEdge, 70); });
$('#edge').addEventListener('mouseleave', () => { if (!side.edge) clearTimeout(edgeTimer); });
$('#sidebar').addEventListener('mouseleave', () => { if (side.edge) { clearTimeout(edgeTimer); edgeTimer = setTimeout(watchEdge, 180); } });

new ResizeObserver(() => reportLayout()).observe($('#content'));
window.addEventListener('resize', () => { if (side.busy) { cancelAnimationFrame(side.raf); clearTimeout(side.guard); side.busy = false; placeSidebar(side.target); if (side.docked) dock(); } reportLayout(); });

// Updates carry only what changed; the rest is kept from before.
const known = new Map(); // space id -> space
drift.onState((m) => {
  if (m.icons) addIcons(m.icons);
  for (const [id, sp] of Object.entries(m.spaces || {})) known.set(id, sp);
  const rest = m.rest || {};
  if (!state && !m.rest) return;
  state = { ...state, ...rest };
  if (m.favorites) state.favorites = m.favorites;
  for (const id of [...known.keys()]) if (!state.order.includes(id)) known.delete(id);
  state.spaces = state.order.map(id => known.get(id)).filter(Boolean);
  render();
});
// Tell Drift when nobody can see the window, so it stops sending updates.
document.addEventListener('visibilitychange', () => dispatch('ui-visible', { visible: !document.hidden }));

// ------------------------------------------------------------------ what's playing elsewhere
function renderMedia(m) {
  const el = $('#media');
  el.classList.toggle('show', !!m);
  if (!m) return;
  el.dataset.id = m.id;
  const t = findItem(m.id) || { title: m.title };
  setHTML(el, `<span class="fav">${favIcon(t)}</span><span class="title" title="${esc(m.title)}">${esc(m.title)}</span>
    <button data-media="toggle" title="${m.on ? 'Pause' : 'Play'}">${m.on ? ICONS.pause : ICONS.play}</button>
    <button data-media="float" class="${m.floating ? 'on' : ''}" title="Float the video">${ICONS.float}</button>
    <button data-media="mute" title="${m.muted ? 'Unmute' : 'Mute'}">${m.muted ? ICONS.muted : ICONS.speaker}</button>
    <button data-media="dismiss" title="Hide this">${ICONS.close}</button>`);
}
$('#media').addEventListener('click', (e) => {
  const id = $('#media').dataset.id;
  const b = e.target.closest('[data-media]');
  if (!b) return dispatch('select', { id });
  dispatch('command', { id: b.dataset.media === 'mute' ? `toggle-mute:${id}` : `media-${b.dataset.media}:${id}` });
});

// ------------------------------------------------------------------ toasts
let toastTimer = null;
drift.onToast(({ text, action }) => {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  t.classList.toggle('clickable', !!action);
  t.onclick = action ? () => { drift.dispatch(action); t.classList.remove('show'); } : null;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), action ? 5000 : 2200);
});

// ------------------------------------------------------------------ clicks
const dispatch = (type, extra = {}) => drift.dispatch({ type, ...extra });

$('#btn-sidebar').onclick = () => dispatch('command', { id: 'toggle-sidebar' });
$('#btn-back').onclick = () => dispatch('nav', { op: 'back' });
$('#btn-forward').onclick = () => dispatch('nav', { op: 'forward' });
$('#btn-reload').onclick = () => {
  const sp = activeSpace();
  const lv = state && sp.activeTabId ? state.live[sp.activeTabId] || {} : {};
  dispatch('nav', { op: lv.loading ? 'stop' : 'reload' });
};
$('#url-copy').onclick = (e) => { e.stopPropagation(); dispatch('command', { id: 'copy-url' }); };
$('#urlbar').onclick = () => {
  const sp = activeSpace();
  const it = sp.activeTabId && findItem(sp.activeTabId);
  dispatch('open-palette', it ? { mode: 'edit', text: it.url } : { mode: 'new' });
};
$('#newtab').onclick = () => dispatch('open-palette', { mode: 'new' });
$('#content').onclick = () => { if (!activeSpace().activeTabId) dispatch('open-palette', { mode: 'new' }); };
$('#btn-clear').onclick = () => dispatch('command', { id: 'clear-today' });
$('#btn-archive').onclick = () => dispatch('command', { id: 'show-archive' });
$('#btn-newspace').onclick = () => dispatch('new-space');
$('#btn-downloads').onclick = () => dispatch('command', { id: 'show-downloads' });

// Two-finger swipe left/right: the spaces follow your fingers, the next one already beside the
// current one and its colours blending in. Let go early and it springs back; at the first and
// last space it only gives a little. swipe.js works out what the fingers are doing.
const swipe = new SwipeTracker();
let sw = false; // fingers (or their momentum) are moving the spaces
let swipeTimer = 0;
let caught = 0; // how far off its place the space still was when new fingers caught it mid-slide
const rubber = (x) => Math.sign(x) * 46 * (1 - Math.exp(-Math.abs(x) / 140));
const swipeWorld = () => {
  const ids = state.spaces.map(x => x.id);
  const i = ids.indexOf(activeSpace().id);
  return { ids, i, width: pageW(), can: (dir) => i + dir >= 0 && i + dir < ids.length };
};
function goBySwipe(dir, speed, w) {
  swipeDir = dir;
  swipeSpeed = speed;
  dispatch('switch-space', { id: w.ids[w.i + dir] });
}
function swipeEnded() {
  if (!sw) return;
  sw = false;
  const w = swipeWorld();
  const a = swipe.end(w);
  if (a && a.commit) goBySwipe(a.dir, a.speed, w); else if (a && a.cancel) springBack();
}
function follow(a, w) {
  sw = true;
  if (a.begin) caught = stopSlide();
  if (a.commit) goBySwipe(a.dir, a.speed, w);
  else if (a.move) dragSpaces((w.can(Math.sign(a.x)) ? -a.x : rubber(-a.x)) + caught * Math.max(0, 1 - Math.abs(a.x) / 80));
}
const canSwipe = () => state && !editing && !dragging && state.spaces.length > 1;
// macOS says exactly when fingers touch the trackpad, move and lift (native/window.mm), so a
// swipe can't be mistaken for leftover momentum, and letting go is noticed at once.
drift.onSwipe(({ phase, dx, t }) => {
  if (!canSwipe()) return;
  clearTimeout(swipeTimer);
  if (phase === 'began') { swipe.reset(); return; }
  const w = swipeWorld();
  if (phase === 'moved') { const a = swipe.feed(-dx, 0, t * 1000, w); if (a) follow(a, w); } else swipeEnded();
});
// A mouse with a sideways wheel has no fingers to report. Its movement is read from the scrolling.
$('#app').addEventListener('wheel', (e) => {
  if (!canSwipe()) return;
  const w = swipeWorld();
  const a = swipe.feed(e.deltaX, e.deltaY, e.timeStamp, w);
  clearTimeout(swipeTimer);
  // Nothing for a moment means it's over. One more turn of the queue first, in case this page was
  // busy and more movement is already waiting.
  swipeTimer = setTimeout(() => { swipeTimer = setTimeout(swipeEnded, 0); }, 110);
  if (!a) return; // scrolling up or down: leave it alone
  e.preventDefault();
  follow(a, w);
}, { passive: false });
$('#traffic').onclick = (e) => { const b = e.target.closest('[data-win]'); if (b) dispatch('window', { op: b.dataset.win }); };

$('#spaces').addEventListener('click', (e) => {
  const b = e.target.closest('[data-space]');
  if (b) dispatch('switch-space', { id: b.dataset.space });
});
$('#spaces').addEventListener('contextmenu', (e) => {
  const b = e.target.closest('[data-space]');
  if (b) { e.preventDefault(); drift.contextMenu({ kind: 'space', id: b.dataset.space }); }
});
$('#space-header').addEventListener('dblclick', (e) => {
  if (e.target.closest('.space-icon')) startEdit({ kind: 'space-icon', id: activeSpace().id });
  else startEdit({ kind: 'space', id: activeSpace().id });
});
$('#space-header').addEventListener('contextmenu', (e) => { e.preventDefault(); drift.contextMenu({ kind: 'space', id: activeSpace().id }); });

const scroll = $('#scroll');
scroll.addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]');
  const row = e.target.closest('[data-id]');
  if (!row || row.closest('#newtab')) return;
  const id = row.dataset.id;
  if (act && act.dataset.act === 'close') {
    e.stopPropagation();
    const r = act.closest('.row');
    if (r && r.classList.contains('leaving')) return;
    // Unpinned tabs slide away before they close.
    if (r && r.closest('#today') && !reduceMotion()) { r.classList.add('leaving'); setTimeout(() => dispatch('close', { id }), 150); }
    else dispatch('close', { id });
    return;
  }
  if (act && act.dataset.act === 'reset') { e.stopPropagation(); dispatch('reset-pinned', { id }); return; }
  if (act && act.dataset.act === 'mute') { e.stopPropagation(); dispatch('command', { id: 'toggle-mute:' + id }); return; }
  if (row.classList.contains('folder')) {
    row.parentElement.classList.toggle('open'); // opens straight away; the state catches up
    dispatch('toggle-folder', { id });
    return;
  }
  if (row.classList.contains('folder-wrap')) return;
  if (e.altKey) { dispatch('split-with', { id }); return; } // ⌥-click: beside the current tab
  dispatch('select', { id });
});
scroll.addEventListener('auxclick', (e) => {
  if (e.button !== 1) return;
  const row = e.target.closest('.row.tab, .fav-tile');
  if (row) { e.preventDefault(); dispatch('close', { id: row.dataset.id }); }
});
scroll.addEventListener('dblclick', (e) => {
  const row = e.target.closest('.row[data-id]');
  if (row && !e.target.closest('[data-act]')) startEdit({ kind: 'item', id: row.dataset.id });
});
scroll.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const row = e.target.closest('.row[data-id], .fav-tile');
  if (row) return drift.contextMenu({ kind: 'item', id: row.dataset.id });
  if (e.target.closest('#favorites')) return drift.contextMenu({ kind: 'favorites' });
  if (e.target.closest('#pinned, #space-header')) return drift.contextMenu({ kind: 'pinned' });
  if (e.target.closest('#today, #divider, #dropzone-end')) return drift.contextMenu({ kind: 'today' });
});

// ------------------------------------------------------------------ inline rename
drift.onEdit((e) => startEdit(e));

function startEdit({ kind, id }) {
  let host, current;
  if (kind === 'space' || kind === 'space-icon') {
    const sp = state.spaces.find(s => s.id === id);
    if (!sp) return;
    host = $(kind === 'space' ? '#space-header .space-name' : '#space-header .space-icon');
    current = kind === 'space' ? sp.name : sp.icon;
  } else {
    const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
    const it = findItem(id);
    if (!row || !it) return;
    host = $('.title', row);
    current = it.type === 'folder' ? it.title : titleOf(it);
  }
  if (!host || editing) return;
  editing = true;
  const input = document.createElement('input');
  input.className = 'inline-input';
  input.value = current;
  input.spellcheck = false;
  const prev = host.innerHTML;
  host.innerHTML = '';
  host.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    editing = false;
    const v = input.value.trim();
    host.innerHTML = prev;
    if (commit && v !== current) dispatch('rename', { kind, id, title: v });
    for (const k of Object.keys(lastHTML)) delete lastHTML[k];
    render();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
}

// ------------------------------------------------------------------ drag & drop
let dragId = null;
let dropInfo = null;

function clearMarkers() {
  document.querySelectorAll('.drop-before, .drop-after, .drop-into, .drop-target-empty, .drop-target')
    .forEach(el => el.classList.remove('drop-before', 'drop-after', 'drop-into', 'drop-target-empty', 'drop-target'));
}

document.addEventListener('dragstart', (e) => {
  const el = e.target.closest && e.target.closest('[draggable="true"][data-id]');
  if (!el || editing) return;
  dragId = el.dataset.id;
  dragging = true;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'drift:' + dragId);
  setTimeout(() => el.classList.add('dragging'), 0);
  $('#favorites').classList.add('drop-target');
});

document.addEventListener('dragend', () => {
  dragId = null;
  dragging = false;
  dropInfo = null;
  clearMarkers();
  document.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
  for (const k of Object.keys(lastHTML)) delete lastHTML[k];
  render();
});

function computeDrop(e) {
  const sp = activeSpace();
  const dragged = findItem(dragId);
  if (!dragged) return null;

  const spaceBtn = e.target.closest('.space-btn');
  if (spaceBtn) {
    if (spaceBtn.dataset.space === sp.id) return null;
    return { el: spaceBtn, cls: 'drop-into', action: { type: 'move-to-space', id: dragId, spaceId: spaceBtn.dataset.space } };
  }

  const tile = e.target.closest('.fav-tile');
  const favs = e.target.closest('#favorites');
  if (tile || favs) {
    if (dragged.type === 'folder') return null;
    if (tile) {
      if (tile.dataset.id === dragId) return null;
      return { el: tile, cls: 'drop-before', action: { type: 'move', id: dragId, target: { section: 'favorites', beforeId: tile.dataset.id } } };
    }
    return { el: favs, cls: 'drop-target', action: { type: 'move', id: dragId, target: { section: 'favorites' } } };
  }

  const row = e.target.closest('.row[data-id]');
  if (row && row.closest('#scroll') && !row.closest('#newtab')) {
    const list = row.closest('.list');
    if (!list) return null;
    const section = list.dataset.section;
    const parentId = list.dataset.parent || null;
    const rowId = row.dataset.id;
    if (rowId === dragId) return null;
    if (section === 'today' && dragged.type === 'folder') return null;
    const r = row.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    const isFolder = row.classList.contains('folder');
    const unit = isFolder ? row.parentElement : row; // folder-wrap is the sibling unit
    if (isFolder && y > 0.28 && y < 0.72) {
      if (dragged.type === 'folder' && containsId(dragged, rowId)) return null;
      return { el: row, cls: 'drop-into', action: { type: 'move', id: dragId, target: { section, spaceId: sp.id, parentId: rowId } } };
    }
    if (y < 0.5) {
      return { el: row, cls: 'drop-before', action: { type: 'move', id: dragId, target: { section, spaceId: sp.id, parentId, beforeId: rowId } } };
    }
    let next = unit.nextElementSibling;
    if (next && next.dataset.id === dragId) next = next.nextElementSibling;
    return {
      el: isFolder ? unit : row, cls: 'drop-after',
      action: { type: 'move', id: dragId, target: { section, spaceId: sp.id, parentId, beforeId: next ? next.dataset.id : null } },
    };
  }

  const pinned = e.target.closest('#pinned, #space-header');
  if (pinned) return { el: $('#pinned'), cls: 'drop-target-empty', action: { type: 'move', id: dragId, target: { section: 'pinned', spaceId: sp.id } } };
  const today = e.target.closest('#today, #divider, #newtab, #dropzone-end');
  if (today && dragged.type !== 'folder') {
    return { el: $('#today'), cls: 'drop-target-empty', action: { type: 'move', id: dragId, target: { section: 'today', spaceId: sp.id } } };
  }
  return null;
}

function containsId(folder, id) {
  return (folder.children || []).some(c => c.id === id || (c.type === 'folder' && containsId(c, id)));
}

document.addEventListener('dragover', (e) => {
  if (!dragId) return;
  const info = computeDrop(e);
  clearMarkers();
  $('#favorites').classList.add('drop-target');
  dropInfo = info;
  if (!info) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  info.el.classList.add(info.cls);
});

document.addEventListener('drop', (e) => {
  if (!dragId) return;
  e.preventDefault();
  const info = dropInfo || computeDrop(e);
  if (info) drift.dispatch(info.action);
});

// ------------------------------------------------------------------ sidebar resize
$('#resizer').addEventListener('pointerdown', (e) => {
  const el = e.currentTarget;
  el.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startW = state ? state.settings.sidebarWidth : 260;
  let w = startW;
  // The page is moved, not resized, until you let go.
  side.busy = true;
  undock();
  const place = () => {
    document.documentElement.style.setProperty('--sidebar-w', w + 'px');
    side.dx = Math.round(w);
    side.dy = gapPx;
    side.radius = 10;
    $('#content').style.transform = `translate(${side.dx}px, ${side.dy}px)`;
    $('#content').style.setProperty('--pane-r', '10px');
    sendLayout();
  };
  place();
  let frame = 0;
  const move = (ev) => {
    w = Math.max(200, Math.min(440, startW + ev.clientX - startX));
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); });
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    cancelAnimationFrame(frame);
    side.busy = false;
    if (state) state.settings.sidebarWidth = w;
    dock();
    dispatch('sidebar-width', { width: w });
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
});
