// The quick way of reading addresses (shim/fast-url.js) must agree with the real thing on everything.
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { URL: Quick } = require(path.join(import.meta.dirname, '..', 'shim', 'fast-url.js'));
const parts = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'username', 'password'];
const pick = (l) => l[Math.floor(Math.random() * l.length)];
const schemes = ['http://', 'https://', 'HTTPS://', 'ftp://', 'data:', 'about:', 'https:', '//', ''];
const hosts = ['example.com', 'www.a-b.co.in', 'localhost', '127.0.0.1', '1.2.3', 'a.0x7f', 'a.b.5', 'xn--bcher-kva.example', 'bücher.example', 'Ex.COM', 'a_b.com', 'a..b', 'example.com.', '[::1]', 'user:pw@site.org', 'x', '-a-.com', 'a%41.com'];
const ports = ['', '', '', ':80', ':443', ':8080', ':0', ':070', ':65536', ':99999', ':'];
const paths = ['', '/', '/a/b', '/a/../b', '/./x', '/%2E%2e/y', '/a b', '/a"b', '/é', '/%zz', '/a|b', '/a{b}', '/a\\b', "/it's", '/a//b', '/.well-known/x', '/a.b/c..d/', '/[x]', '/a`b'];
const queries = ['', '', '?', '?q=1&b=two', "?a='x'", '?a={b}', '?a b', '?é', '?a#', '?a=<b>', '?u=https://x.y/z?k=v', '?a|b^c', '?a=%20'];
// ("^" isn't in the lists: Node still reads it by an older edition of the standard)
const hashes = ['', '', '#', '#top', '#a b', '#é', '#`x`', '#/route?x=1', "#'a'", '#{x}'];
let n = 0, quick = 0, bad = 0;
for (let i = 0; i < 60000; i++) {
  const text = pick(schemes) + pick(hosts) + pick(ports) + pick(paths) + pick(queries) + pick(hashes);
  const base = Math.random() < 0.15 ? 'https://base.example/dir/page?x#y' : undefined;
  let a = null, b = null;
  try { a = new URL(text, base); } catch { /* not an address */ }
  try { b = new Quick(text, base); } catch { /* same */ }
  n++;
  const same = !a === !b && (!a || (parts.every(k => a[k] === b[k]) && String(a) === String(b) && JSON.stringify(a) === JSON.stringify(b) && a.searchParams.toString() === b.searchParams.toString() && a.href === b.href));
  if (!same && bad++ < 12) console.log('  ✗', JSON.stringify(text), base || '', a && a.href, b && b.href);
}
const u = new Quick('https://a.example/x?y=1'); u.searchParams.set('y', '2'); u.hash = 'z';
if (u.href !== 'https://a.example/x?y=2#z') { bad++; console.log('  ✗ changing one', u.href); }
const t = performance.now(); for (let i = 0; i < 20000; i++) quick += new Quick(`https://site${i}.example.com/a/${i}?q=${i}`).hostname.length;
console.log(`${bad ? '✗' : '✓'} ${n} addresses read the same as the real thing${bad ? ` except ${bad}` : ''} (${((performance.now() - t) / 20).toFixed(1)} µs each)`);
process.exit(bad ? 1 : 0);
