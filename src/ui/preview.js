'use strict';
/* global drift, ICONS */
// The dimmed surround and buttons of a link preview; the page itself is a separate view on top.
const icon = { close: ICONS.stop, keep: ICONS.expand, split: ICONS.split };
document.querySelectorAll('button').forEach((b) => {
  b.innerHTML = icon[b.dataset.op];
  b.onclick = () => drift.preview(b.dataset.op);
});
document.getElementById('dim').onmousedown = () => drift.preview('close');
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') drift.preview('close'); });
drift.onPreviewClose(() => document.body.classList.add('closing'));
