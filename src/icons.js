'use strict';
// Site icons. Each one is fetched once, made small, and kept on this Mac (see Store.icons), so
// the sidebar shows every site's own icon straight away without going online for it again.
// Icons only ever come from the site itself: no icon service is told which sites you use.
const { net, nativeImage } = require('electron');
const { getDomain } = require('tldts');

const SIZE = 64; // sharp at the size of a favorite on a Retina screen
const MAX_RAW = 32 * 1024;

const dataUrl = (type, buf) => `data:${type};base64,${buf.toString('base64')}`;

function sniff(b) {
  if (!b || b.length < 8) return '';
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.readUInt32LE(0) === 0x00010000 && b.readUInt16LE(4) > 0) return 'image/x-icon';
  const head = b.toString('utf8', 0, 2048).replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('<') && /<svg[\s>]/i.test(head) && !/<html[\s>]/i.test(head) ? 'image/svg+xml' : '';
}

// An .ico file holds the same picture in several sizes. Keeps the one that suits the sidebar.
function fromIco(b) {
  const all = [];
  for (let i = 0, n = Math.min(b.readUInt16LE(4), 64); i < n && 6 + (i + 1) * 16 <= b.length; i++) {
    const at = 6 + i * 16;
    const e = { at, w: b[at] || 256, bits: b.readUInt16LE(at + 6), len: b.readUInt32LE(at + 8), from: b.readUInt32LE(at + 12) };
    if (e.len > 0 && e.from + e.len <= b.length) all.push(e);
  }
  const rank = (e) => (e.w >= 32 ? e.w : 1000 - e.w);
  const e = all.sort((x, y) => rank(x) - rank(y) || y.bits - x.bits)[0];
  if (!e) return '';
  const body = b.subarray(e.from, e.from + e.len);
  if (sniff(body) === 'image/png') return toIcon(body);
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  b.copy(head, 6, e.at, e.at + 12);
  head.writeUInt32LE(22, 18);
  return e.len <= 80 * 1024 ? dataUrl('image/x-icon', Buffer.concat([head, body])) : '';
}

// Any icon file → a small data: URL, or '' if it isn't a picture we can use.
function toIcon(buf) {
  const type = sniff(buf);
  if (!type) return '';
  try {
    if (type === 'image/x-icon') return fromIco(buf);
    if (type === 'image/png' || type === 'image/jpeg') {
      const img = nativeImage.createFromBuffer(buf);
      const { width, height } = img.getSize();
      if (width < 8 || height < 8) return ''; // blank or tracking pixel
      if (Math.max(width, height) <= SIZE && buf.length <= MAX_RAW) return dataUrl(type, buf);
      const k = Math.min(1, SIZE / Math.max(width, height));
      return dataUrl('image/png', img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'best' }).toPNG());
    }
  } catch { return ''; }
  return buf.length <= MAX_RAW ? dataUrl(type, buf) : '';
}

const bare = (h) => String(h || '').replace(/^www\./, '');
const hostOf = (u) => { try { return bare(new URL(u).hostname); } catch { return ''; } };

// Reads at most `max` bytes. `stay`: give up if it redirects to another site. `until`: stop
// reading as soon as this has arrived.
function get(url, { session, accept, max, stay, until, cookies = false, timeout = 10000 }) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let req;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
      try { req.abort(); } catch { /* already finished */ }
    };
    try {
      req = net.request({ url, session, redirect: 'manual', credentials: cookies ? 'include' : 'omit', useSessionCookies: cookies });
    } catch { resolve(null); return; }
    timer = setTimeout(() => finish(null), timeout);
    let at = url;
    let hops = 0;
    req.setHeader('Accept', accept);
    req.on('redirect', (_status, _method, to) => {
      if (++hops > 6 || !/^https?:/i.test(to) || (stay && hostOf(to) !== hostOf(url))) { finish(null); return; }
      at = to;
      req.followRedirect();
    });
    req.on('response', (res) => {
      if (res.statusCode !== 200) { finish(null); return; }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        if (done) return;
        chunks.push(c);
        size += c.length;
        if (until && until.test(c.toString('latin1'))) finish({ url: at, body: Buffer.concat(chunks) });
        else if (size > max) finish(until ? { url: at, body: Buffer.concat(chunks) } : null);
      });
      res.on('end', () => finish({ url: at, body: Buffer.concat(chunks) }));
      res.on('error', () => finish(null));
      res.on('aborted', () => finish(null));
    });
    req.on('error', () => finish(null));
    req.on('abort', () => finish(null));
    req.end();
  });
}

const unescape = (s) => s.replace(/&(amp|#38|#x26);/gi, '&').replace(/&(quot|#34);/gi, '"').trim();
// The icons a page names in its <head>, best first.
function iconLinks(html, base) {
  const attr = (tag, name) => {
    const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? unescape(m[1] ?? m[2] ?? m[3] ?? '') : '';
  };
  const text = html.replace(/<!--[\s\S]*?-->/g, '');
  const own = /<base\s[^>]*>/i.exec(text);
  try { if (own) base = new URL(attr(own[0], 'href'), base).href; } catch { /* keep the page's */ }
  const out = [];
  for (const [tag] of text.matchAll(/<link\s[^>]*>/gi)) {
    const rel = attr(tag, 'rel').toLowerCase().split(/\s+/);
    const touch = rel.some(r => r.startsWith('apple-touch-icon'));
    if (!touch && !rel.includes('icon')) continue;
    let href = '';
    try { href = new URL(attr(tag, 'href'), base).href; } catch { continue; }
    if (!/^(https?|data):/i.test(href) || !attr(tag, 'href')) continue;
    const size = Math.max(0, ...[...attr(tag, 'sizes').matchAll(/(\d+)x\d+/gi)].map(m => Number(m[1])));
    const svg = /svg/i.test(attr(tag, 'type')) || /\.svg(\?|$)/i.test(href) || /any/i.test(attr(tag, 'sizes'));
    let rank = size >= 32 && size <= 192 ? Math.abs(size - SIZE) / 1000 : svg ? 1 : !size ? 2 : size > 192 ? 3 : 5;
    if (touch) rank = 4;
    if (/dark/i.test(attr(tag, 'media'))) rank += 10; // meant for dark toolbars
    out.push({ href, rank });
  }
  return [...new Set(out.sort((a, b) => a.rank - b.rank).map(x => x.href))];
}

// One icon file by its address.
async function fetchIcon(url, { session, cookies = false }) {
  const inline = /^data:[^,]*?(;base64)?,(.*)$/is.exec(url);
  if (inline) {
    try { return toIcon(inline[1] ? Buffer.from(inline[2], 'base64') : Buffer.from(decodeURIComponent(inline[2]))); } catch { return ''; }
  }
  const r = await get(url, { session, cookies, accept: 'image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5', max: 1024 * 1024 });
  return r ? toIcon(r.body) : '';
}

// The icon of a site that isn't open: what its home page names, then /favicon.ico, then the
// same for the main domain (options.example.com → example.com). Sent without cookies, so no
// site sees this as you visiting, and only the home page is asked for, never a tab's address.
async function siteIcon(pageUrl, { session }) {
  const u = new URL(pageUrl);
  const main = getDomain(u.hostname, { allowPrivateDomains: true });
  const homes = [u.origin];
  if (main && main !== bare(u.hostname)) homes.push(`https://${main}`, `https://www.${main}`);
  for (const home of homes) {
    const page = await get(home + '/', { session, stay: true, accept: 'text/html,application/xhtml+xml', max: 400 * 1024, until: /<\/head|<body/i });
    if (page) {
      for (const href of iconLinks(page.body.toString('utf8'), page.url).slice(0, 3)) {
        const icon = await fetchIcon(href, { session });
        if (icon) return icon;
      }
    }
    const icon = await fetchIcon(home + '/favicon.ico', { session });
    if (icon) return icon;
  }
  return '';
}

module.exports = { toIcon, sniff, iconLinks, fetchIcon, siteIcon, hostOf };
