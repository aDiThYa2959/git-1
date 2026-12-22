'use strict';
// Passkeys kept by Drift itself, on this Mac only.
//
// Electron's own Touch ID passkeys need an app signed through a paid Apple developer account,
// and iCloud Keychain's need Apple's permission. So Drift does what password managers do: it
// answers a site's passkey request itself. The private keys are encrypted with a key from the
// macOS keychain (like saved passwords) and never leave Drift's main process; every use asks for
// Touch ID or the Mac's password.
//
// This file follows the W3C WebAuthn standard: which site may use a passkey is decided here,
// from the page's real address, never from what the page says about itself.
const crypto = require('crypto');
const path = require('path');
const net = require('net');
const { domainToASCII } = require('url');
const { getDomain } = require('tldts');
const { Vault } = require('./passwords');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
class PasskeyError extends Error { constructor(name, message) { super(message); this.name = name; } }

class PasskeyStore extends Vault {
  constructor(dir) {
    super(dir);
    this.file = path.join(dir, 'passkeys.bin');
    this.neverFile = null;
    this.label = 'Passkey store';
  }

  forSite(rpId, allow = []) {
    const ids = new Set(allow);
    return this.list().filter(e => e.rpId === rpId && (!ids.size || ids.has(e.id))).sort((a, b) => (b.used || b.created) - (a.used || a.created));
  }

  // One passkey per account and site: making a new one replaces the old. Resolves false if it
  // couldn't be written to disk, so a site is never told about a passkey that wasn't kept.
  async add(entry) {
    if (!this.available()) return false;
    const before = this.entries;
    this.entries = [...before.filter(e => !(e.rpId === entry.rpId && e.userHandle === entry.userHandle)), entry];
    const ok = await this.save();
    if (!ok) this.entries = before;
    return ok;
  }
}

// ---------------------------------------------------------------------------
// Which site is asking. `rpId` must be the page's own host or a parent of it, but never a public
// suffix ("co.in", "github.io") that unrelated sites share.
function checkSite(origin, rpId) {
  let u;
  try { u = new URL(origin); } catch { throw new PasskeyError('SecurityError', 'Unknown origin'); }
  const host = u.hostname;
  const local = host === 'localhost' || host.endsWith('.localhost');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new PasskeyError('SecurityError', 'Passkeys need a secure (https) page');
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) throw new PasskeyError('SecurityError', 'Passkeys can’t be used on an IP address');
  const id = rpId === undefined || rpId === null ? host : domainToASCII(String(rpId));
  if (!id) throw new PasskeyError('SecurityError', 'Not a valid site name');
  if (id === host) return id;
  const parent = host.endsWith('.' + id) && (getDomain(id, { allowPrivateDomains: true }) || (local && id === 'localhost'));
  if (!parent) throw new PasskeyError('SecurityError', `This page (${host}) can’t use passkeys for “${id}”`);
  return id;
}

// ---------------------------------------------------------------------------
// The binary formats: CBOR (just the parts WebAuthn uses) and authenticator data.
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 0x100) return Buffer.from([(major << 5) | 24, n]);
  if (n < 0x10000) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([head(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported value');
}
const USER_PRESENT = 0x01; const USER_VERIFIED = 0x04; const HAS_KEY = 0x40;
function authData(rpId, flags, attested = Buffer.alloc(0)) {
  // The use counter stays 0, which the standard allows: a store restored from a backup would
  // otherwise look like a cloned passkey to sites.
  return Buffer.concat([sha256(Buffer.from(rpId, 'utf8')), Buffer.from([flags]), Buffer.alloc(4), attested]);
}
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');

// ---------------------------------------------------------------------------
const cleanText = (s, n = 64) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, n);
const isB64u = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && /^[A-Za-z0-9_-]+$/.test(s);

// Makes a key pair for a site. Returns what to store and what to tell the page.
function makePasskey({ origin, rpId, rpName, user, challenge, verified }) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(32);
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  const len = Buffer.alloc(2); len.writeUInt16BE(id.length);
  const data = authData(rpId, USER_PRESENT | HAS_KEY | (verified ? USER_VERIFIED : 0), Buffer.concat([Buffer.alloc(16), len, id, cose]));
  return {
    entry: {
      id: b64u(id), rpId, rpName: cleanText(rpName), userHandle: user.id, userName: cleanText(user.name, 200), displayName: cleanText(user.displayName, 200),
      key: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), created: Date.now(),
    },
    reply: {
      id: b64u(id),
      clientDataJSON: b64u(clientData('webauthn.create', challenge, origin)),
      attestationObject: b64u(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]]))),
      authenticatorData: b64u(data),
      publicKey: b64u(publicKey.export({ format: 'der', type: 'spki' })),
    },
  };
}

// Signs a site's challenge with a stored passkey.
function signIn(entry, { origin, challenge, verified }) {
  const client = clientData('webauthn.get', challenge, origin);
  const data = authData(entry.rpId, USER_PRESENT | (verified ? USER_VERIFIED : 0));
  const key = crypto.createPrivateKey({ key: Buffer.from(entry.key, 'base64'), format: 'der', type: 'pkcs8' });
  return {
    id: entry.id, clientDataJSON: b64u(client), authenticatorData: b64u(data),
    signature: b64u(crypto.sign('sha256', Buffer.concat([data, sha256(client)]), key)), userHandle: entry.userHandle,
  };
}

module.exports = { PasskeyStore, PasskeyError, checkSite, makePasskey, signIn, cleanText, isB64u };
