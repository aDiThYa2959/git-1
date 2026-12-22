(function (post) {
  'use strict';
  // Runs in every page, before the page's own scripts. `post` is the engine's private line to
  // Drift; Drift is told by the engine itself which site and frame a message came from, so a page
  // can't pretend to be another one. Returns what receives Drift's answers.
  if (!/^https?:$/.test(location.protocol)) return () => {};
  const { stringify, parse } = JSON;
  const tell = (kind, data) => post(kind, stringify(data));
  const top = window === window.top;
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const secure = location.protocol === 'https:' || loopback;
  const waiting = new Map();

  // ---------------------------------------------------------------- ⌥-click a link: split view
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    const a = e.composedPath().find(n => n instanceof HTMLAnchorElement && n.href);
    if (!a || !/^https?:/.test(a.href)) return;
    e.preventDefault();
    e.stopPropagation();
    tell('drift-split', { url: a.href });
  }, true);

  // ---------------------------------------------------------------- sound and video
  // Which frame is playing, so the sidebar's play button can reach a player inside another site's
  // page. Nothing runs unless something plays.
  const loud = (m) => !m.paused && !m.ended && !m.muted && m.volume > 0;
  document.addEventListener('playing', (e) => { if (e.target instanceof HTMLMediaElement && loud(e.target)) tell('drift-media', { playing: true }); }, true);
  const toggle = () => {
    const all = [...document.querySelectorAll('video, audio')];
    const on = all.filter(loud);
    if (on.length) { on.forEach(m => m.pause()); return 'paused'; }
    const last = all.filter(m => m.paused && m.currentTime > 0).sort((x, y) => (y.duration || 0) - (x.duration || 0))[0];
    if (last) { last.play().catch(() => {}); return 'playing'; }
    return null;
  };

  // ---------------------------------------------------------------- passkeys
  // Sites ask for passkeys through navigator.credentials. Drift answers those requests itself
  // (see passkeys.js); everything is checked and decided in Drift, not here: this only repackages
  // values, and never sees a private key.
  function passkeysInPage(ask) {
    const CC = window.CredentialsContainer && window.CredentialsContainer.prototype;
    const PKC = window.PublicKeyCredential;
    if (!CC || !PKC) return false;
    const nativeCreate = CC.create;
    const nativeGet = CC.get;
    const toBytes = (v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : null);
    const enc = (v) => {
      const b = toBytes(v);
      if (!b) throw new TypeError('Expected binary data');
      let t = '';
      for (let i = 0; i < b.length; i++) t += String.fromCharCode(b[i]);
      return btoa(t).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const dec = (t) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)).buffer;
    const list = (l) => (Array.isArray(l) ? l : []).filter(d => d && d.type === 'public-key').map(d => ({ id: enc(d.id), transports: [...(d.transports || [])].map(String) }));
    const make = (proto, values) => Object.create(proto, Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value, enumerable: true }])));

    const aborted = (signal) => signal.reason || new DOMException('The request was cancelled.', 'AbortError');
    const run = (op, req, signal, fallback) => new Promise((resolve, reject) => {
      if (signal && signal.aborted) { reject(aborted(signal)); return; }
      const id = Math.random().toString(36).slice(2);
      const stop = () => { ask('cancel', { id }); reject(aborted(signal)); };
      if (signal) signal.addEventListener('abort', stop, { once: true });
      ask(op, { ...req, requestId: id }).then((r) => {
        if (signal) signal.removeEventListener('abort', stop);
        if (r && r.ok) resolve(r.ok);
        else if (r && r.native) resolve(null);
        else reject(new DOMException((r && r.message) || 'The operation was not allowed.', (r && r.error) || 'NotAllowedError'));
      }, () => reject(new DOMException('The operation was not allowed.', 'NotAllowedError')));
    }).then((ok) => ok || fallback());

    const credential = (r, response, extensions, json) => make(PKC.prototype, {
      id: r.id, rawId: dec(r.id), type: 'public-key', authenticatorAttachment: 'platform', response,
      getClientExtensionResults: () => ({ ...extensions }),
      toJSON: () => ({ id: r.id, rawId: r.id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: { ...extensions }, response: json }),
    });

    function create(options) {
      const p = options && options.publicKey;
      const native = () => nativeCreate.apply(this, arguments);
      if (!p) return native();
      let req;
      try {
        const sel = p.authenticatorSelection || {};
        req = {
          rpId: p.rp.id, rpName: String(p.rp.name || ''), challenge: enc(p.challenge),
          user: { id: enc(p.user.id), name: String(p.user.name || ''), displayName: String(p.user.displayName || '') },
          algs: [...(p.pubKeyCredParams || [])].map(x => Number(x.alg)), exclude: list(p.excludeCredentials).map(x => x.id),
          attachment: sel.authenticatorAttachment, userVerification: sel.userVerification,
        };
      } catch { return native(); } // malformed: let the browser say what's wrong
      const wantsProps = !!(p.extensions && p.extensions.credProps);
      return run('create', req, options.signal, native).then((r) => {
        if (!r || !r.attestationObject || r instanceof PKC) return r;
        const response = make(window.AuthenticatorAttestationResponse.prototype, {
          clientDataJSON: dec(r.clientDataJSON), attestationObject: dec(r.attestationObject),
          getTransports: () => ['internal'], getAuthenticatorData: () => dec(r.authenticatorData),
          getPublicKey: () => dec(r.publicKey), getPublicKeyAlgorithm: () => -7,
        });
        return credential(r, response, wantsProps ? { credProps: { rk: true } } : {}, {
          clientDataJSON: r.clientDataJSON, attestationObject: r.attestationObject, authenticatorData: r.authenticatorData,
          publicKey: r.publicKey, publicKeyAlgorithm: -7, transports: ['internal'],
        });
      });
    }
    function get(options) {
      const p = options && options.publicKey;
      const native = () => nativeGet.apply(this, arguments);
      if (!p) return native();
      if (options.mediation === 'silent') return Promise.resolve(null);
      if (options.mediation === 'conditional') {
        // "Offer passkeys in the name field": Drift has no such list, so this waits quietly until
        // the site gives up and shows its own button.
        return new Promise((_ok, no) => {
          const s = options.signal;
          if (s) { if (s.aborted) no(aborted(s)); else s.addEventListener('abort', () => no(aborted(s)), { once: true }); }
        });
      }
      let req;
      try { req = { rpId: p.rpId, challenge: enc(p.challenge), allow: list(p.allowCredentials), userVerification: p.userVerification }; } catch { return native(); }
      return run('get', req, options.signal, native).then((r) => {
        if (!r || !r.signature || r instanceof PKC) return r;
        const response = make(window.AuthenticatorAssertionResponse.prototype, {
          clientDataJSON: dec(r.clientDataJSON), authenticatorData: dec(r.authenticatorData), signature: dec(r.signature), userHandle: dec(r.userHandle),
        });
        return credential(r, response, {}, { clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature, userHandle: r.userHandle });
      });
    }
    const put = (o, k, value) => Object.defineProperty(o, k, { value, writable: true, configurable: true, enumerable: true });
    put(CC, 'create', create);
    put(CC, 'get', get);
    const canVerify = () => ask('available', {}).then(r => !!(r && r.ok), () => false);
    put(PKC, 'isUserVerifyingPlatformAuthenticatorAvailable', function isUserVerifyingPlatformAuthenticatorAvailable() { return canVerify(); });
    put(PKC, 'isConditionalMediationAvailable', function isConditionalMediationAvailable() { return Promise.resolve(false); });
    const nativeCaps = PKC.getClientCapabilities;
    if (nativeCaps) {
      put(PKC, 'getClientCapabilities', async function getClientCapabilities() {
        const caps = { ...(await nativeCaps.call(PKC).catch(() => ({}))) };
        const v = await canVerify();
        return { ...caps, conditionalGet: false, conditionalCreate: false, hybridTransport: false, userVerifyingPlatformAuthenticator: v, passkeyPlatformAuthenticator: v };
      });
    }
  }
  // ---------------------------------------------------------------- protected video and music
  // Players of protected films and songs need a key system. Google gives its own to few browsers:
  // this engine says it has one, as Chrome would, and then can't start it. Safari's engine has one
  // that works, so when a player you're looking at ends there, Drift offers to open the site in it.
  function noticeProtected() {
    const access = window.MediaKeySystemAccess && window.MediaKeySystemAccess.prototype;
    const native = access && access.createMediaKeys;
    if (!native) return false;
    let told = false;
    let denied = false;
    const all = (what) => [...document.querySelectorAll(what)];
    const check = (sure) => {
      if (told || all('video, audio').some(m => !m.paused && m.currentTime > 0 && m.readyState > 1)) return; // it plays
      if (!sure && !all('video').some(v => (!v.readyState || v.error) && v.clientWidth >= 200 && v.clientHeight >= 100)) return; // no empty player in sight
      told = true;
      setTimeout(() => { told = false; }, 10000);
      tell('drift-protected', {});
    };
    const refused = (clicked) => {
      setTimeout(check, 2000, clicked);
      if (denied) return;
      denied = true;
      document.addEventListener('click', (e) => { if (e.isTrusted && !told) setTimeout(check, 4000, false); }, true);
    };
    Object.defineProperty(access, 'createMediaKeys', {
      ...Object.getOwnPropertyDescriptor(access, 'createMediaKeys'),
      value: function createMediaKeys() {
        const clicked = !!(navigator.userActivation && navigator.userActivation.isActive);
        const keys = native.apply(this, arguments);
        keys.then(undefined, () => refused(clicked));
        return keys;
      },
    });
    return true;
  }

  // This runs so early that the page doesn't have some features yet. It does by the time its first
  // element arrives, which is still before any of its own scripts.
  const early = (install) => {
    const done = () => { try { return install() !== false; } catch { return false; } };
    if (done()) return;
    const first = new MutationObserver(() => { first.disconnect(); done(); });
    first.observe(document, { childList: true });
  };
  if (secure) early(noticeProtected);
  if (top && secure) {
    const ask = (op, req) => new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      waiting.set(id, resolve);
      tell('drift-passkey', { id, op, req });
    });
    early(() => passkeysInPage(ask));
  }

  return (kind, json) => {
    let d = null;
    try { d = parse(json); } catch { return; }
    if (kind === 'drift-answer' && d && waiting.has(d.id)) { const r = waiting.get(d.id); waiting.delete(d.id); r(d.value); }
    if (kind === 'drift-media' && d && d.toggle) tell('drift-media', { toggled: toggle(), id: d.id });
  };
})
