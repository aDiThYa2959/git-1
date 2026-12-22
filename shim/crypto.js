'use strict';
// Hashes, random numbers and keys, all from macOS's own crypto libraries.
const { call } = globalThis.__driftHost;
const own = (d) => { const b = typeof d === 'string' ? Buffer.from(d, 'utf8') : Buffer.from(d); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const out = (b, enc) => (enc ? Buffer.from(b).toString(enc) : Buffer.from(b));
const hash = (alg, d) => call('crypto.hash', { alg, bytes: own(d) });
class Hash {
  constructor(alg) { this.alg = alg; this.parts = []; }
  update(d, enc) { this.parts.push(typeof d === 'string' ? Buffer.from(d, enc || 'utf8') : Buffer.from(d)); return this; }
  digest(enc) { return out(hash(this.alg, Buffer.concat(this.parts)), enc); }
}
class Cipher {
  constructor(op, key, iv) { this.op = op; this.key = key; this.iv = iv; this.parts = []; }
  update(d, enc) { this.parts.push(typeof d === 'string' ? Buffer.from(d, enc || 'utf8') : Buffer.from(d)); return Buffer.alloc(0); }
  final() { return out(call(this.op, { key: own(this.key), iv: own(this.iv), bytes: own(Buffer.concat(this.parts)) })); }
}
const only = (alg) => { if (!/^aes-(128|256)-cbc$/i.test(alg)) throw new Error('unsupported cipher ' + alg); };
module.exports = {
  randomBytes: (n) => out(call('crypto.random', { n })),
  randomUUID: () => call('crypto.uuid', {}),
  createHash: (alg) => new Hash(alg.toLowerCase().replace('-', '')),
  pbkdf2Sync: (pw, salt, rounds, length, digest) => out(call('crypto.pbkdf2', { password: own(pw), salt: own(salt), rounds, length, digest })),
  createDecipheriv: (alg, key, iv) => { only(alg); return new Cipher('crypto.aesDecrypt', key, iv); },
  createCipheriv: (alg, key, iv) => { only(alg); return new Cipher('crypto.aesEncrypt', key, iv); },
  // P-256 keys for passkeys.
  generateKeyPairSync() {
    const k = call('crypto.ecNew', {}); // { pkcs8, spki, x, y }
    return {
      publicKey: { export: ({ format }) => (format === 'jwk' ? { kty: 'EC', crv: 'P-256', x: out(k.x).toString('base64url'), y: out(k.y).toString('base64url') } : out(k.spki)) },
      privateKey: { export: () => out(k.pkcs8) },
    };
  },
  createPrivateKey: ({ key }) => ({ pkcs8: Buffer.from(key) }),
  sign: (_alg, data, key) => out(call('crypto.ecSign', { pkcs8: own(key.pkcs8), bytes: own(data) })),
};
