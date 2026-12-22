'use strict';
// Saved passwords live in Chromium's own password manager, which fills them in on web pages,
// offers to save new ones, and keeps them encrypted with a key in the Mac's keychain. This is the
// list Drift's command bar shows. Passwords themselves are only read when you copy one.
const idOf = (profile, e) => `${profile}|${e.origin}|${e.username}`;
const hostOf = (origin) => { try { return new URL(origin).hostname; } catch { return ''; } };

class EngineVault {
  constructor(sessions) { this.sessions = sessions; this.entries = []; this.locked = false; }
  async init() { await this.refresh(); return { ok: true, locked: this.locked }; }
  async refresh() {
    const out = [];
    try {
      for (const [profile, s] of this.sessions()) {
        const r = await s.service('ac_passwords_list', {});
        for (const e of r.passwords || []) out.push({ id: idOf(profile, e), profile, session: s, origin: e.origin, username: e.username });
      }
      this.locked = false;
    } catch (e) { console.error('passwords', e); this.locked = true; }
    const seen = new Set(); // the same login in two profiles is shown once
    this.entries = out.filter((e) => { const k = e.origin + '|' + e.username; if (seen.has(k)) return false; seen.add(k); return true; });
    return this.entries;
  }
  available() { return !this.locked; }
  list() { return this.entries.slice(); }
  get(id) { return this.entries.find(e => e.id === id) || null; }
  async reveal(id) {
    const e = this.get(id);
    if (!e) return '';
    return (await e.session.service('ac_passwords_reveal', { origin: e.origin, username: e.username })).password || '';
  }
  async remove(id) {
    const e = this.get(id);
    if (!e) return;
    for (const [, s] of this.sessions()) await s.service('ac_passwords_remove', { origin: e.origin, username: e.username }).catch(() => {});
    await this.refresh();
  }
  // Adds logins that aren't there yet, to every profile given. Resolves with how many were new.
  async importMany(list, sessions) {
    let added = 0;
    for (const s of sessions) {
      const have = new Set((await s.service('ac_passwords_list', {})).passwords.map(e => e.origin + '|' + e.username));
      for (const p of list) {
        if (!p.password || have.has(p.origin + '|' + p.username)) continue;
        have.add(p.origin + '|' + p.username);
        try { await s.service('ac_passwords_add', { origin: p.origin, username: p.username, password: p.password }); added++; } catch (e) { console.error('password for', hostOf(p.origin), e); }
      }
    }
    await this.refresh();
    return added;
  }
  // CSV in the format Apple Passwords, Chrome and 1Password import.
  async toCsv() {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [];
    for (const e of this.entries) rows.push([hostOf(e.origin), e.origin + '/', e.username, await this.reveal(e.id), ''].map(q).join(','));
    return ['Title,URL,Username,Password,Notes', ...rows].join('\n') + '\n';
  }
}
module.exports = { EngineVault, hostOf };
