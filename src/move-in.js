'use strict';
// Brings your sign-ins and saved passwords into the new engine: from the earlier Drift (which was
// built on Electron) and from Arc. Everything is read and written on this Mac only.
//
// Both kept cookies in the same kind of database, locked with a key in the Mac's keychain. Where
// both have the same cookie, the newer one wins (the engine compares their dates).
const fs = require('fs');
const path = require('path');
const arc = require('./arc-import');

const there = (p) => fs.existsSync(p);
const cookieFile = (dir) => [path.join(dir, 'Cookies'), path.join(dir, 'Network', 'Cookies')].find(there) || null;

// The earlier Drift's profiles: { profile, dir }
function oldProfiles(userData, profiles, partitionFor) {
  return profiles.map(profile => ({ profile, dir: path.join(userData, 'Partitions', partitionFor(profile).replace(/^persist:/, '')) }))
    .filter(x => cookieFile(x.dir));
}

// The earlier Drift. `openVault` reads its saved passwords. → { cookies, passwords }
async function fromOldDrift({ userData, profiles, partitionFor, sessionFor, loginStore, vault, key }) {
  const out = { cookies: 0, passwords: 0 };
  for (const { profile, dir } of oldProfiles(userData, profiles, partitionFor)) {
    try { out.cookies += await sessionFor(profile).importCookies(arc.cookiesFrom(cookieFile(dir), key)); } catch (e) { console.error('cookies of', profile, e); }
  }
  if (vault && vault.available() && vault.list().length) {
    out.passwords = await loginStore.importMany(vault.list(), profiles.map(sessionFor));
  }
  return out;
}

module.exports = { oldProfiles, fromOldDrift };
