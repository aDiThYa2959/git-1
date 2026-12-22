// The interface's line to Drift's logic: window.drift in ui.js, palette.js and the others.
// Added to Drift's own pages only, before they load (see DriftUI in native/window.mm).
(() => {
  'use strict';
  const line = window.webkit.messageHandlers.drift;
  const send = (channel, payload) => { line.postMessage({ channel, payload: payload === undefined ? null : payload }).catch(() => {}); };
  const ask = (channel, payload) => line.postMessage({ channel, payload: payload === undefined ? null : payload, ask: true });
  const heard = new Map();
  const on = (channel) => (fn) => {
    if (!heard.has(channel)) heard.set(channel, new Set());
    heard.get(channel).add(fn);
    return () => heard.get(channel).delete(fn);
  };
  Object.defineProperty(window, '__drift', { value: (channel, payload) => { for (const fn of heard.get(channel) || []) fn(payload); } });
  window.drift = Object.freeze({
    platform: 'darwin',
    dispatch: (action) => send('action', action),
    reportLayout: (panes) => send('layout', panes),
    contextMenu: (payload) => send('context-menu', payload),
    query: (text) => ask('palette:query', text),
    suggest: (text) => ask('palette:suggest', text),
    cursorInSidebar: (width) => ask('cursor-in-sidebar', width),
    preview: (op) => send('preview', op),
    mini: (action) => send('mini', action),
    onPaletteClose: on('palette:close'), onSwitcherMove: on('switcher:move'), onPreviewClose: on('preview:close'),
    onMini: on('mini:state'), onMiniEdit: on('mini:edit'), onState: on('state'), onToast: on('toast'), onEdge: on('edge'), onEdit: on('edit'),
    onPaletteOpen: on('palette:open'), onFindResult: on('find:result'), onSwipe: on('swipe'),
  });
  if (/\/error\.html$/.test(location.pathname)) {
    window.driftErrorPage = Object.freeze({
      proceed: () => send('drift-err:proceed'), openElsewhere: (id) => send('drift-err:open-elsewhere', String(id)), adblockOff: () => send('drift-err:adblock-off'),
    });
  }

  // Dragging the window by its empty areas (`--app-region: drag` in the styles), and the
  // double-click that zooms it.
  const draggable = (e) => e.button === 0 && e.target instanceof Element && getComputedStyle(e.target).getPropertyValue('--app-region').trim() === 'drag' && !e.target.closest('input, textarea, button, a, [draggable=true], [data-id], [data-space], [contenteditable]');
  document.addEventListener('mousedown', (e) => { if (e.detail === 1 && draggable(e)) send('window-drag'); });
  document.addEventListener('dblclick', (e) => { if (draggable(e)) send('window-zoom'); });
})();
