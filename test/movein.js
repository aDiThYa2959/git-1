// The first launch over an earlier Drift and Arc: sign-ins, passwords and site data come along.
(async () => {
  const H = globalThis.__driftHost;
  const D = globalThis.__driftTest;
  const say = (t) => H.call('log', { level: 'test', text: t });
  const ok = (v, what) => { say(`${v ? 'CHECK ok ' : 'CHECK BAD'} ${what}`); return v; };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const until = async (fn, what, ms = 20000) => { const t = Date.now(); for (;;) { let v; try { v = await fn(); } catch { v = null; } if (v) return v; if (Date.now() - t > ms) { ok(false, 'waited too long for ' + what); return null; } await sleep(50); } };
  H.answer('test.dialog', (a) => { say(`DIALOG ${a.message} [${a.buttons.join(' | ')}]\n${a.detail}`); return { response: a.buttons[0].startsWith('Bring') ? 0 : a.cancelId < 0 ? 0 : a.cancelId, checked: false }; });
  try {
    await until(() => D.viewsEnabled(), 'pages to be allowed', 60000);
    const c = await until(() => D.activeWC() && D.activeWC().tab && !D.activeWC().isLoading() && D.activeWC(), 'the first page');
    const v = await c.executeJavaScript('({ cookies: document.cookie, kept: localStorage.getItem("kept") })');
    say('page has ' + JSON.stringify(v));
    ok(/from_old=yes/.test(v.cookies), 'a cookie of the earlier Drift');
    ok(/from_arc=yes/.test(v.cookies), 'a cookie of Arc');
    ok(/both=newer-in-drift/.test(v.cookies), 'where both had one, the newer won');
    ok(!/secret/.test(v.cookies), 'protected cookies stay hidden from the page');
    ok(v.kept === 'yes', 'what a site had saved in Arc is there');
    const list = await D.loginStore().refresh();
    ok(list.length === 3, 'passwords: ' + list.map(e => e.origin + ' ' + e.username).join(', '));
    c.loadURL('http://localhost:8765/form.html').catch(() => {});
    await until(() => c.getTitle() === 'Form' && !c.isLoading(), 'the form'); await sleep(1500);
    let filled = ''; // a page only gets to see them once you've clicked in it
    for (let i = 0; i < 8 && !/-/.test(filled); i++) {
      H.call('test.click', { win: D.win().id, x: 700, y: 500 }); await sleep(600);
      filled = await c.executeJavaScript('[...document.querySelectorAll("input")].map(i => i.value).join(" / ")');
    }
    ok(['old-user / old-pass', 'arc-user / arc-pass'].includes(filled), 'and they’re filled in: ' + filled);
    c.loadURL('http://localhost:8765/article.html').catch(() => {}); await sleep(1500);
    D.switchSpace('s2');
    const w = await until(() => D.activeWC() && D.activeWC() !== c && !D.activeWC().isLoading() && D.activeWC().getTitle() && D.activeWC(), 'the other profile');
    ok(/work_arc=yes/.test(await w.executeJavaScript('document.cookie')), 'the other profile has its own');
    ok(D.store().state.movedIn > 1, 'and it isn’t asked again');
  } catch (e) { ok(false, e.message + '\n' + e.stack); }
  say('DONE');
  H.call('app.quit', {});
  await sleep(6000);
  H.call('app.exit', { code: 0 });
})();
