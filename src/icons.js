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

// A site's home page, as far as the end of its <head>. Nothing if it leads to another site.
async function getPage(url) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 10000);
  try {
    let at = url;
    for (let hops = 0; hops < 6; hops++) {
      const r = await net.fetch(at, { headers: { Accept: 'text/html,application/xhtml+xml' }, redirect: 'manual', max: 400 * 1024, until: '</head>', signal: stop.signal });
      if (r.status < 300 || r.status >= 400) return r.status === 200 ? { url: at, body: r.bytes } : null;
      at = new URL(r.headers.get('location') || '', at).href;
      if (!/^https?:/i.test(at) || hostOf(at) !== hostOf(url)) return null;
    }
  } catch { /* no answer */ } finally { clearTimeout(timer); }
  return null;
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

// One icon file by its address. The engine gets it, without cookies.
async function fetchIcon(url, { session }) {
  const inline = /^data:[^,]*?(;base64)?,(.*)$/is.exec(url);
  if (inline) {
    try { return toIcon(inline[1] ? Buffer.from(inline[2], 'base64') : Buffer.from(decodeURIComponent(inline[2]))); } catch { return ''; }
  }
  const body = await session.fetchIcon(url, 1024 * 1024).catch(() => null);
  return body ? toIcon(body) : '';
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
    const page = await getPage(home + '/');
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
