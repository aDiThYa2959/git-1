'use strict';
/* global drift, ICONS */
// Sidebar renderer. State comes from the main process; every user action goes back as a dispatch.

const $ = (s, el = document) => el.querySelector(s);
const isMac = drift.platform === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl';
document.documentElement.classList.toggle('mac', isMac);

let state = null;
let shownId = null; // the space on show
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

function watchIcons(el) { el.querySelectorAll('img[data-letter]').forEach(img => { if (!img.onerror) img.onerror = () => iconFailed(img); }); }

function setHTML(el, html, { animateNew = false } = {}) {
  if (lastHTML[el.id] === html) return;
  const first = !(el.id in lastHTML);
  lastHTML[el.id] = html;
  tpl.innerHTML = html;
  const added = [];
  morphChildren(el, tpl.content, added);
  watchIcons(el);
  if (animateNew && !first && !reduceMotion()) {
    for (const n of added) {
      const row = n.classList.contains('row') ? n : n.querySelector(':scope > .row');
      if (!row) continue;
      row.classList.add('appear');
      row.addEventListener('animationend', () => row.classList.remove('appear'), { once: true });
    }
  }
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
  return { th, show, under, ink: use, lightInk: lum(rgbOf(use)) > 0.4, seen };
}
// The same in three plain colours, for the part of the window where no page is.
const dark = matchMedia('(prefers-color-scheme: dark)');
function plainLook(sp) {
  const look = themeLook(sp);
  const hex = (c) => '#' + c.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
  const own = rgbOf(sp.color) || [0.49, 0.42, 0.95];
  const night = sp.private || dark.matches;
  const base = night ? [0.106, 0.102, 0.125] : [0.965, 0.957, 0.945];
  const all = look && look.seen.length ? look.seen : [own.map((v, i) => v * (night ? 0.24 : 0.4) + base[i] * (night ? 0.76 : 0.6))];
  return { color: hex(all[0].map((_, i) => all.reduce((n, c) => n + c[i], 0) / all.length)), ink: look ? hex(rgbOf(look.ink)) : night ? '#f2f0f7' : '#1d1b24', mark: hex(own) };
}
dark.addEventListener('change', () => { if (state) drawFrame(activeSpace()); });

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
function stopBg() { bg.anims.forEach(a => a.cancel()); bg.anims = []; bg.done = null; }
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
  a.onfinish = bg.done = () => {
    bg.done = null;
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
  finishBg(280);
}

// ------------------------------------------------------------------ moving between spaces
// Each space is a page: its favorites on top, its tabs below. Two fingers move the page along with
// them, with the neighbouring one already beside it; letting go sends it on to the nearest page, or
// to the next one if the fingers were still moving. Spaces that share their favorites (one Arc
// profile) only move the tabs, and the favorites stay where they are.
const pager = $('#pager');
const spaceView = $('#space-view');
const lists = $('#scroll');
const scrolled = new Map(); // space id -> how far down its tabs were scrolled
const pageW = () => pager.clientWidth;
const profileOf = (sp) => sp.profile || 'Default';
const shown = () => state.spaces.find(sp => sp.id === shownId);
const blank = lists.cloneNode(true); // an empty page's tabs
let ghost = null; // the neighbouring space: { el, id, dir, html, movers }
let x = 0; // how far the current page is from its place
let flight = null; // the pages are moving by themselves: { id, anims }

function dropGhost() {
  if (!ghost) return;
  ghost.el.remove();
  for (const [own] of ghost.movers) { own.style.transform = ''; own.classList.remove('moving'); }
  ghost = null;
}
function makeGhost(sp, dir) {
  if (ghost && ghost.id === sp.id && ghost.dir === dir) return;
  dropGhost();
  const el = spaceView.cloneNode(false);
  el.removeAttribute('style');
  el.className = 'page ghost themed';
  el.setAttribute('aria-hidden', 'true');
  const fav = $('#favorites').cloneNode(false);
  const list = blank.cloneNode(true);
  el.append(fav, list);
  const html = { favorites: favoritesHTML(sp), pinned: renderList(sp.pinned, 'pinned', sp), today: renderList(sp.today, 'today', sp) };
  for (const k of Object.keys(html)) { const at = $('#' + k, el); at.innerHTML = html[k]; watchIcons(at); }
  drawHeader(el, sp);
  dress(el, sp);
  const shared = profileOf(sp) === profileOf(shown());
  if (shared) fav.style.visibility = 'hidden';
  const movers = [shared ? [lists, list] : [spaceView, el]];
  for (const pair of movers) for (const m of pair) m.classList.add('moving');
  pager.appendChild(el);
  list.scrollTop = scrolled.get(sp.id) || 0;
  ghost = { el, id: sp.id, dir, html, movers };
}
const shift = (px) => `translateX(${px.toFixed(2)}px)`;
function place() {
  if (!ghost) { spaceView.style.transform = x ? shift(x) : ''; spaceView.classList.toggle('moving', !!x); return; }
  for (const [own, other] of ghost.movers) { own.style.transform = shift(x); other.style.transform = shift(x + ghost.dir * pageW()); }
}
// Past the first and last space there's nothing, and the page only gives a little.
const rubber = (d) => Math.sign(d) * 255 * (1 - 1 / (0.15 * Math.abs(d) / 255 + 1));
function follow(to) { // to: where the fingers want the page
  const i = state.spaces.findIndex(sp => sp.id === shownId);
  const dir = to < 0 ? 1 : -1;
  const next = to ? state.spaces[i + dir] : null;
  if (next) {
    x = Math.max(-pageW(), Math.min(pageW(), to));
    if (!ghost && x) { spaceView.style.transform = ''; spaceView.classList.remove('moving'); }
    makeGhost(next, dir);
    blendBg(next, Math.abs(x) / pageW());
  } else {
    dropGhost();
    x = rubber(to);
    if (bg.t) blendBg(state.spaces[i], 0);
  }
  place();
}
// A spring without a swing, 0.25 s long, that starts at the speed the fingers had. It's worked out
// beforehand and handed over whole, so macOS plays it at the display's own rate, whatever Drift or
// the page are busy with meanwhile.
const OMEGA = 2 * Math.PI / 0.25;
function fly(to, speed, id) {
  const from = x - to;
  const b = Math.sign(speed + OMEGA * from) === Math.sign(from) ? speed + OMEGA * from : 0; // never past its place
  const at = (t) => to + (from + b * t) * Math.exp(-OMEGA * t);
  let end = 0.12;
  while (end < 0.6 && Math.abs(at(end) - to) > 0.4) end += 1 / 120;
  const n = Math.ceil(end * 120);
  const path = Array.from({ length: n + 1 }, (_, k) => (k === n ? to : at(end * k / n)));
  const o = { duration: end * 1000, easing: 'linear', fill: 'both' };
  const moves = ghost ? ghost.movers.flatMap(([own, other]) => [[own, 0], [other, ghost.dir * pageW()]]) : [[spaceView, 0]];
  const anims = moves.map(([el, off]) => el.animate(path.map(p => ({ transform: shift(p + off) })), o));
  const mine = flight = { id, anims };
  anims[0].onfinish = () => { if (flight === mine) land(); };
  finishBg(end * 1000 * 0.9, !id);
}
// Ends the movement where it is now. Returns how far the page on show then is from its place.
function land() {
  if (!flight) return x;
  const { id, anims } = flight;
  const el = ghost ? ghost.movers[0][0] : spaceView;
  const t = getComputedStyle(el).transform;
  x = t === 'none' ? 0 : new DOMMatrix(t).m41;
  anims.forEach(a => a.cancel());
  flight = null;
  if (id && ghost) { // the neighbour is now the space on show: its rows move over as they are
    const g = ghost;
    x += g.dir * pageW();
    if (Math.abs(x) < 0.6) x = 0;
    scrolled.set(shownId, lists.scrollTop);
    for (const k of Object.keys(g.html)) { $('#' + k, spaceView).replaceChildren(...$('#' + k, g.el).childNodes); lastHTML[k] = g.html[k]; }
    const sp = state.spaces.find(s => s.id === id);
    shownId = id;
    const top = $('#scroll', g.el).scrollTop;
    dropGhost();
    if (sp) { drawHeader(spaceView, sp); dress(spaceView, sp); }
    lists.scrollTop = top;
    if (bg.done) bg.done();
  } else if (Math.abs(x) < 0.6) { x = 0; dropGhost(); }
  place();
  if (pendingRender) render();
  return x;
}
function turnTo(id, dir, speed = 0) {
  const sp = state.spaces.find(s => s.id === id);
  makeGhost(sp, dir);
  place();
  if (bg.nextKey !== lookOf(sp) || !bg.next.classList.contains('fading')) blendBg(sp, 0);
  fly(-dir * pageW(), speed, id);
}

let sw = null; // two fingers are on the sidebar: { x, from, trail, near }
const canSwipe = () => state && shown() && !editing && !dragging && state.spaces.length > 1;
function letGo(t) {
  const { trail } = sw;
  sw = null;
  // Speed over the last moments; none if the fingers had stopped before they were lifted.
  const late = trail.filter(p => p.t > t - 0.06);
  const speed = late.reduce((n, p) => n + p.d, 0) / Math.max(0.016, late.length ? t - late[0].t : 1);
  const at = -x / pageW();
  const to = Math.max(-1, Math.min(1, Math.abs(speed) >= 5 ? (speed < 0 ? Math.floor(at) + 1 : Math.ceil(at) - 1) : Math.round(at)));
  if (reduceMotion()) { const g = ghost; x = 0; dropGhost(); place(); stopBg(); settleBg(); if (to && g) dispatch('switch-space', { id: g.id }); return; }
  if (to && ghost && ghost.dir === to) go(ghost.id, to, speed); else if (x) fly(0, Math.sign(speed) === -Math.sign(x) ? speed : 0, null); else dropGhost();
}
// The space changes here first and in the rest of Drift a moment later, when the movement has been
// handed over: opening the other space's page is the busiest moment there is.
let hoped = null; // where a swipe went that Drift hasn't confirmed yet
let turn = 0;
function go(id, dir, speed) {
  state.activeSpaceId = id;
  hoped = id;
  const mine = ++turn;
  turnTo(id, dir, speed);
  drawFrame(activeSpace());
  setTimeout(() => dispatch('switch-space', { id, turn: mine }), 34);
}
drift.onSwipe(({ phase, dx, t, dir }) => {
  if (!canSwipe()) return;
  if (phase === 'page') { // a mouse wheel turned sideways
    if (sw || flight) return;
    const next = state.spaces[state.spaces.findIndex(sp => sp.id === shownId) + dir];
    if (next) go(next.id, dir, 0);
    return;
  }
  if (phase === 'began') {
    land();
    if (flight) land(); // another space had been chosen meanwhile
    sw = { from: x, sum: 0, trail: [], near: 0 };
    if (x) follow(x);
    return;
  }
  if (!sw) return;
  if (phase !== 'moved') { letGo(phase === 'ended' ? t : t + 1); return; }
  sw.sum += dx * 0.5; // like Arc, the page moves half as far as macOS would scroll
  sw.trail.push({ t, d: dx * 0.5 });
  if (sw.trail.length > 24) sw.trail.shift();
  follow(sw.from + sw.sum);
  const near = Math.round(-x / pageW());
  if (near !== sw.near) { sw.near = near; drift.haptic(); }
});

// ------------------------------------------------------------------ drawing
const favoritesOf = (sp) => state.favorites.filter(f => f.type === 'tab' && profileOf(f) === profileOf(sp));
const favoritesHTML = (sp) => favoritesOf(sp).map((f) => {
  const act = sp.activeTabId === f.id || (sp.split && (sp.split.a === f.id || sp.split.b === f.id));
  return `<div class="fav-tile ${act ? 'active' : ''} ${state.loaded.includes(f.id) ? '' : 'unloaded'}" data-id="${f.id}" draggable="true" title="${esc(titleOf(f))}">${favIcon(f)}</div>`;
}).join('');
function drawHeader(el, sp) { // el: a page
  $('#btn-clear', el).style.display = sp.today.length ? '' : 'none';
  $('.space-icon', el).textContent = sp.icon;
  $('.space-name', el).textContent = sp.name;
  const p = $('.space-profile', el);
  p.textContent = profileOf(sp) === 'Default' ? '' : profileOf(sp);
  p.title = p.textContent ? `This space signs in with the separate “${p.textContent}” profile` : '';
}

function render() {
  if (!state) return;
  const sp = activeSpace();
  if (editing || dragging || sw) { pendingRender = true; return; }
  if (flight) {
    pendingRender = true;
    if (flight.id === sp.id || (!flight.id && shownId === sp.id)) { drawFrame(sp); return; }
    pendingRender = false;
    land(); // somewhere else was chosen meanwhile
  }
  pendingRender = false;
  drawFrame(sp);
  if (shownId && shownId !== sp.id && shown() && !reduceMotion() && !document.hidden) {
    const ids = state.spaces.map(s => s.id);
    turnTo(sp.id, ids.indexOf(sp.id) > ids.indexOf(shownId) ? 1 : -1);
    pendingRender = true;
    return;
  }
  const same = shownId === sp.id;
  if (!same) { if (shownId) scrolled.set(shownId, lists.scrollTop); shownId = sp.id; }
  dress(spaceView, sp);
  setBg(sp);
  drawHeader(spaceView, sp);
  setHTML($('#favorites'), favoritesHTML(sp));
  setHTML($('#pinned'), renderList(sp.pinned, 'pinned', sp), { animateNew: same });
  setHTML($('#today'), renderList(sp.today, 'today', sp), { animateNew: same });
  if (!same) lists.scrollTop = scrolled.get(sp.id) || 0;
}

// Everything around the page: buttons, address, the row of spaces.
let lookSent = '';
function drawFrame(sp) {
  const st = state.settings;
  const root = document.documentElement;
  root.classList.toggle('lowpower', !!state.lowPower);
  root.classList.toggle('fs', !!state.windowFullscreen);
  root.style.setProperty('--win-w', `${state.windowWidth || 1400}px`);
  dress(root, sp);
  const stays = st.sidebarVisible !== false;
  root.classList.toggle('stays', stays);
  $('#btn-sidebar').title = `${stays ? 'Let the sidebar float' : 'Keep the sidebar open'} (${MOD}S)`;
  const plain = plainLook(sp);
  if (JSON.stringify(plain) !== lookSent) { lookSent = JSON.stringify(plain); dispatch('look', plain); }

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

  // url bar + nav buttons
  const active = sp.activeTabId ? findItem(sp.activeTabId) : null;
  const lv = active ? state.live[active.id] || {} : {};
  const urlText = $('#url-text');
  urlText.textContent = active ? host(active.url) || active.url : 'Search or enter URL';
  urlText.classList.toggle('placeholder', !active);
  $('#url-lock').innerHTML = active && /^https:/.test(active.url) ? ICONS.lock : '';
  $('#urlbar').title = active ? active.url : '';
  $('#url-copy').classList.toggle('on', !!active);
  $('#btn-back').disabled = !lv.canGoBack;
  $('#btn-forward').disabled = !lv.canGoForward;
  $('#btn-reload').innerHTML = lv.loading ? ICONS.stop : ICONS.reload;
  $('#btn-reload').title = lv.loading ? 'Stop' : 'Reload';
}

// Updates carry only what changed; the rest is kept from before.
const known = new Map(); // space id -> space
drift.onState((m) => {
  if (m.icons) addIcons(m.icons);
  for (const [id, sp] of Object.entries(m.spaces || {})) known.set(id, sp);
  const rest = m.rest || {};
  if (!state && !m.rest) return;
  state = { ...state, ...rest };
  if ((state.turn || 0) >= turn) { turn = state.turn || 0; hoped = null; }
  if (hoped && state.order.includes(hoped)) state.activeSpaceId = hoped; // this was sent before the swipe was known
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
$('#btn-clear').onclick = () => dispatch('command', { id: 'clear-today' });
$('#btn-archive').onclick = () => dispatch('command', { id: 'show-archive' });
$('#btn-newspace').onclick = () => dispatch('new-space');
$('#btn-downloads').onclick = () => dispatch('command', { id: 'show-downloads' });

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

const scroll = pager; // favorites and tabs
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
  land();
  x = 0; dropGhost(); place();
  editing = true;
  dispatch('ui-editing', { on: true });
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
    dispatch('ui-editing', { on: false });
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
  const startX = e.screenX;
  const startW = document.documentElement.clientWidth;
  let w = startW;
  let frame = 0;
  const move = (ev) => {
    w = Math.max(200, Math.min(440, startW + ev.screenX - startX));
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; dispatch('sidebar-width', { width: w, live: true }); });
  };
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    cancelAnimationFrame(frame);
    dispatch('sidebar-width', { width: w });
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
});
