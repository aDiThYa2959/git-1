'use strict';
// Files. Reading and writing go to the Mac side as they are; nothing is cached.
const { call, start } = globalThis.__driftHost;
const enc = (o) => (typeof o === 'string' ? o : o && o.encoding);
const bytesOf = (d) => (typeof d === 'string' ? Buffer.from(d, 'utf8') : Buffer.isBuffer(d) ? d : Buffer.from(d.buffer || d, d.byteOffset || 0, d.byteLength));
const own = (b) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const fail = (e) => { const m = /^(E[A-Z]+)/.exec(e.message || ''); if (m) e.code = m[1]; return e; };
const run = (op, args) => { try { return call(op, args); } catch (e) { throw fail(e instanceof Error ? e : new Error(String(e))); } };
const stats = (s) => ({ ...s, isFile: () => s.kind === 'file', isDirectory: () => s.kind === 'dir', isSymbolicLink: () => s.kind === 'link', mtime: new Date(s.mtimeMs) });
const fs = {
  existsSync: (p) => !!call('fs.exists', { path: String(p) }),
  statSync: (p) => stats(run('fs.stat', { path: String(p) })),
  readFileSync(p, o) {
    if (/^utf-?8$/i.test(enc(o) || '')) return run('fs.readText', { path: String(p) });
    const b = Buffer.from(run('fs.read', { path: String(p) }));
    return enc(o) ? b.toString(enc(o)) : b;
  },
  writeFileSync(p, data, o) {
    if (typeof data === 'string') run('fs.writeText', { path: String(p), text: data, mode: (o && o.mode) || 0 });
    else run('fs.write', { path: String(p), bytes: own(bytesOf(data)), mode: (o && o.mode) || 0 });
  },
  readdirSync(p, o) {
    const all = run('fs.list', { path: String(p) });
    return o && o.withFileTypes ? all.map(stats) : all.map(x => x.name);
  },
  mkdirSync: (p) => { run('fs.mkdir', { path: String(p) }); },
  mkdtempSync: (prefix) => run('fs.mkdtemp', { prefix: String(prefix) }),
  renameSync: (from, to) => { run('fs.rename', { from: String(from), to: String(to) }); },
  copyFileSync: (from, to) => { run('fs.copy', { from: String(from), to: String(to) }); },
  cpSync: (from, to) => { run('fs.copy', { from: String(from), to: String(to), deep: true }); },
  unlinkSync: (p) => { run('fs.remove', { path: String(p) }); },
  rmSync(p, o) { try { run('fs.remove', { path: String(p), deep: !!(o && o.recursive) }); } catch (e) { if (!o || !o.force) throw e; } },
};
fs.promises = {
  readFile: async (p, o) => fs.readFileSync(p, o),
  writeFile: async (p, d, o) => fs.writeFileSync(p, d, o),
  // A whole folder, copied off the main thread (macOS shares the space until a file changes).
  cp: (from, to) => start('fs.copyLater', { from: String(from), to: String(to) }),
};
module.exports = fs;
