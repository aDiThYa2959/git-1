'use strict';
// Ads and trackers are blocked by uBlock Origin, built into Drift. It decides what to block; Drift
// only tells it which sites to leave alone. That goes through one of uBlock's own (empty) pages,
// opened out of sight for a moment, because an extension listens to nobody else.
const OFF = '/^(?:drift-blocking-off|)/'; // matches every address: blocking switched off

class Blocker {
  constructor({ folder, open, close, evaluate }) { this.folder = folder; this.open = open; this.close = close; this.evaluate = evaluate; this.loaded = new Map(); /* profile → uBlock's id there */ }

  // Loads it into a profile. `want` = { on, sites }: whether it's on, and sites to leave alone.
  async add(session, want) {
    return session.use(async (profile) => {
      if (!this.loaded.has(profile)) this.loaded.set(profile, session.op('loadComponentExtension', { path: this.folder }));
      const id = this.loaded.get(profile);
      if (!id) { this.loaded.delete(profile); throw new Error('uBlock Origin did not load'); }
      return this.tell(session, id, want);
    });
  }

  async tell(session, id, want) {
    const list = [...want.sites, ...(want.on ? [] : [OFF])];
    // While the engine is still settling its extensions, one can be loaded a second time, which
    // cuts off the page that was talking to it. A new page then works.
    for (let tries = 1; ; tries++) {
      try { return await this.ask(session, id, list); } catch (e) {
        if (tries >= 6) throw e;
        await new Promise(r => setTimeout(r, 150 * tries));
      }
    }
  }
  // For the tests: what it has loaded and stopped so far.
  async status(session) {
    return session.use(async (profile) => {
      const page = await this.open(session, `chrome-extension://${this.loaded.get(profile)}/blank.html`);
      try { return await this.evaluate(page, `(async () => { const ub = chrome.extension.getBackgroundPage().µBlock; return { ready: ub.readyToFilter, rules: ub.staticNetFilteringEngine.getFilterCount(), stopped: ub.requestStats.blockedCount, allowed: ub.requestStats.allowedCount }; })()`); } finally { this.close(page); }
    });
  }
  async ask(session, id, list) {
    const page = await this.open(session, `chrome-extension://${id}/blank.html`);
    try {
      const r = await this.evaluate(page, `(async () => {
        const until = Date.now() + 30000;
        let ub;
        while (!(ub = chrome.extension.getBackgroundPage()?.µBlock)?.readyToFilter) {
          if (Date.now() > until) throw new Error('uBlock Origin never started');
          await new Promise((r) => setTimeout(r, 25));
        }
        const want = [...new Set([...ub.defaultTrustedSiteDirectives, ...${JSON.stringify(list)}])];
        const now = [...ub.trustedSites.toLines()];
        const same = JSON.stringify(now.sort()) === JSON.stringify([...want].sort());
        if (!same) {
          ub.trustedSites.fromText(want.join('\\n'));
          ub.saveWhitelist();
          await new Promise((r) => chrome.webRequest.handlerBehaviorChanged(r));
        }
        return { ok: true, changed: !same };
      })()`);
      return r && r.ok ? r : false;
    } finally { this.close(page); }
  }
}
module.exports = { Blocker, OFF };
