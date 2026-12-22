'use strict';
// Helpers that make more of the web work in Drift.

const net = require('net');
const fs = require('fs');
const { execFile } = require('child_process');

// Hosts on your own machine or network (routers, NAS boxes, dev servers). Only these may be
// opened despite an untrusted security certificate; public sites never can.
function isPrivateHost(host) {
  if (!host) return false;
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || !h.includes('.') && !h.includes(':')) return true;
  if (/\.(local|lan|home|internal|intranet|test|localhost|home\.arpa)$/.test(h)) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return false;
}

// Show a native menu at the pointer and resolve with the chosen value (null if dismissed).
function pickFromMenu(Menu, win, title, options) {
  return new Promise((resolve) => {
    let chosen = null;
    const tpl = [{ label: title, enabled: false }, { type: 'separator' }];
    if (!options.length) tpl.push({ label: 'Nothing found', enabled: false });
    for (const o of options) tpl.push({ label: o.label, click: () => { chosen = o.value; } });
    tpl.push({ type: 'separator' }, { label: 'Cancel' });
    // Item clicks are delivered after the menu closes, so resolve on the next tick.
    Menu.buildFromTemplate(tpl).popup({ window: win, callback: () => setTimeout(() => resolve(chosen), 30) });
  });
}

const OTHER_BROWSERS = [
  { id: 'safari', name: 'Safari', app: 'Safari', path: '/Applications/Safari.app' },
  { id: 'chrome', name: 'Google Chrome', app: 'Google Chrome', path: '/Applications/Google Chrome.app' },
  { id: 'firefox', name: 'Firefox', app: 'Firefox', path: '/Applications/Firefox.app' },
];
const installedBrowsers = () => (process.platform === 'darwin' ? OTHER_BROWSERS.filter(b => fs.existsSync(b.path) || b.id === 'safari') : []);

function openInBrowser(browserId, url) {
  return new Promise((resolve) => {
    const b = OTHER_BROWSERS.find(x => x.id === browserId);
    if (!b || process.platform !== 'darwin' || !/^https?:\/\//i.test(url)) return resolve(false);
    execFile('/usr/bin/open', ['-a', b.app, url], (err) => resolve(!err));
  });
}

// Google's "This browser or app may not be secure" page. Returns the page you were on your way
// to, as { to } ('' if it doesn't say), or null for any other address.
function googleRefused(url) {
  try {
    const u = new URL(url);
    if (u.hostname !== 'accounts.google.com' || !/\/signin\/rejected(\/|$)/.test(u.pathname)) return null;
    const to = new URL(u.searchParams.get('continue') || 'about:blank');
    return to.protocol === 'https:' && to.hostname !== 'accounts.google.com' ? { to: to.href } : { to: '' };
  } catch { return null; }
}

// Services whose films and series are copy-protected. On a Mac they send their best picture only to
// Apple's web engine, so Drift opens them in it (native/stream.mm).
const VIDEO_SERVICES = ['netflix.com', 'primevideo.com', 'hotstar.com', 'jiohotstar.com', 'disneyplus.com', 'sonyliv.com',
  'zee5.com', 'tv.apple.com', 'hbomax.com', 'max.com', 'hulu.com', 'hulu.jp', 'peacocktv.com', 'paramountplus.com', 'crunchyroll.com', 'mubi.com',
  'canalplus.com', 'osnplus.com', 'unext.jp', 'spotify.com', 'music.apple.com', 'anghami.com'];
function isVideoService(url) {
  try {
    const u = new URL(url);
    if (/^music\.amazon\.[a-z.]+$/.test(u.hostname) || /(^|\.)audible\.[a-z.]+$/.test(u.hostname)) return u.protocol === 'https:';
    if (/(^|\.)amazon\.[a-z.]+$/.test(u.hostname)) return /^\/(gp\/video|video)\//i.test(u.pathname + '/');
    return u.protocol === 'https:' && VIDEO_SERVICES.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch { return false; }
}

module.exports = { isPrivateHost, pickFromMenu, installedBrowsers, openInBrowser, googleRefused, OTHER_BROWSERS, isVideoService, VIDEO_SERVICES };
