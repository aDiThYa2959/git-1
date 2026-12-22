// Runs inside the finished app on the cloud Mac. Prints CHECK lines and takes pictures.
(async () => {
  const H = globalThis.__driftHost;
  const D = globalThis.__driftTest;
  const out = globalThis.process.env.DRIFT_RESULTS;
  const say = (t) => H.call('log', { level: 'test', text: t });
  const ok = (v, what) => say(`${v ? 'CHECK ok ' : 'CHECK BAD'} ${what}`);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const until = async (fn, what, ms = 15000) => { const t = Date.now(); for (;;) { let v; try { v = fn(); } catch { v = null; } if (v) return v; if (Date.now() - t > ms) { ok(false, 'waited too long for ' + what); return null; } await sleep(50); } };
  const shot = async (name, full) => {
    const n = H.call('win.info', { win: D.win().id }).number;
    await H.start('proc.run', { file: '/usr/sbin/screencapture', args: ['-x', ...(full ? [] : ['-o', '-l', String(n)]), `${out}/${name}.png`] }).catch(e => say('no picture ' + e.message));
  };
  const step = async (name, fn) => { try { await fn(); } catch (e) { ok(false, `${name}: ${e.message}\n${e.stack}`); } };
  globalThis.__driftHost.answer('test.dialog', (a) => { say('DIALOG ' + a.message + ' [' + a.buttons.join(' | ') + ']'); const r = (globalThis.__answers || []).shift(); return { response: r === undefined ? a.cancelId : typeof r === 'number' ? r : a.buttons.findIndex(b => b.startsWith(r)), checked: a.checked }; });

  const t0 = Date.now();
  await until(() => D.viewsEnabled(), 'pages to be allowed', 40000);
  say(`pages allowed after ${Date.now() - t0} ms`);
  await step('first page', async () => {
    const wc = await until(() => D.activeWC() && D.activeWC().tab && !D.activeWC().isLoading() && D.activeWC(), 'the first page', 20000);
    ok(wc && wc.getTitle() === 'A Quiet Morning', 'first page: ' + (wc && wc.getTitle()));
    const v = await wc.executeJavaScript('({ w: innerWidth, h: innerHeight, ua: navigator.userAgent, dpr: devicePixelRatio, brands: JSON.stringify(navigator.userAgentData && navigator.userAgentData.brands) })');
    say('page sees ' + JSON.stringify(v));
    await sleep(1500);
    await shot('window');
    await shot('screen', true);
  });
  await step('interface', async () => {
    const side = await D.win().webContents.executeJavaScript(`({ rows: document.querySelectorAll('.tab, .row, [data-id]').length, favs: document.querySelectorAll('#favorites > *').length, space: document.querySelector('.space-name')?.textContent, bg: getComputedStyle(document.body).background.slice(0, 80), w: innerWidth, h: innerHeight })`);
    say('interface: ' + JSON.stringify(side));
    ok(side && side.favs >= 4 && side.space === 'Personal', 'sidebar is filled in');
  });
  await step('command bar', async () => { D.showPalette({ mode: 'new' }); await sleep(700); await shot('palette'); D.hidePalette(); await sleep(300); });
  await step('sidebar hidden', async () => { D.runCommand('toggle-sidebar'); await sleep(900); await shot('full'); D.runCommand('toggle-sidebar'); await sleep(700); });
  await step('other space', async () => { D.switchSpace('s2'); await until(() => D.activeWC() && D.activeWC().getTitle() === 'Form', 'the other space', 20000); await sleep(1200); await shot('space2'); D.switchSpace('s1'); await sleep(900); });
  await step('split', async () => { D.toggleSplit(D.store().state.spaces[0].today[1].id); await sleep(3000); await shot('split'); D.toggleSplit(); await sleep(400); });
  say('DONE');
  H.call('app.exit', { code: 0 });
})();
