'use strict';
// The small Node modules: os, url, net, child_process, node:sqlite.
const { call, start } = globalThis.__driftHost;
const info = globalThis.__driftInfo;

exports.os = { homedir: () => info.home, tmpdir: () => info.temp, platform: () => 'darwin', release: () => info.macos, hostname: () => 'mac' };

exports.url = {
  URL, URLSearchParams,
  pathToFileURL: (p) => new URL('file://' + String(p).split('/').map(encodeURIComponent).join('/')),
  fileURLToPath: (u) => decodeURIComponent(new URL(u).pathname),
  domainToASCII: (d) => { try { return new URL('https://' + d).hostname; } catch { return ''; } },
};

const v4 = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every(n => Number(n) < 256 && String(Number(n)) === n);
const v6 = (s) => /^[0-9a-f:.]+$/i.test(s) && s.includes(':') && (() => { try { return new URL(`http://[${s}]/`).hostname.length > 0; } catch { return false; } })();
exports.net = { isIPv4: (s) => v4(String(s)), isIPv6: (s) => v6(String(s)), isIP: (s) => (v4(String(s)) ? 4 : v6(String(s)) ? 6 : 0) };

exports.childProcess = {
  execFile(file, args, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    start('proc.run', { file, args: (args || []).map(String), timeout: (opts && opts.timeout) || 0, input: (opts && opts.input) || '' }).then((r) => {
      const err = r.code === 0 ? null : Object.assign(new Error(`${file} ended with ${r.code}: ${r.err.slice(0, 300)}`), { code: r.code });
      if (cb) cb(err, r.out, r.err);
    }, (e) => { if (cb) cb(e, '', ''); });
  },
};

// Read-only questions to copies of Arc's and Drift's databases.
class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.big = false; }
  setReadBigInts(v) { this.big = !!v; }
  all(...params) {
    const { names, rows } = call('sql.all', { db: this.db, sql: this.sql, params: params.map(p => (typeof p === 'bigint' ? { big: String(p) } : p)) });
    return rows.map((r) => {
      const o = {};
      r.forEach((v, i) => {
        if (v && typeof v === 'object' && v.big !== undefined) v = this.big ? BigInt(v.big) : Number(v.big);
        else if (v instanceof ArrayBuffer) v = new Uint8Array(v);
        o[names[i]] = v;
      });
      return o;
    });
  }
  get(...params) { return this.all(...params)[0]; }
}
exports.sqlite = {
  DatabaseSync: class DatabaseSync {
    constructor(path) { this.id = call('sql.open', { path }); }
    prepare(sql) { return new Statement(this.id, sql); }
    close() { call('sql.close', { db: this.id }); }
  },
};
