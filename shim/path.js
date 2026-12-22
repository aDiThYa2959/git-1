'use strict';
const normal = (p) => {
  const abs = p.startsWith('/');
  const out = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!abs) out.push('..'); } else out.push(s);
  }
  return (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
};
const join = (...a) => normal(a.filter(Boolean).join('/') || '.');
const resolve = (...a) => { let p = ''; for (const s of a.reverse()) { p = p ? `${s}/${p}` : s; if (s.startsWith('/')) break; } return normal(p.startsWith('/') ? p : '/' + p); };
const basename = (p, ext) => { let b = String(p).replace(/\/+$/, '').split('/').pop() || ''; if (ext && b !== ext && b.endsWith(ext)) b = b.slice(0, -ext.length); return b; };
const dirname = (p) => { const s = String(p).replace(/\/+$/, ''); const i = s.lastIndexOf('/'); return i < 0 ? '.' : i === 0 ? '/' : s.slice(0, i); };
const extname = (p) => { const b = basename(p); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i) : ''; };
const path = { join, resolve, basename, dirname, extname, normalize: normal, isAbsolute: (p) => String(p).startsWith('/'), sep: '/', delimiter: ':' };
path.posix = path;
module.exports = path;
