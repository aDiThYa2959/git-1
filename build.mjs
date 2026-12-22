// Puts Drift's logic and interface together into build/resources, ready to go into the app.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(root, 'build', 'resources');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const shim = (f) => path.join(root, 'shim', f);
const names = { electron: 'electron', fs: 'fs', path: 'path', crypto: 'crypto', os: 'os', url: 'url', net: 'net', child_process: 'child_process', 'node:sqlite': 'sqlite' };

await build({
  entryPoints: [shim('entry.js')], bundle: true, format: 'iife', platform: 'neutral', mainFields: ['module', 'main'], target: ['safari17'], charset: 'utf8',
  outfile: path.join(out, 'core.js'), legalComments: 'none', logLevel: 'warning', loader: { '.json': 'json' },
  define: { __dirname: 'globalThis.__driftInfo.resources' },
  plugins: [{ name: 'stand-ins', setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => {
      const name = a.path === 'buffer' || a.path === 'punycode' || a.path === 'util' || !names[a.path] ? null : names[a.path];
      return name ? { path: shim(name + '.js') } : undefined;
    });
  } }],
});

// The interface, unchanged but for one thing: WebKit doesn't know which areas drag the window, so
// each -webkit-app-region becomes a property that ui-bridge.js can read (and it wants its own prefix on
// user-select).
fs.mkdirSync(path.join(out, 'ui'));
for (const f of fs.readdirSync(path.join(root, 'src', 'ui'))) {
  let text = fs.readFileSync(path.join(root, 'src', 'ui', f), 'utf8');
  if (/\.(css|html)$/.test(f)) {
    text = text.replace(/-webkit-app-region:\s*(no-drag|drag)/g, '--app-region: $1');
    text = text.replace(/(-webkit-user-select:[^;}]*;\s*)?(?<!-)user-select:\s*(\w+)/g, '-webkit-user-select: $2; user-select: $2');
  }
  fs.writeFileSync(path.join(out, 'ui', f), text);
}
for (const f of ['page.js', 'ui-bridge.js', 'check.js']) fs.copyFileSync(path.join(root, 'src', f), path.join(out, f));
console.log('logic and interface built:', (fs.statSync(path.join(out, 'core.js')).size / 1024).toFixed(0) + ' KB');
