'use strict';
// Drift's password vault. The whole list is encrypted with Electron's safeStorage, whose key
// lives in the macOS keychain, and written to passwords.bin.
//
// Safety rules:
//   • If the vault can't be decrypted (e.g. macOS denied keychain access after a rebuild),
//     it is marked locked and is NEVER written to until it unlocks, so nothing is lost.
//   • Before each write the previous file is kept as passwords.bin.bak.
//   • Logins are matched by exact origin first, then by registrable domain using the Public
//     Suffix List (including private suffixes like github.io), so alice.github.io and
//     bob.github.io never share logins.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeStorage } = require('electron');
const { getDomain } = require('tldts');

function hostOf(origin) { try { return new URL(origin).hostname; } catch { return ''; } }
function protoOf(origin) { try { return new URL(origin).protocol; } catch { return ''; } }
// Registrable domain, or null for IPs/localhost/shared-hosting roots (those match exactly only).
function siteOf(host) {
  try { return getDomain(host, { allowPrivateDomains: true }) || null; } catch { return null; }
}

class Vault {
  constructor(dir) {
    this.file = path.join(dir, 'passwords.bin');
    this.neverFile = path.join(dir, 'passwords-never.json');
    this.label = 'Password vault';
    this.entries = [];
    this.never = new Set();
    this.ok = false;
    this.locked = false;
    this.backedUp = false;
    this.writing = Promise.resolve();
  }

  // Call after the app is ready. Safe to call again to retry unlocking.
  async init() {
    if (this.neverFile) try { this.never = new Set(JSON.parse(fs.readFileSync(this.neverFile, 'utf8'))); } catch { /* none yet */ }
    try { this.ok = await safeStorage.isAsyncEncryptionAvailable(); } catch { this.ok = false; }
    this.locked = false;
    if (!fs.existsSync(this.file)) return { ok: this.ok, locked: false };
    if (!this.ok) { this.locked = true; return { ok: false, locked: true }; }
    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(fs.readFileSync(this.file));
      const parsed = JSON.parse(result);
      if (!Array.isArray(parsed)) throw new Error('unexpected vault contents');
      this.entries = parsed;
      if (shouldReEncrypt) this.save();
    } catch (e) {
      console.error(`${this.label} is locked:`, e.message);
      this.locked = true;
    }
    return { ok: this.ok, locked: this.locked };
  }

  available() { return this.ok && !this.locked; }

  // Writes are queued so two quick saves can't interleave. Never writes while locked.
  save() {
    if (!this.available()) return Promise.resolve(false);
    const snapshot = JSON.stringify(this.entries);
    const never = JSON.stringify([...this.never]);
    this.writing = this.writing.then(async () => {
      const buf = await safeStorage.encryptStringAsync(snapshot);
      if (!this.backedUp && fs.existsSync(this.file)) {
        fs.copyFileSync(this.file, this.file + '.bak');
        this.backedUp = true;
      }
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      if (this.neverFile) fs.writeFileSync(this.neverFile, never);
      return true;
    }).catch((e) => { console.error(`Could not save: ${this.label}:`, e.message); return false; });
    return this.writing;
  }

  forOrigin(origin) {
    if (!this.available()) return [];
    const host = hostOf(origin);
    if (!host) return [];
    const proto = protoOf(origin);
    const site = siteOf(host);
    const exact = this.entries.filter(e => e.origin === origin);
    if (!site) return exact;
    const same = this.entries.filter(e => e.origin !== origin && protoOf(e.origin) === proto && siteOf(hostOf(e.origin)) === site);
    return [...exact, ...same];
  }

  upsert(origin, username, password) {
    if (!this.available()) return Promise.resolve(false);
    const cur = this.entries.find(e => e.origin === origin && e.username === username);
    if (cur) { cur.password = password; cur.updated = Date.now(); }
    else this.entries.push({ id: crypto.randomUUID(), origin, username, password, created: Date.now(), updated: Date.now() });
    return this.save();
  }

  importMany(list) {
    if (!this.available()) return 0;
    let added = 0;
    for (const { origin, username, password } of list) {
      const cur = this.entries.find(e => e.origin === origin && e.username === username);
      if (cur) { if (cur.password !== password) { cur.password = password; cur.updated = Date.now(); } continue; }
      this.entries.push({ id: crypto.randomUUID(), origin, username, password, created: Date.now(), updated: Date.now() });
      added++;
    }
    this.save();
    return added;
  }

  remove(id) {
    if (!this.available()) return Promise.resolve(false);
    this.entries = this.entries.filter(e => e.id !== id);
    return this.save();
  }

  // CSV in the format Apple Passwords, Chrome and 1Password import (Title,URL,Username,Password,Notes).
  toCsv() {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = this.entries.map(e => [hostOf(e.origin), e.origin + '/', e.username, e.password, ''].map(q).join(','));
    return ['Title,URL,Username,Password,Notes', ...rows].join('\n') + '\n';
  }

  get(id) { return this.available() ? this.entries.find(e => e.id === id) || null : null; }
  list() { return this.available() ? this.entries.slice() : []; }
}

module.exports = { Vault, siteOf, hostOf };
