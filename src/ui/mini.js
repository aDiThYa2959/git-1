'use strict';
/* global drift, ICONS */
// The bar of a small window: back, the address, and "open in <space>".
const isMac = drift.platform === 'darwin';
document.documentElement.classList.toggle('mac', isMac);
const url = document.getElementById('url');
const keep = document.getElementById('keep');
const back = document.getElementById('back');
let current = '';
const short = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') || u; } catch { return u; } };
back.innerHTML = ICONS.back;
back.onclick = () => drift.mini({ op: 'back' });
keep.onclick = () => drift.mini({ op: 'keep' });
drift.onMini((s) => {
  current = s.url;
  document.title = s.title || 'Drift';
  document.documentElement.style.setProperty('--space', s.color);
  if (document.activeElement !== url) url.value = short(current);
  back.disabled = !s.back;
  keep.textContent = `Open in ${s.icon ? s.icon + ' ' : ''}${s.space}`;
  const k = document.createElement('kbd');
  k.textContent = isMac ? '⌘O' : 'Ctrl+O';
  keep.appendChild(k);
});
url.addEventListener('focus', () => { url.value = current; url.select(); });
url.addEventListener('blur', () => { url.value = short(current); });
url.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && url.value.trim()) { drift.mini({ op: 'go', text: url.value }); url.blur(); }
  if (e.key === 'Escape') url.blur();
});
drift.onMiniEdit(() => { url.focus(); url.select(); });
