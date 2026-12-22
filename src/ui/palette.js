'use strict';
/* global drift, ICONS */
// Command bar (⌘T / ⌘L) and find bar (⌘F).

const $ = (s) => document.querySelector(s);
const isMac = drift.platform === 'darwin';
const MOD = isMac ? '⌘' : 'Ctrl+';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const host = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url || ''; } };

const input = $('#input');
const resultsEl = $('#results');
const findInput = $('#findinput');

let opts = { mode: 'new' };
let results = [];
let sel = 0;
let seq = 0;
let suggestTimer = null;
let lastFind = '';

$('#glyph').innerHTML = ICONS.search;
$('#find-prev').innerHTML = ICONS.up;
$('#find-next').innerHTML = ICONS.down;
$('#find-close').innerHTML = ICONS.close;

const close = () => drift.dispatch({ type: 'palette-close' });

drift.onPaletteOpen((o) => {
  opts = o || { mode: 'new' };
  if (opts.mode === 'switcher') return openSwitcher();
  if (opts.mode === 'find') return openFind();
  if (opts.mode === 'auth') return openAuth();
  document.body.className = 'mode-palette';
  input.value = opts.text || '';
  input.placeholder = opts.mode === 'edit' ? 'Enter a URL or search' : `Search ${opts.engine || 'the web'} or type a URL`;
  $('#hint').textContent = opts.hint || '';
  $('#hint').classList.toggle('show', !!opts.hint);
  results = [];
  sel = 0;
  resultsEl.innerHTML = '';
  // re-trigger the pop animation
  const box = $('#box');
  box.style.animation = 'none';
  void box.offsetWidth;
  box.style.animation = '';
  input.focus();
  // "passwords: " style prefixes: keep them and put the cursor after; otherwise select all.
  if (/:\s*$/.test(input.value)) input.setSelectionRange(input.value.length, input.value.length);
  else input.select();
  update();
});

async function update() {
  const text = input.value;
  const my = ++seq;
  const res = await drift.query(text);
  if (my !== seq) return;
  results = res;
  sel = 0;
  render();
  clearTimeout(suggestTimer);
  if (text.trim()) {
    suggestTimer = setTimeout(async () => {
      const sugg = await drift.suggest(text);
      if (my !== seq || !sugg.length) return;
      const at = results.findIndex(r => r.kind === 'search') + 1;
      if (at <= 0) return;
      const extra = sugg.filter(s => !results.some(r => r.kind === 'search' && r.text === s))
        .map(s => ({ kind: 'search', text: s, title: s, suggestion: true }));
      const keepSel = results[sel];
      results.splice(at, 0, ...extra);
      sel = Math.max(0, results.indexOf(keepSel));
      render();
    }, 110);
  }
}

function icon(r) {
  if ((r.kind === 'tab' || r.kind === 'archived') && r.favicon && /^(https?:|data:)/.test(r.favicon)) {
    return `<img src="${esc(r.favicon)}" data-kind="${r.kind}">`;
  }
  return {
    tab: ICONS.tab, history: ICONS.globe, url: ICONS.globe, search: ICONS.search,
    command: ICONS.command, archived: ICONS.archive, password: ICONS.lock, 'password-delete': ICONS.lock, 'passkey-delete': ICONS.lock, download: ICONS.download,
  }[r.kind] || ICONS.globe;
}

function render() {
  resultsEl.innerHTML = results.map((r, i) => {
    let sub = '';
    let right = '';
    switch (r.kind) {
      case 'tab': sub = host(r.url); right = '<span class="badge">Switch to Tab</span>'; break;
      case 'history': sub = r.url.replace(/^https?:\/\/(www\.)?/, ''); break;
      case 'url': sub = ''; right = '<span class="badge">Open</span>'; break;
      case 'search': sub = r.suggestion ? '' : `— Search ${esc(opts.engine || '')}`; break;
      case 'archived': sub = host(r.url); right = '<span class="badge">Archived</span>'; break;
      case 'password': sub = r.url; right = '<span class="badge">Copy Password</span>'; break;
      case 'passkey-delete':
      case 'password-delete': sub = r.url; right = '<span class="badge">Delete</span>'; break;
      case 'download': sub = r.url; right = `<span class="badge">${r.state === 'completed' ? 'Show in Finder' : r.state === 'progressing' ? 'Downloading' : 'Retry'}</span>`; break;
      case 'command':
        sub = r.hint ? '' : '';
        right = r.key ? `<span class="k"><kbd>${esc(MOD + r.key)}</kbd></span>` : (r.hint ? `<span class="badge">${esc(r.hint)}</span>` : '');
        break;
      default: break;
    }
    const subHTML = r.kind === 'search' ? `<span class="s">${sub}</span>` : `<span class="s">${esc(sub)}</span>`;
    return `<div class="res ${i === sel ? 'sel' : ''}" data-i="${i}">
      <span class="ic">${icon(r)}</span>
      <span class="main"><span class="t">${esc(r.title)}</span>${subHTML}</span>${right}
    </div>`;
  }).join('');
  resultsEl.querySelectorAll('img').forEach(img => {
    img.onerror = () => { img.outerHTML = img.dataset.kind === 'archived' ? ICONS.archive : ICONS.tab; };
  });
  const s = resultsEl.querySelector('.res.sel');
  if (s) s.scrollIntoView({ block: 'nearest' });
}

function submit(r) {
  if (!r) {
    const text = input.value.trim();
    if (!text) return close();
    r = { kind: 'search', text, title: text };
  }
  drift.dispatch({ type: 'palette-submit', result: r, mode: opts.mode });
}

input.addEventListener('input', update);
input.addEventListener('keydown', (e) => {
  const down = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n');
  const up = e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p');
  if (down || up) {
    e.preventDefault();
    if (!results.length) return;
    sel = (sel + (down ? 1 : -1) + results.length) % results.length;
    render();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    submit(results[sel]);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    close();
  } else if (e.key === 'Tab' && results[sel] && (results[sel].kind === 'search' || results[sel].kind === 'history')) {
    e.preventDefault();
    input.value = results[sel].kind === 'search' ? results[sel].text : results[sel].url;
    update();
  }
});

resultsEl.addEventListener('mousemove', (e) => {
  const row = e.target.closest('.res');
  if (!row) return;
  const i = Number(row.dataset.i);
  if (i !== sel) { sel = i; render(); }
});
resultsEl.addEventListener('mousedown', (e) => {
  const row = e.target.closest('.res');
  if (row) { e.preventDefault(); submit(results[Number(row.dataset.i)]); }
});
$('#backdrop').addEventListener('mousedown', close);

drift.onPaletteClose(() => { document.body.classList.add('closing'); clearTimeout(suggestTimer); seq++; });

// ------------------------------------------------------------------ recent tabs (⌃Tab)
const switcherEl = $('#switcher');
function markSwitcher(i) { [...switcherEl.children].forEach((c, k) => c.classList.toggle('sel', k === i)); }
function openSwitcher() {
  document.body.className = 'mode-switcher';
  switcherEl.innerHTML = opts.items.map(t => `<div class="sw" data-id="${esc(t.id)}">
    <span class="ic">${t.favicon && /^(https?:|data:)/.test(t.favicon) ? `<img src="${esc(t.favicon)}">` : ICONS.globe}</span>
    <span class="t">${esc(t.title)}</span></div>`).join('');
  switcherEl.querySelectorAll('img').forEach(img => { img.onerror = () => { img.outerHTML = ICONS.globe; }; });
  markSwitcher(opts.i);
}
drift.onSwitcherMove(markSwitcher);
switcherEl.addEventListener('mousedown', (e) => {
  const c = e.target.closest('.sw');
  if (c) drift.dispatch({ type: 'switcher-pick', id: c.dataset.id });
});

// ------------------------------------------------------------------ find bar
function openFind() {
  document.body.className = 'mode-find';
  findInput.value = lastFind;
  $('#count').textContent = '';
  findInput.focus();
  findInput.select();
  if (lastFind) drift.dispatch({ type: 'find', text: lastFind, forward: true, next: false });
}
findInput.addEventListener('input', () => {
  lastFind = findInput.value;
  if (!lastFind) $('#count').textContent = '';
  drift.dispatch({ type: 'find', text: lastFind, forward: true, next: false });
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); drift.dispatch({ type: 'find', text: findInput.value, forward: !e.shiftKey, next: true }); }
  if (e.key === 'Escape') { e.preventDefault(); close(); }
});
$('#find-next').onclick = () => drift.dispatch({ type: 'find', text: findInput.value, forward: true, next: true });
$('#find-prev').onclick = () => drift.dispatch({ type: 'find', text: findInput.value, forward: false, next: true });
$('#find-close').onclick = close;
drift.onFindResult((r) => {
  if (!r || !findInput.value) return;
  $('#count').textContent = r.matches ? `${r.activeMatchOrdinal}/${r.matches}` : '0/0';
});

// ------------------------------------------------------------------ sign-in box
const authUser = $('#auth-user');
const authPass = $('#auth-pass');
function openAuth() {
  document.body.className = 'mode-auth';
  $('#auth-title').textContent = opts.isProxy ? 'Proxy sign-in' : `Sign in to ${opts.host}`;
  $('#auth-sub').textContent = opts.realm ? `The site says: “${opts.realm}”` : 'This site needs a username and password.';
  authUser.value = opts.username || '';
  authPass.value = opts.password || '';
  (authUser.value ? authPass : authUser).focus();
}
$('#authbox').addEventListener('submit', (e) => {
  e.preventDefault();
  drift.dispatch({ type: 'auth-submit', id: opts.authId, username: authUser.value, password: authPass.value });
});
$('#auth-cancel').onclick = close;
$('#authbox').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
