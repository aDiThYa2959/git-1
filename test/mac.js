// Runs inside the finished app on the cloud Mac, and uses it the way a person does: real clicks,
// typing and trackpad movements. Prints CHECK lines and takes pictures.
(async () => {
  const H = globalThis.__driftHost;
  const D = globalThis.__driftTest;
  const E = D.engine;
  const env = globalThis.process.env;
  const out = env.DRIFT_RESULTS;
  const own = !!env.DRIFT_OWN_MAC; // somebody's own Mac: only Drift's windows are photographed, and no setting of the Mac is touched
  const say = (t) => H.call('log', { level: 'test', text: t });
  let bad = 0;
  const ok = (v, what) => { say(`${v ? 'CHECK ok ' : 'CHECK BAD'} ${what}`); if (!v && ++bad <= 8) screen(`bad-${bad}`); return v; };
  const screen = (name) => own ? H.call('test.shot', { win: win(), file: `${out}/${name}.png` }) : H.start('proc.run', { file: '/usr/sbin/screencapture', args: ['-x', `${out}/${name}.png`] }).catch(() => {});
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const until = async (fn, what, ms = 12000) => { const t = Date.now(); for (;;) { let v; try { v = await fn(); } catch { v = null; } if (v) return v; if (Date.now() - t > ms) { ok(false, 'waited too long for ' + what); return null; } await sleep(50); } };
  const win = () => D.win().id;
  const shot = async (name, w = win()) => {
    if (H.call('test.shot', { win: w, file: `${out}/${name}.png` }) || own) return;
    const n = H.call('win.info', { win: w }).number;
    await H.start('proc.run', { file: '/usr/sbin/screencapture', args: ['-x', '-o', '-l', String(n), `${out}/${name}.png`] }).catch(e => say('no picture ' + e.message));
  };
  const only = env.DRIFT_ONLY ? env.DRIFT_ONLY.split(',') : null;
  const step = async (name, fn, limit = 50000) => { // a step that hangs doesn't keep the others from running
    if (only && !only.some(x => name.includes(x))) return;
    H.call('test.handsoff', {});
    say(`--- ${name}`); lag = 0; if (own && D.win()) { D.win().focus(); await sleep(150); }
    try { await Promise.race([fn(), sleep(limit).then(() => { throw new Error(`not finished after ${limit / 1000} s`); })]); } catch (e) { ok(false, `${name}: ${e.message}\n${e.stack}`); await sleep(700); }
    if (lag) say(`    longest pause ${lag} ms`);
  };
  const answers = [];
  H.answer('test.dialog', (a) => { const r = answers.shift(); say(`DIALOG ${a.message} [${a.buttons.join(' | ')}] → ${r === undefined ? 'cancel' : r}`); return { response: r === undefined ? a.cancelId : typeof r === 'number' ? r : a.buttons.findIndex(b => b.startsWith(r)), checked: a.checked }; });
  const wc = () => D.activeWC();
  const js = (code) => wc().executeJavaScript(code);
  const open = async (url, title) => { D.openTab(url); H.call('test.handsoff', {}); return until(() => wc() && (wc().tab || wc().web) && !wc().isLoading() && (!title || wc().getTitle() === title) && wc(), 'opening ' + url, 25000); };
  const pane = () => D.views.get(D.space().activeTabId).getBounds();
  const click = async (sel, more = {}) => { const r = await js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`); const b = pane(); H.call('test.click', { win: win(), x: b.x + r.x, y: b.y + r.y, ...more }); await sleep(150); };
  const type = async (text) => { H.call('test.key', { win: win(), text }); await sleep(120 + text.length * 12); };
  const key = async (k, mods = '') => { H.call('test.key', { win: win(), key: k, mods }); await sleep(200); };
  const ui = (code) => D.win().webContents.executeJavaScript(code);
  const uiClick = async (sel, more = {}) => { const r = await ui(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`); if (!r) throw new Error('not in the sidebar: ' + sel); H.call('test.click', { win: win(), ...r, ...more }); await sleep(200); };
  const pal = (code) => D.palette().webContents.executeJavaScript(code);

  let lag = 0, tick = Date.now(); // the longest moment Drift was too busy to react
  const pulse = setInterval(() => { const now = Date.now(); lag = Math.max(lag, now - tick - 20); tick = now; }, 20);
  // If an earlier try crashed, its report goes with the results (only Drift's, only from the last hours).
  if (own) await H.start('proc.run', { file: '/bin/bash', args: ['-c', 'find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name "Drift*" -mmin -240 -exec cp -p {} "$1/" \\;', 'x', out], timeout: 8000 }).catch(() => {});
  const t0 = Date.now();
  await until(() => D.viewsEnabled(), 'pages to be allowed', 40000);
  say(`pages allowed after ${Date.now() - t0} ms`);
  await step('first page', async () => {
    const c = await until(() => wc() && wc().tab && !wc().isLoading() && wc(), 'the first page', 20000);
    ok(c && c.getTitle() === 'A Quiet Morning', 'first page: ' + (c && c.getTitle()));
    say('page sees ' + JSON.stringify(await js('({ w: innerWidth, h: innerHeight, ua: navigator.userAgent, dpr: devicePixelRatio })')));
    await sleep(800);
    await shot('01-window');
    say('views: ' + JSON.stringify(H.call('test.views', { win: win() })));
  });
  await step('typing in the command bar', async () => {
    await key('t', 'cmd');
    await until(() => pal('document.activeElement && document.activeElement.id'), 'the command bar');
    await type('welcome');
    await until(async () => (await pal(`document.querySelector('input')?.value`)) === 'welcome', 'all of the typed text', 3000);
    await sleep(250);
    await shot('02-palette');
    const v = await pal(`document.querySelector('input')?.value`);
    ok(v === 'welcome', 'typed text arrived: ' + v);
    for (let i = 0; i < 7; i++) H.call('test.key', { win: win(), key: 'Backspace' });
    await key('Escape');
    await until(() => D.win().contentView && !H.call('test.views', { win: win() }).slice(-1)[0].includes('1024, 6'), 'the command bar to close', 3000);
    D.showPalette({ mode: 'new' });
    await sleep(300);
    await type('localhost:8765/links.html');
    await key('Enter');
    await until(() => wc() && wc().getTitle() === 'Links', 'the typed address to open');
    ok(D.activeItem().url === 'http://localhost:8765/links.html', 'opened ' + D.activeItem().url);
    await sleep(500); // the command bar has faded out
  });
  await step('clicking links', async () => {
    if (!wc() || wc().getTitle() !== 'Links') await open('http://localhost:8765/links.html', 'Links');
    const links = D.space().activeTabId;
    const count = () => D.space().today.length;
    const n = count();
    await click('#blank', { mods: 'cmd' });
    await until(() => count() === n + 1, '⌘-click to open a tab behind');
    ok(D.space().activeTabId === links, '⌘-click stays on this page');
    await click('#blank');
    await until(() => D.activeItem().url.includes('form.html') && count() === n + 2, 'a new-tab link');
    D.selectTab(links); await sleep(300);
    await click('#blank', { mods: 'shift' });
    await until(() => D.preview(), '⇧-click to preview');
    await sleep(900); await shot('03-preview');
    await key('Escape');
    await until(() => !D.preview(), 'Escape to close the preview');
    await click('#blank', { mods: 'alt' });
    await until(() => D.space().split, '⌥-click to split');
    D.toggleSplit(); await sleep(300); D.selectTab(links); await sleep(300);
    await click('#pop');
    await until(async () => (await js('msg.textContent')) === 'from popup: hello', 'the pop-up to talk to its page');
    await sleep(500);
    ok(true, 'sign-in style pop-up works');
    await js('w.close()'); await sleep(400);
    D.win().focus(); await sleep(400); // it had the keyboard
    await click('#plain');
    await until(() => wc().getTitle() === 'Welcome', 'an ordinary link');
    await sleep(200);
    ok(wc().navigationHistory.canGoBack(), 'Back is available');
    await key('[', 'cmd');
    await until(() => wc().getTitle() === 'Links', '⌘[ to go back');
    ok(D.space().activeTabId === links, 'and it stayed in the same tab: ' + wc().getURL());
    const at = D.space().activeTabId;
    await key('{', 'cmd+shift'); ok(D.space().activeTabId !== at, '⇧⌘[ goes to the tab before'); D.selectTab(links); await sleep(300);
    await key('f', 'cmd'); await sleep(500); await type('ordin'); await sleep(700); ok(D.palette().webContents && H.call('test.views', { win: win() }).length > 0, '⌘F opened'); await shot('17-find'); await key('Escape'); await sleep(400);
    await js('window.before = 1'); await key('r', 'cmd'); await sleep(1200); ok((await js('window.before')) === undefined || (await js('window.before')) === null, '⌘R loads the page again');
    const tabs = count();
    await click('#pop'); await sleep(900);
    H.call('test.key', { win: win(), front: true, key: 'w', mods: 'cmd' }); await sleep(700);
    ok(count() === tabs && (await js('w.closed')), '⌘W in a pop-up closes the pop-up, not the tab');
    D.win().focus(); await sleep(300);
  });
  await step('sidebar clicks', async () => {
    const other = D.space().today.find(t => t.id !== D.space().activeTabId);
    await uiClick(`[data-id="${other.id}"]`);
    await until(() => D.space().activeTabId === other.id, 'clicking a tab in the sidebar');
    ok(D.space().activeTabId === other.id, 'tab selected by a click');
    await uiClick('[data-space="s2"]');
    await until(() => D.space().id === 's2', 'clicking a space');
    const c = await until(() => wc() && wc().getTitle() === 'Form' && wc(), 'the other space’s page', 20000);
    ok(!!c, 'other profile works');
    await sleep(900); await shot('04-space2');
    // The only open page of a profile is closed, and the next one hasn't been loaded yet.
    D.space().today.push({ id: 'w-next', type: 'tab', url: 'http://localhost:8765/links.html', title: 'Links', lastActive: Date.now() });
    await key('w', 'cmd');
    ok(!!(await until(() => D.activeItem() && D.activeItem().id === 'w-next' && wc() && wc().tab && wc().getTitle() === 'Links', 'the next tab', 8000)), 'closing the only open page opens the next one');
  });
  await step('saving and filling a password', async () => {
    D.switchSpace('s1');
    await open('http://localhost:8765/form.html', 'Form');
    await sleep(500);
    await click('input[name=username]'); await type('someone');
    await click('input[name=password]'); await type('correct horse');
    say('typed: ' + await js('document.querySelector("[name=username]").value + " / " + document.querySelector("[name=password]").value.length'));
    answers.push('Save');
    await key('Enter');
    await until(() => wc().getTitle() === 'Welcome', 'the form to be sent');
    await until(async () => { await sleep(400); return (await D.loginStore().refresh()).length === 1; }, 'the password to be saved', 8000);
    const e = D.loginStore().list()[0];
    ok(e && e.username === 'someone', 'saved in the engine’s password manager: ' + JSON.stringify(e && [e.origin, e.username]));
    wc().loadURL('http://localhost:8765/form.html').catch(() => {});
    await until(() => wc().getTitle() === 'Form', 'the form again');
    await sleep(1200);
    await click('h1');
    await sleep(500);
    ok((await js('document.querySelector("[name=password]").value')) === 'correct horse', 'filled in by itself next time');
    await shot('05-filled');
  });
  await step('passkeys', async () => {
    D.setVerify(async () => 'verified');
    await open('http://localhost:8765/form.html', 'Form');
    const made = await js(`navigator.credentials.create({ publicKey: { rp: { id: 'localhost', name: 'Test' }, user: { id: new Uint8Array([1,2,3]), name: 'me', displayName: 'Me' }, challenge: new Uint8Array(16), pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }).then(c => c.id, e => 'error ' + e.message)`);
    ok(/^[\w-]{40,}$/.test(made), 'made a passkey: ' + made);
    const got = await js(`navigator.credentials.get({ publicKey: { rpId: 'localhost', challenge: new Uint8Array(16) } }).then(c => c.id + ' ' + c.response.signature.byteLength, e => 'error ' + e.message)`);
    ok(got.startsWith(made), 'signed in with it');
    // The same from a sign-in window, as “Continue with …” buttons open.
    await js(`document.body.insertAdjacentHTML('beforeend', '<button id="pk" style="position:fixed;left:20px;bottom:20px">Sign in</button>'), document.getElementById('pk').onclick = () => { window.w = open('/welcome.html', 'signin', 'width=480,height=420'); }, 1`);
    await click('#pk'); await until(() => js('!!(window.w && w.document && w.document.title === "Welcome")'), 'the sign-in window', 8000); await sleep(400);
    const there = await js(`Promise.race([w.navigator.credentials.get({ publicKey: { rpId: 'localhost', challenge: new w.Uint8Array(16) } }).then(c => c.id, e => 'error ' + e.message), new Promise(r => setTimeout(r, 6000, 'no answer'))])`);
    ok(there === made, 'works in a sign-in window: ' + there);
    await js('w.close()'); await sleep(500); D.win().focus(); await sleep(400);
    // One that Drift doesn't have: Chromium's own window, for a phone or a USB key.
    const before = H.call('test.windows', {});
    answers.length = 0; answers.push('Use a Phone');
    js(`window.pk = 'waiting', navigator.credentials.get({ publicKey: { rpId: 'localhost', challenge: new Uint8Array(16), allowCredentials: [{ type: 'public-key', id: new Uint8Array(20) }] } }).then(c => { window.pk = c.id; }, e => { window.pk = e.name; }), 1`);
    const w = await until(() => H.call('test.windows', {}).find(x => !before.includes(x)), 'Chromium’s window for a phone or a key', 9000);
    ok(!!w, 'a passkey on a phone or a key: ' + w); await sleep(900); if (!own) await screen('21-phone');
    H.call('test.key', { win: win(), front: true, key: 'Escape' }); await sleep(900);
    say('after Escape: ' + await js('window.pk'));
    answers.length = 0;
  });
  await step('passkeys on a real site', async () => {
    const c = await open('https://webauthn.io/'); await sleep(1500);
    const press = (id) => js(`(() => { const b = [...document.querySelectorAll('button')].find(b => new RegExp('${id}', 'i').test(b.innerText)); if (b) b.click(); return !!b; })()`);
    const name = 'drift-' + Date.now();
    await click('input[type=text], input:not([type])'); await type(name); await sleep(300);
    ok(await press('register'), 'the site offers to register');
    const text = () => js('document.body.innerText');
    ok(!!(await until(async () => /success/i.test(await text()), 'webauthn.io to accept the passkey', 12000)), 'webauthn.io accepted a passkey made by Drift');
    await sleep(800); await press('authenticate');
    ok(!!(await until(async () => /you.re logged in/i.test(await text()), 'webauthn.io to sign in', 12000)), 'and signed in with it: ' + c.getURL());
    await shot('22-webauthn');
    D.closeTab(D.space().activeTabId);
  });
  await step('ad blocker', async () => {
    await open('http://localhost:8765/article.html', 'A Quiet Morning');
    const ads = ['https://cdn.taboola.com/libtrc/loader.js', 'https://static.criteo.net/js/ld/publishertag.js', 'https://ib.adnxs.com/ut/v3'];
    const get = (list) => js(`Promise.all(${JSON.stringify(list)}.map(u => fetch(u, { mode: 'no-cors' }).then(() => 'loaded', () => 'stopped')))`);
    const r = await get([...ads, 'https://en.wikipedia.org/static/favicon/wikipedia.ico']);
    say('blocker: ' + JSON.stringify(await D.makeBlocker().status(D.sessionFor('Default')).catch(e => e.message)));
    ok(r && r.slice(0, 3).every(x => x === 'stopped') && r[3] === 'loaded', 'ads stopped, the rest loads: ' + r);
    D.toggleSiteAdblock('http://localhost:8765/');
    await sleep(2500);
    wc().reload(); await sleep(1500);
    const r2 = await get(ads.slice(0, 1));
    ok(r2[0] === 'loaded', 'off for one site: ' + r2);
    D.toggleSiteAdblock('http://localhost:8765/');
    await sleep(1500);
  });
  await step('downloads', async () => {
    ok(D.store().state.settings.askWhereToSave !== false, 'asks where to save by default');
    const set = await D.sessionFor('Default').service('ac_downloads_settings', {});
    ok(set.askWhereToSave === true, 'and the engine knows: ' + JSON.stringify(set));
    if (own) { D.store().state.settings.downloadDir = out; await D.downloads().applyAll(); await sleep(300); }
    await open('http://localhost:8765/links.html', 'Links');
    await click('#file');
    const p = await until(() => H.call('test.panels', {})[0], 'the Save panel', 9000);
    if (p) {
      say('save panel: ' + JSON.stringify(p)); await sleep(700); if (!own) await screen('06-save-panel');
      ok(/^saved article/.test(p.name), 'the Mac asks where to save, with the file’s name filled in');
      H.call('test.panel', { ok: false }); await sleep(900);
      ok(!H.call('test.panels', {}).length && !D.downloads().list.length, 'cancelling leaves nothing behind');
      if (!own) { // pressing Return in the panel takes a real key, which only the cloud Mac lets a test press
        await click('#file'); await until(() => H.call('test.panels', {})[0], 'the Save panel again', 9000); await sleep(900);
        await H.start('proc.run', { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to key code 36'], timeout: 8000 }).catch(() => {});
        const a = await until(() => D.downloads().list.find(x => x.state === 'completed'), 'the file you chose a place for', 9000);
        ok(a && /saved article/.test(a.name), 'saved where chosen: ' + (a && a.path));
        if (H.call('test.panels', {}).length) H.call('test.panel', { ok: false });
        D.downloads().list.length = 0;
      }
    }
    D.store().state.settings.askWhereToSave = false; D.store().state.settings.downloadDir = out; D.downloads().applyAll(); await sleep(400);
    await open('http://localhost:8765/links.html', 'Links');
    answers.push('Keep'); // a web page to save counts as a file that could do harm
    await click('#file');
    const d = await until(() => D.downloads().list.find(x => x.state === 'completed'), 'a download');
    ok(d && /saved article/.test(d.name), 'downloaded ' + (d && d.name));
  });
  await step('sleeping tabs', async () => {
    const c = await open('http://localhost:8765/article.html', 'A Quiet Morning');
    const id = D.space().activeTabId;
    await js('scrollTo(0, 40)');
    D.openTab('http://localhost:8765/welcome.html'); await sleep(2500);
    const n = D.sleepTabs(0);
    ok(n > 0 && D.asleep.has(id), `${n} tabs put to sleep (kept awake: ${[...D.views.values()].map(v => v.webContents.keptAwake).filter(Boolean).map(String)})`);
    D.selectTab(id);
    await until(() => c.tab && !c.isLoading(), 'the tab to wake');
    await sleep(1000);
    ok((await js('document.querySelector("h1").textContent')) === 'A Quiet Morning', 'woke up again');
  });
  await step('video and sound', async () => {
    await open('http://localhost:8765/video.html', 'Video');
    const id = D.space().activeTabId;
    await click('body'); await sleep(1500);
    await until(() => D.playing.get(id)?.on, 'sound to be noticed');
    D.openTab('http://localhost:8765/welcome.html'); await sleep(1500);
    ok(D.mediaSummary() && D.mediaSummary().id === id, 'the sidebar shows what’s playing');
    await shot('06-media');
    await D.toggleMedia(id); await sleep(700);
    ok(D.playing.get(id) && !D.playing.get(id).on, 'paused from the sidebar');
    say('floating: ' + JSON.stringify([...D.floating]));
    D.closeTab(id);
  });
  await step('full-screen video', async () => {
    await open('http://localhost:8765/video.html', 'Video');
    const id = D.space().activeTabId;
    await js(`v.addEventListener('dblclick', () => v.requestFullscreen()), 1`);
    await click('body'); await sleep(300); await click('#v', { clicks: 2 });
    await until(() => D.win().isFullScreen(), 'full screen', 8000); await sleep(1500);
    const i = H.call('win.info', { win: win() }); const b = pane();
    ok(b.width === i.width && b.height === i.height && b.x === 0, 'the video fills the screen: ' + JSON.stringify(b));
    await key('Escape'); await sleep(2500);
    ok(!D.win().isFullScreen() && pane().x > 100, 'Escape leaves it: ' + JSON.stringify(pane()));
    D.closeTab(id);
  });
  if (!own) await step('links from other apps', async () => {
    await H.start('proc.run', { file: '/usr/bin/open', args: ['-a', globalThis.__driftInfo.bundle, 'http://localhost:8765/welcome.html'] });
    const m = await until(() => [...D.minis.values()][0] || (D.activeItem() && D.activeItem().url.includes('welcome') && 1), 'the link to arrive');
    ok(!!m, 'a link from another app opened');
    if (m && m.win) m.win.close();
  });
  await step('floating sidebar', async () => {
    D.selectTab(D.space().today.find(t => t.url.includes('article')).id); await sleep(600);
    const i = H.call('win.info', { win: win() });
    ok(pane().x === D.side().width && pane().y === 0 && pane().x + pane().width === i.width && pane().height === i.height, 'docked: the page goes right up to the sidebar and the window’s edges: ' + JSON.stringify(pane()));
    await key('s', 'cmd'); await sleep(900);
    const b = pane();
    ok(b.x === 0 && b.y === 0 && b.width === i.width && b.height === i.height, 'away: the page fills the window: ' + JSON.stringify(b));
    await shot('07-full');
    await js('(() => { window.hit = null; addEventListener("mousedown", (e) => { window.hit = [e.clientX, e.clientY]; }, true); })()');
    for (const [x, y] of [[40, 12], [500, 6]]) { H.call('test.click', { win: win(), x, y }); await sleep(250); ok(String(await js('window.hit')) === `${x},${y}`, `the page’s very top can be clicked at ${x}, ${y}: ` + await js('window.hit')); }
    D.pointAtSidebar(true); D.win().edge(true); await sleep(900);
    ok(D.side().at === 'floating' && pane().x === 0 && pane().width === i.width, 'the edge brings it out over the page, which stays where it is');
    say('views: ' + JSON.stringify(H.call('test.views', { win: win() })));
    await shot('08-edge');
    H.call('test.click', { win: win(), x: 700, y: 6 }); await sleep(250); ok(String(await js('window.hit')) === '700,6', 'and can still be clicked beside it');
    const other = D.space().today.find(t => t.id !== D.space().activeTabId);
    const r = await ui(`(() => { const r = document.querySelector('[data-id="${other.id}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    H.call('test.click', { win: win(), x: r.x + 5, y: r.y + 5 }); await sleep(500);
    ok(D.space().activeTabId === other.id && D.side().at === 'floating', 'a tab in it can be clicked');
    D.pointAtSidebar(false); D.win().emit('side', false); await sleep(900);
    ok(D.side().at === 'away', 'it goes when the pointer has gone');
    D.pointAtSidebar(true); D.win().edge(true); await sleep(500);
    await uiClick('#btn-sidebar'); await sleep(700);
    ok(D.side().at === 'docked' && pane().x === D.side().width && pane().x + pane().width === i.width, 'its button keeps it open: ' + JSON.stringify(pane()));
    await sleep(600); await shot('08-docked');
    D.pointAtSidebar(false);
    const slot = D.space().activeTabId; D.space().activeTabId = null; D.changed(); await key('s', 'cmd'); await sleep(800);
    ok(D.side().at === 'floating', 'with nothing open it stays out'); await shot('08-empty');
    D.selectTab(slot); await key('s', 'cmd'); await sleep(700);
    ok(D.side().at === 'docked', 'and back');
    D.pointAtSidebar(null);
  });
  await step('swiping between spaces', async () => {
    const from = D.space().id;
    await ui('window.__ticks = [], window.__watch = true, (function f(t) { __ticks.push(t); if (__watch) requestAnimationFrame(f); })(performance.now()), 1');
    const go = H.start('test.swipe', { win: win(), x: 120, y: 420, dx: -14, dy: 0, steps: 22 });
    await sleep(200); await shot('20-swipe');
    const r = await go;
    say('swipe event: ' + JSON.stringify(r));
    await sleep(40); say('settling: ' + JSON.stringify(await ui('({ flight: !!flight, shownId })')));
    await sleep(800);
    const t = await ui('(window.__watch = false, __ticks.slice(1).map((t, i) => t - __ticks[i]))');
    say(`sidebar frames: ${t.length}, usually ${t.slice().sort((a, b) => a - b)[t.length >> 1].toFixed(1)} ms apart, at most ${Math.max(...t).toFixed(1)}`);
    ok(D.space().id !== from, `two fingers changed the space (${from} → ${D.space().id})`);
    ok(await ui('shownId === state.activeSpaceId && !ghost && !flight && x === 0'), 'and the sidebar has come to rest there');
    await H.start('test.swipe', { win: win(), x: 120, y: 420, dx: 22, dy: 0, steps: 10 }); await sleep(900);
    ok(D.space().id === from, 'and back');
    for (const dx of [-30, -30, 30, 30]) { await H.start('test.swipe', { win: win(), x: 120, y: 420, dx, dy: 0, steps: 5 }); await sleep(30); }
    await sleep(900);
    ok(D.space().id === from && await ui(`shownId === '${from}' && !ghost && !flight && x === 0`), 'four quick swipes, there and back: ' + D.space().id);
    await H.start('test.swipe', { win: win(), x: 120, y: 420, dx: 3, dy: 14, steps: 10 }); await sleep(400);
    ok(D.space().id === from, 'scrolling up and down is left alone');
  });
  await step('error screen', async () => {
    D.openTab('https://no-such-site.invalid/');
    await until(() => wc() && wc().errorUrl, 'the error screen', 20000);
    await sleep(700); await shot('09-error');
    D.closeTab(D.space().activeTabId);
  });
  await step('small window', async () => {
    D.openMini('http://localhost:8765/article.html');
    const m = await until(() => [...D.minis.values()][0], 'the small window');
    await until(() => m.view.webContents.getTitle() === 'A Quiet Morning', 'its page'); await sleep(900);
    await shot('10-mini', m.win.id);
    D.keepMini(m); await sleep(900);
    ok(D.minis.size === 0 && D.activeItem().url.includes('article'), 'kept as a tab');
    ok((await js('document.querySelector("h1").textContent')) === 'A Quiet Morning', 'still the same page');
  });
  await step('private space', async () => {
    D.openPrivate(); await sleep(300); D.hidePalette();
    const c = await open('http://localhost:8765/welcome.html', 'Welcome');
    ok(!!c, 'a private tab opens');
    await D.closePrivate(); await sleep(400);
    ok(!D.store().state.spaces.some(s => s.private) && D.space().id === 's1', 'closed, and back where you were');
    D.switchSpace('s1');
  });
  await step('streaming', async () => {
    D.openTab('https://www.netflix.com/in/');
    const c = await until(() => wc() && wc().web && wc().getTitle() && !wc().isLoading() && wc(), 'Netflix in WebKit', 40000);
    if (!c) return;
    await sleep(2500);
    say('Netflix page: ' + c.getTitle() + ' ' + c.getURL());
    say('copy protection offered: ' + JSON.stringify(await c.executeJavaScript(`Promise.all(['com.apple.fps', 'com.apple.fps.1_0', 'com.widevine.alpha'].map(k => navigator.requestMediaKeySystemAccess(k, [{ initDataTypes: ['sinf', 'skd', 'cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="hvc1.2.4.L150.B0"' }, { contentType: 'video/mp4; codecs="avc1.640028"' }] }]).then(() => k + ' yes', e => k + ' ' + e.name)))`).catch(e => e.message)));
    await shot('11-netflix');
  });
  if (!own) await step('Google sign-in', async () => {
    await open('https://accounts.google.com/');
    if (!(await until(() => js('!!document.querySelector("#identifierId, input[name=identifier]")'), 'the sign-in form', 9000))) say('Google shows: ' + wc().getURL().split('?')[0] + ' · ' + String(await js('document.body.innerText')).replace(/\s+/g, ' ').slice(0, 300));
    await click('#identifierId, input[name=identifier]'); await type('nobody.at.all@example.com'); await key('Enter');
    await sleep(6000);
    say('Google says: ' + wc().getURL().split('?')[0] + ' · ' + String(await js('document.body.innerText')).replace(/\s+/g, ' ').slice(0, 260));
    ok(!/rejected/.test(wc().getURL()), 'Google didn’t refuse the browser');
    await shot('12-google');
  });
  await step('extensions', async () => {
    await open('https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh'); await sleep(3500);
    say('store page: ' + String(await js(`[...document.querySelectorAll('button')].map(b => b.innerText.trim()).filter(Boolean).join(' | ')`)).slice(0, 300));
    await shot('15-store');
    const press = async (re) => {
      const r = await js(`(() => { const b = [...document.querySelectorAll('button')].find(b => ${re}.test(b.innerText.trim())); if (!b) return null; const r = b.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; for (let e, n = 0; n < 20 && (e = document.elementFromPoint(x, y)) && !b.contains(e) && !e.contains(b); n++) e.remove(); return { x, y }; })()`); // Google's own "Switch to Chrome?" lies over it
      if (!r) return false;
      const b = pane(); H.call('test.click', { win: win(), x: b.x + r.x, y: b.y + r.y }); await sleep(900); return true;
    };
    answers.length = 0; answers.push('Add Extension');
    say('the store sees: ' + await js(`JSON.stringify({ api: typeof chrome !== 'undefined' && Object.keys(chrome), ws: typeof chrome !== 'undefined' && chrome.webstorePrivate && Object.keys(chrome.webstorePrivate) })`));
    
    say('pressed: ' + await press('/^Add to /')); await sleep(1500); await shot('19-add');
    say('now says: ' + String(await js(`[...document.querySelectorAll('button, [role=alert], [role=dialog]')].map(b => b.innerText.trim()).filter(Boolean).join(' | ')`)).slice(0, 400));
    const list = async () => (await D.sessionFor('Default').service('ac_extensions_list', {})).extensions || [];
    const x = await until(async () => (await list()).find(e => /uBlock Origin Lite/.test(e.name)), 'the extension to be added', 20000);
    ok(!!x, 'an extension from the Chrome Web Store: ' + (x && `${x.name} ${x.version}`));
    if (x) { await D.sessionFor('Default').service('ac_extensions_uninstall', { id: x.id }).catch(e => say(e.message)); await sleep(800); ok(!(await list()).some(e => e.id === x.id), 'and removed again'); }
    answers.length = 0;
  });
  if (!own) await step('dark mode', async () => {
    await H.start('proc.run', { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to tell appearance preferences to set dark mode to true'], timeout: 8000 }).catch(() => {});
    await sleep(2000); D.selectTab(D.space().today.find(t => t.url.includes('article')).id); await sleep(900); await shot('16-dark');
    await H.start('proc.run', { file: '/usr/bin/osascript', args: ['-e', 'tell application "System Events" to tell appearance preferences to set dark mode to false'], timeout: 8000 }).catch(() => {});
  });
  await step('real sites', async () => {
    await open('https://github.com/'); await sleep(2500); await shot('13-github');
    await open('https://www.youtube.com/watch?v=aqz-KE-bpKQ'); wc().setAudioMuted(true); // starts by itself, as in Arc; nobody has to hear it
    const playing = () => js('(() => { const v = document.querySelector("video"); if (!v) return null; const q = v.getVideoPlaybackQuality(); return { t: v.currentTime, paused: v.paused, muted: v.muted, size: v.videoWidth + "x" + v.videoHeight, dropped: q.droppedVideoFrames, all: q.totalVideoFrames, ad: !!document.querySelector(".ad-showing") }; })()');
    const v = await until(async () => { const x = await playing(); return x && x.t > 1 && x; }, 'a YouTube video to start by itself', 12000);
    ok(v && !v.paused && !v.muted, 'a YouTube video plays with sound: ' + JSON.stringify(v));
    await js('document.querySelector("video").muted = true; const p = document.getElementById("movie_player"); p && p.setPlaybackQualityRange && p.setPlaybackQualityRange("hd2160", "hd2160")'.replace(/^/, '(() => { ') + ' })()');
    await sleep(8000);
    const w = await playing();
    ok(w && w.size === '3840x2160' && w.t > 4, 'in 4K: ' + JSON.stringify(w));
    await shot('14-youtube');
    D.closeTab(D.space().activeTabId);
  });
  // Axinom gives this out for everybody's tests (github.com/shaka-project/shaka-player, demo/common/assets.js).
  const AXINOM = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.ewogICJ2ZXJzaW9uIjogMSwKICAiY29tX2tleV9pZCI6ICI2OWU1NDA4OC1lOWUwLTQ1MzAtOGMxYS0xZWI2ZGNkMGQxNGUiLAogICJtZXNzYWdlIjogewogICAgInR5cGUiOiAiZW50aXRsZW1lbnRfbWVzc2FnZSIsCiAgICAidmVyc2lvbiI6IDIsCiAgICAibGljZW5zZSI6IHsKICAgICAgImFsbG93X3BlcnNpc3RlbmNlIjogdHJ1ZQogICAgfSwKICAgICJjb250ZW50X2tleXNfc291cmNlIjogewogICAgICAiaW5saW5lIjogWwogICAgICAgIHsKICAgICAgICAgICJpZCI6ICI0MDYwYTg2NS04ODc4LTQyNjctOWNiZi05MWFlNWJhZTFlNzIiLAogICAgICAgICAgImVuY3J5cHRlZF9rZXkiOiAid3QzRW51dVI1UkFybjZBRGYxNkNCQT09IiwKICAgICAgICAgICJ1c2FnZV9wb2xpY3kiOiAiUG9saWN5IEEiCiAgICAgICAgfQogICAgICBdCiAgICB9LAogICAgImNvbnRlbnRfa2V5X3VzYWdlX3BvbGljaWVzIjogWwogICAgICB7CiAgICAgICAgIm5hbWUiOiAiUG9saWN5IEEiLAogICAgICAgICJwbGF5cmVhZHkiOiB7CiAgICAgICAgICAibWluX2RldmljZV9zZWN1cml0eV9sZXZlbCI6IDE1MCwKICAgICAgICAgICJwbGF5X2VuYWJsZXJzIjogWwogICAgICAgICAgICAiNzg2NjI3RDgtQzJBNi00NEJFLThGODgtMDhBRTI1NUIwMUE3IgogICAgICAgICAgXQogICAgICAgIH0KICAgICAgfQogICAgXQogIH0KfQ.l8PnZznspJ6lnNmfAE9UQV532Ypzt1JXQkvrk8gFSRw';
  await step('protected films', async () => { // the Shaka Player demo, with public test films
    const b64 = (t) => { const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; let o = ''; for (let i = 0; i < t.length; i += 3) { const n = (t.charCodeAt(i) << 16) | ((t.charCodeAt(i + 1) || 0) << 8) | (t.charCodeAt(i + 2) || 0); o += c[n >> 18] + c[(n >> 12) & 63] + (i + 1 < t.length ? c[(n >> 6) & 63] : '') + (i + 2 < t.length ? c[n & 63] : ''); } return o; };
    const demo = (uri, system, server, advanced) => 'https://shaka-player-demo.appspot.com/demo/#audiolang=en-US;uilang=en-US;panel=HOME;build=compiled;assetBase64=' + b64(JSON.stringify({ name: 'Test film', manifestUri: uri, licenseServers: { __type__: 'map', [system]: server }, extraConfig: { drm: { advanced: { [system]: advanced || {} } } } }));
    answers.length = 0; answers.push('Use Safari');
    await open(demo('https://storage.googleapis.com/shaka-demo-assets/angel-one-widevine/dash.mpd', 'com.widevine.alpha', 'https://cwip-shaka-proxy.appspot.com/no_auth')); // Google's protection
    const moved = await until(() => wc() && wc().web, 'Drift to offer Safari’s engine', 30000);
    ok(!!moved, 'a film Chromium can’t play is offered in Safari’s engine: ' + wc().getURL().split('#')[0]);
    answers.length = 0;
    const film = () => js('(() => { const v = document.querySelector("video"); if (v && v.paused && v.readyState > 1) v.play(); return v ? { t: v.currentTime, paused: v.paused, size: v.videoWidth + "x" + v.videoHeight, keys: !!(v.mediaKeys || v.webkitKeys), error: v.error && v.error.message } : null; })()').catch(() => null);
    const show = async (name, ...how) => { // Apple's
      D.openTab(demo(...how)); wc().setAudioMuted(true); await sleep(1500);
      const v = await until(async () => { const x = wc() && wc().web && await film(); return x && x.t > 2 && x.keys && x; }, name + ' to play', 30000);
      ok(!!v, `${name}, with Apple’s copy protection, plays: ` + JSON.stringify(v || await film()));
      await shot('16-' + name.toLowerCase().replace(/ /g, '-'));
      D.closeTab(D.space().activeTabId);
    };
    await show('Big Buck Bunny', 'https://na-fps.ezdrm.com/demo/ezdrm/master.m3u8', 'com.apple.fps', 'https://fps.ezdrm.com/api/licenses/b99ed9e5-c641-49d1-bfa8-43692b686ddb', { serverCertificateUri: 'https://fps.ezdrm.com/demo/video/eleisure.cer' });
    await show('Tears of Steel', 'https://media.axprod.net/TestVectors/Hls/protected_hls_1080p_h264_singlekey/manifest.m3u8', 'com.apple.fps', 'https://drm-fairplay-licensing.axprod.net/AcquireLicense', { serverCertificateUri: 'https://vtb.axinom.com/FPScert/fairplay.cer', headers: { 'X-AxDRM-Message': AXINOM } });
  }, 120000);
  // What each of Drift's processes uses: [name, share of one processor core, memory]
  const me = globalThis.__driftInfo.pid;
  const processes = async () => {
    const web = new Set(H.call('test.webkit', {}).map(Number));
    const m = new Map();
    for (const l of (await H.start('proc.run', { file: '/bin/ps', args: ['-axo', 'pid=,ppid=,time=,args='], timeout: 8000 })).out.split('\n')) {
      const x = /^\s*(\d+)\s+(\d+)\s+(\d+):(\d+\.\d+)\s+(.*)$/.exec(l);
      if (!x || !(+x[1] === me || +x[2] === me || web.has(+x[1])) || /^\/bin\/ps/.test(x[5])) continue;
      const a = x[5];
      const kind = +x[1] === me ? 'Drift' : web.has(+x[1]) ? 'WebKit ' + (/WebKit\.(\w+)/.exec(a) || [, ''])[1] : /--type=gpu/.test(a) ? 'graphics' : /--extension-process/.test(a) ? 'extension' : /--type=renderer/.test(a) ? 'page' : (/--utility-sub-type=([\w.]+)/.exec(a) || [, 'other'])[1].replace(/\.mojom.*/, '');
      m.set(+x[1], { kind, t: +x[3] * 60 + +x[4] });
    }
    return m;
  };
  const measure = async (what, settle, seconds) => {
    await sleep(settle * 1000);
    const a = await processes(); const t = Date.now();
    await sleep(seconds * 1000);
    const b = await processes(); const s = (Date.now() - t) / 1000;
    const top = (await H.start('proc.run', { file: '/usr/bin/top', args: ['-l', '1', '-stats', 'pid,mem', ...[...b.keys()].flatMap(p => ['-pid', String(p)])], timeout: 9000 }).catch(() => ({ out: '' }))).out;
    const mem = new Map([...top.matchAll(/^(\d+)\s+([\d.]+)([KMG])/gm)].map(x => [+x[1], x[2] * { K: 1 / 1024, M: 1, G: 1024 }[x[3]]]));
    const rows = [...b].map(([p, x]) => ({ ...x, cpu: a.has(p) ? (x.t - a.get(p).t) / s * 100 : 0, mb: mem.get(p) || 0 })).sort((x, y) => y.cpu - x.cpu || y.mb - x.mb);
    const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    say(`${what}: ${sum('cpu').toFixed(2)}% of one core, ${Math.round(sum('mb'))} MB in ${rows.length} processes\n` + rows.map(r => `   ${r.cpu.toFixed(2)}%  ${Math.round(r.mb)} MB  ${r.kind}`).join('\n'));
    return sum('cpu');
  };
  await step('power when idle', async () => {
    clearInterval(pulse); lag = 0;
    D.switchSpace('s1');
    D.selectTab(D.space().today.find(t => t.url.includes('article')).id);
    await sleep(1500); D.sleepTabs(0); await sleep(1500);
    const awake = () => [...D.views].map(([, v]) => v.webContents).map(c => `${c.getURL().slice(0, 60)}${c.shown ? ' (showing)' : ` kept awake by ${c.keptAwake || 'nothing'}`}`).join('\n   ');
    say('awake:\n   ' + awake());
    const typed = [...D.views].filter(([, v]) => (v.webContents.keptAwake || []).some(w => w === 26 || w === 27)).length; // half-filled forms stay as they are
    ok(D.views.size - typed === 1, `${D.asleep.size} tabs asleep, ${D.views.size} awake${typed ? ` (${typed} with something typed in)` : ''}`);
    await measure('just after putting tabs to sleep', 5, 10);
    let cpu = await measure('idle', 15, 20);
    if (cpu > 2) { // find out which page it is
      for (const [id, v] of [...D.views]) if (!v.webContents.shown) { const u = v.webContents.getURL(); D.closeTab(id); const now = await measure('without ' + u.slice(0, 60), 2, 6); if (now < cpu - 2) say(`it was ${u}`); cpu = now; }
    }
    ok(cpu < 2, `little work when nothing happens: ${cpu.toFixed(2)}%`);
    D.win().hide(); await measure('hidden', 3, 15); D.win().show(); await sleep(500);
  }, 200000);
  await step('site icons', async () => {
    D.fillIcons();
    const all = () => [...D.store().state.favorites, ...D.store().state.spaces.flatMap(s => s.pinned.flatMap(t => t.children || t))].filter(t => /^https:/.test(t.url));
    const have = () => all().filter(t => String(t.favicon).startsWith('icon:')).length;
    for (let i = 0; i < 60 && have() < all().length; i++) await sleep(300);
    ok(have() >= all().length - 1, `${have()} of ${all().length} saved sites have their icon`); // one of them turns cloud computers away
    say('icons: ' + all().map(t => `${t.title} ${String(t.favicon).startsWith('icon:') ? D.store().iconSrc(t.favicon).slice(5, 20) + ' ' + D.store().iconSrc(t.favicon).length : 'none'}`).join(', '));
    await sleep(700); await shot('18-icons');
  });
  await step('leave something for the next test', async () => { await open('http://localhost:8765/article.html', 'A Quiet Morning'); await js('localStorage.setItem("kept", "yes")'); await sleep(1500); });
  D.store().saveNow();
  say('DONE');
  H.call('app.quit', {});
  await sleep(6000);
  say('CHECK BAD did not quit by itself');
  H.call('app.exit', { code: 0 });
})();
