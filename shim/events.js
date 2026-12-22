'use strict';
// The part of Node's EventEmitter that Drift uses.
class EventEmitter {
  constructor() { this._on = new Map(); }
  on(name, fn) { if (!this._on.has(name)) this._on.set(name, []); this._on.get(name).push(fn); this.listenersChanged(name); return this; }
  addListener(name, fn) { return this.on(name, fn); }
  once(name, fn) { const f = (...a) => { this.off(name, f); fn(...a); }; f.of = fn; return this.on(name, f); }
  off(name, fn) {
    const l = this._on.get(name);
    if (l) { const i = l.findIndex(f => f === fn || f.of === fn); if (i >= 0) this._on.set(name, [...l.slice(0, i), ...l.slice(i + 1)]); this.listenersChanged(name); }
    return this;
  }
  removeListener(name, fn) { return this.off(name, fn); }
  removeAllListeners(name) { if (name) this._on.delete(name); else this._on.clear(); return this; }
  listenerCount(name) { return (this._on.get(name) || []).length; }
  listenersChanged() {}
  emit(name, ...args) {
    const l = this._on.get(name);
    if (!l || !l.length) return false;
    for (const fn of [...l]) { try { fn(...args); } catch (e) { console.error(`in "${name}":`, e); } }
    return true;
  }
}
module.exports = EventEmitter;
module.exports.EventEmitter = EventEmitter;
