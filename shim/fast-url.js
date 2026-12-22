'use strict';
// Reading an address by the full standard takes a while, and Drift reads thousands of them (your
// history) for every key you press in the command bar. Nearly all of those are tidy web addresses
// already: they're read here in one go. Anything else goes to the complete version.
const { URL: Full, URLSearchParams } = require('whatwg-url');

const TIDY = /^(https?:)\/\/((?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*)(?::([1-9]\d{0,4}))?(\/[\w\-.~!$&'()*+,;=:@%/[\]|]*)?(\?[\w\-.~!$&()*+,;=:@%/?[\]|{}]+)?(#[\w\-.~!$&'()*+,;=:@%/?[\]|{}]+)?$/;
const DOTS = /\/(?:\.|%2e)/i; // "/../" and the like still have to be worked out

function read(text) {
  const m = TIDY.exec(text);
  if (!m || m[2].includes('xn--')) return null;
  if (m[3] && (Number(m[3]) > 65535 || m[3] === (m[1] === 'https:' ? '443' : '80'))) return null;
  if (m[4] && DOTS.test(m[4])) return null;
  return m;
}

class URL {
  #m;
  #full = null;
  constructor(url, base) {
    this.#m = read(String(url));
    if (!this.#m) this.#full = base === undefined ? new Full(url) : new Full(url, String(base));
  }
  // Something is about to be changed, or a part is asked for that isn't kept here.
  #all() { return this.#full || (this.#full = new Full(this.#href())); }
  #host() { const m = this.#m; return m[3] ? `${m[2]}:${m[3]}` : m[2]; }
  #href() { const m = this.#m; return m[4] ? m[0] : `${m[1]}//${this.#host()}/${m[5] || ''}${m[6] || ''}`; }
  get href() { return this.#full ? this.#full.href : this.#href(); }
  set href(v) { this.#all().href = v; }
  get origin() { return this.#full ? this.#full.origin : `${this.#m[1]}//${this.#host()}`; }
  get protocol() { return this.#full ? this.#full.protocol : this.#m[1]; }
  set protocol(v) { this.#all().protocol = v; }
  get host() { return this.#full ? this.#full.host : this.#host(); }
  set host(v) { this.#all().host = v; }
  get hostname() { return this.#full ? this.#full.hostname : this.#m[2]; }
  set hostname(v) { this.#all().hostname = v; }
  get port() { return this.#full ? this.#full.port : this.#m[3] || ''; }
  set port(v) { this.#all().port = v; }
  get pathname() { return this.#full ? this.#full.pathname : this.#m[4] || '/'; }
  set pathname(v) { this.#all().pathname = v; }
  get search() { return this.#full ? this.#full.search : this.#m[5] || ''; }
  set search(v) { this.#all().search = v; }
  get hash() { return this.#full ? this.#full.hash : this.#m[6] || ''; }
  set hash(v) { this.#all().hash = v; }
  get username() { return this.#full ? this.#full.username : ''; }
  set username(v) { this.#all().username = v; }
  get password() { return this.#full ? this.#full.password : ''; }
  set password(v) { this.#all().password = v; }
  get searchParams() { return this.#all().searchParams; }
  toString() { return this.href; }
  toJSON() { return this.href; }
  static canParse(url, base) { return !!read(String(url)) || Full.canParse(String(url), base); }
}
module.exports = { URL, URLSearchParams };
