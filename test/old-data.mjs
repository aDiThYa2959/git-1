// Made-up data of an earlier Drift and of Arc, in the exact formats those apps keep it on a Mac.
// usage: node old-data.mjs <Drift's folder> <Arc's folder> [a Local Storage folder to put in Arc]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
const [drift, arc, storage] = process.argv.slice(2);
const chromeTime = (ms) => (Math.round(ms) + 11644473600000) * 1000;
const lock = (password) => {
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  return (plain, host) => {
    const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const body = host ? Buffer.concat([crypto.createHash('sha256').update(host).digest(), Buffer.from(plain)]) : Buffer.from(plain);
    return Buffer.concat([Buffer.from('v10'), c.update(body), c.final()]);
  };
};
function cookies(file, enc, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE cookies(creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL, path TEXT NOT NULL,
    expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL, last_access_utc INTEGER NOT NULL, has_expires INTEGER NOT NULL, is_persistent INTEGER NOT NULL, priority INTEGER NOT NULL,
    samesite INTEGER NOT NULL, source_scheme INTEGER NOT NULL, source_port INTEGER NOT NULL, last_update_utc INTEGER NOT NULL)`);
  const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, '', ?, '/', ?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?)");
  for (const r of rows) { const at = chromeTime(Date.now() - r.age * 3600e3); ins.run(at, r.host, r.name, enc(r.value, r.host), chromeTime(Date.now() + 30 * 86400e3), r.secure ? 1 : 0, r.httpOnly ? 1 : 0, at, r.samesite ?? 1, r.secure ? 2 : 1, r.secure ? 443 : 8765, at); }
  db.close();
}
const old = lock('cloud-test'); const arcs = lock('arc-test');
cookies(path.join(drift, 'Partitions', 'drift', 'Cookies'), old, [
  { host: 'localhost', name: 'from_old', value: 'yes', age: 5 }, { host: 'localhost', name: 'both', value: 'newer-in-drift', age: 2 }, { host: 'localhost', name: 'secret', value: 'session', httpOnly: true, age: 3 },
]);
fs.writeFileSync(path.join(drift, 'passwords.bin'), old(JSON.stringify([{ id: '1', origin: 'http://localhost:8765', username: 'old-user', password: 'old-pass', created: 1, updated: 1 }])));
const p = path.join(arc, 'User Data', 'Default');
cookies(path.join(p, 'Cookies'), arcs, [
  { host: 'localhost', name: 'from_arc', value: 'yes', age: 30 }, { host: 'localhost', name: 'both', value: 'older-in-arc', age: 40 }, { host: '.example.com', name: 'pref', value: 'dark', secure: true, samesite: 0, age: 9 },
]);
cookies(path.join(arc, 'User Data', 'Work', 'Cookies'), arcs, [{ host: 'localhost', name: 'work_arc', value: 'yes', age: 30 }]);
const db = new DatabaseSync(path.join(p, 'Login Data'));
db.exec('CREATE TABLE logins (origin_url VARCHAR NOT NULL, username_value VARCHAR, password_value BLOB, signon_realm VARCHAR NOT NULL, blacklisted_by_user INTEGER NOT NULL)');
const li = db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, 0)');
li.run('http://localhost:8765/login', 'arc-user', arcs('arc-pass'), 'http://localhost:8765/');
li.run('https://example.org/login', 'me', arcs('pässword ✓'), 'https://example.org/');
db.close();
fs.writeFileSync(path.join(p, 'Preferences'), '{}'); fs.writeFileSync(path.join(arc, 'User Data', 'Work', 'Preferences'), '{}');
fs.writeFileSync(path.join(arc, 'StorableSidebar.json'), '{"sidebar":{"containers":[]}}');
if (storage && fs.existsSync(storage)) fs.cpSync(storage, path.join(p, 'Local Storage'), { recursive: true });
const st = JSON.parse(fs.readFileSync(path.join(drift, 'state.json'), 'utf8'));
delete st.movedIn;
fs.writeFileSync(path.join(drift, 'state.json'), JSON.stringify(st));
