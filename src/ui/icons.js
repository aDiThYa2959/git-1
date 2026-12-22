'use strict';
// Small stroke icons used by the sidebar and command bar.
(function () {
  const svg = (d, extra = '') =>
    `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
  window.ICONS = {
    sidebar: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>'),
    back: svg('<path d="M15 18l-6-6 6-6"/>'),
    forward: svg('<path d="M9 18l6-6-6-6"/>'),
    reload: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/>'),
    stop: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
    close: svg('<path d="M7 7l10 10M17 7L7 17"/>', 'width="12" height="12"'),
    minus: svg('<path d="M6 12h12"/>', 'width="12" height="12"'),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    archive: svg('<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9"/><path d="M10 13h4"/>'),
    folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
    folderOpen: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v1"/><path d="M3 9v8a2 2 0 0 0 2 2h12.5a2 2 0 0 0 1.9-1.4L21.5 12a1.5 1.5 0 0 0-1.4-2H7.2a2 2 0 0 0-1.9 1.4L3 17"/>'),
    chevron: svg('<path d="M9 6l6 6-6 6"/>', 'width="12" height="12"'),
    search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>'),
    globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z"/>'),
    clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    tab: svg('<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 9h18"/>'),
    command: svg('<path d="M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z"/>'),
    lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', 'width="12" height="12"'),
    speaker: svg('<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/>', 'width="13" height="13"'),
    muted: svg('<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 9l5 6M22 9l-5 6"/>', 'width="13" height="13"'),
    split: svg('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 4v16"/>'),
    up: svg('<path d="M6 15l6-6 6 6"/>', 'width="14" height="14"'),
    down: svg('<path d="M6 9l6 6 6-6"/>', 'width="14" height="14"'),
    link: svg('<path d="M10 14a4 4 0 0 0 6 .4l3-3a4 4 0 0 0-5.700-5.700l-1.300 1.300"/><path d="M14 10a4 4 0 0 0-6-.4l-3 3a4 4 0 0 0 5.700 5.700l1.300-1.300"/>', 'width="14" height="14"'),
    play: svg('<path d="M8 5.500v13l10.500-6.500z" fill="currentColor"/>', 'width="14" height="14"'),
    pause: svg('<path d="M8.500 6v12M15.500 6v12" stroke-width="3"/>', 'width="14" height="14"'),
    float: svg('<rect x="3" y="5" width="18" height="14" rx="3"/><rect x="12" y="11" width="6" height="5" rx="1" fill="currentColor"/>', 'width="15" height="15"'),
    expand: svg('<path d="M14 5h5v5M10 19H5v-5M19 5l-6 6M5 19l6-6"/>'),
    reset: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>', 'width="14" height="14"'),
    download: svg('<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>'),
  };
})();
