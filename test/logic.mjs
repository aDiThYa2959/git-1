// Drift's logic against a stand-in engine: spaces, tabs, sleep, previews, passwords, blocker…
import { startDrift } from './fake-host.mjs';
let failed = 0;
const ok = (v, what) => { if (v) return; failed++; console.log('  ✗ ' + what); };
const tab = (id, url, more = {}) => ({ id, type: 'tab', url, title: url, lastActive: Date.now(), ...more });
const base = () => ({
  spaces: [
    { id: 's1', name: 'Personal', icon: '🏠', color: '#8a7be0', profile: 'Default', pinned: [tab('p1', 'https://mail.example.com/', { homeUrl: 'https://mail.example.com/' })], today: [tab('t1', 'https://one.example.com/'), tab('t2', 'https://two.example.com/')], activeTabId: 't1' },
    { id: 's2', name: 'Work', icon: '💼', color: '#e07b8a', profile: 'Work', pinned: [], today: [tab('w1', 'https://work.example.com/')], activeTabId: 'w1' },
  ],
  activeSpaceId: 's1', favorites: [tab('f1', 'https://fav.example.com/')], archive: [], settings: { adblock: true, sidebarVisible: true, sidebarFloats: true }, movedIn: 1,
});
const tests = {
  async 'opens the last tab of the space'(D) {
    const t = [...D.tabs.values()].filter(x => !x.url.startsWith('chrome-extension'));
    ok(t.length === 1 && t[0].url === 'https://one.example.com/', 'only the visible tab is loaded: ' + t.map(x => x.url));
    ok(t[0] && t[0].shown, 'and it is shown');
    const w = [...D.windows.values()][0];
    ok(w.visible && w.order.length === 1, 'the window is up with one page');
    const p = D.views.get(w.order[0]);
    ok(p.frame.join() === '260,0,1100,860' && !p.radius, 'page is beside the sidebar and reaches the window’s edges: ' + p.frame + ' r' + p.radius);
    ok(D.t.store().find('t1').item.title === 'Title of one.example.com', 'title arrived');
  },
  async 'tabs, spaces and profiles'(D) {
    D.act({ type: 'select', id: 't2' });
    await D.wait(() => D.t.attached.has('t2') && !D.t.attached.has('t1'));
    const [a, b] = ['t1', 't2'].map(i => D.t.views.get(i).webContents.tab);
    ok(D.tabs.get(b).shown && !D.tabs.get(a).shown, 'the old page is told it is hidden');
    D.act({ type: 'switch-space', id: 's2' });
    await D.wait(() => D.t.attached.has('w1') && D.t.views.get('w1').webContents.tab);
    ok(D.tabs.get(D.t.views.get('w1').webContents.tab).profile !== D.tabs.get(b).profile, 'the other space uses its own profile');
    D.t.runCommand('new-tab');
    await D.settle();
    ok(D.views.get(D.t.palette().view).sent.some(m => m.channel === 'palette:open'), 'command bar opened');
    const n = D.t.store().state.spaces[1].today.length;
    D.t.paletteSubmit({ mode: 'new', result: { kind: 'url', url: 'https://new.example.com/' } });
    ok(D.t.store().state.spaces[1].today.length === n + 1 && D.t.store().state.spaces[1].today[0].url === 'https://new.example.com/', 'new tab on top');
    await D.settle();
    D.t.runCommand('close-tab');
    ok(D.t.store().state.spaces[1].today.length === n && D.t.store().state.archive[0].url === 'https://new.example.com/', 'closed tab is in the archive');
  },
  async 'closing the only open page of a profile'(D) {
    D.t.store().state.spaces[1].today.push(tab('w2', 'https://second.example.com/'));
    D.act({ type: 'switch-space', id: 's2' });
    await D.wait(() => D.t.views.get('w1').webContents.tab);
    await D.settle();
    const before = D.refused || 0;
    D.t.runCommand('close-tab');
    ok(D.t.activeItem().id === 'w2' && D.refused === before + 1, 'the engine takes no new tab at that moment');
    await D.wait(() => D.t.views.get('w2').webContents.tab);
    await D.wait(() => D.t.views.get('w2').webContents.getTitle() === 'Title of second.example.com');
    await D.wait(() => D.tabs.get(D.t.views.get('w2').webContents.tab).shown); // and it's on screen
  },
  async 'a profile that will not load'(D) {
    D.broken = 'drift-work';
    D.act({ type: 'switch-space', id: 's2' });
    await D.wait(() => D.t.views.get('w1') && D.t.views.get('w1').webContents.errorUrl);
    ok(D.t.views.get('w1').webContents.errorUrl.includes('work.example.com'), 'the error screen names the page');
    D.broken = '';
    D.t.views.get('w1').webContents.loadURL('https://work.example.com/').catch(() => {});
    await D.wait(() => D.t.views.get('w1').webContents.tab);
    D.errors.length = 0;
  },
  async 'links that open tabs'(D) {
    const from = D.t.views.get('t1').webContents.tab;
    const page = (url, disposition) => { const t = D.newTab('', 1, 1); t.url = url; t.title = 'Opened'; D.engineEvent('tabInserted', { window: 1, tab: t.id, opener: from, disposition }); return t; };
    const bg = page('https://bg.example.com/', 'background_tab');
    await D.settle();
    const today = () => D.t.store().state.spaces[0].today;
    ok(today()[0].url === 'https://bg.example.com/' && D.t.activeItem().id === 't1', '⌘-click opens behind');
    ok(D.t.views.get(today()[0].id).webContents.tab === bg.id, 'and is the very page the engine made');
    page('https://fg.example.com/', 'foreground_tab');
    await D.wait(() => D.t.activeItem().url === 'https://fg.example.com/');
    D.act({ type: 'select', id: 't1' });
    await D.settle();
    page('https://peek.example.com/', 'window');
    await D.wait(() => D.t.preview());
    ok(D.t.preview().tab.url === 'https://peek.example.com/' && today().length === 4, '⇧-click previews');
    const id = D.t.preview().id;
    D.t.keepPreview();
    await D.wait(() => D.t.activeItem().id === id);
    ok(today().length === 5, 'kept as a tab');
    const pop = page('https://signin.example.com/', 'popup');
    await D.settle();
    ok(pop.popup && today().length === 5, 'sign-in windows stay windows');
  },
  async 'sleep keeps the page and wakes it'(D) {
    D.act({ type: 'select', id: 't2' });
    await D.wait(() => D.t.attached.has('t2'));
    const t = D.t.views.get('t1').webContents.tab;
    D.holds.add(t);
    ok(D.t.sleepTabs(0) === 0 && D.t.views.has('t1'), 'not while something would be lost');
    D.holds.delete(t);
    ok(D.t.sleepTabs(0) === 1 && !D.t.views.has('t1') && D.t.asleep.has('t1') && D.tabs.get(t).discarded, 'asleep');
    D.act({ type: 'select', id: 't1' });
    await D.wait(() => D.t.attached.has('t1'));
    ok(D.t.views.get('t1').webContents.tab === t && !D.tabs.get(t).discarded && D.tabs.get(t).shown, 'the same page woke up');
    D.act({ type: 'select', id: 't2' });
    await D.settle();
    D.t.sleepTabs(0);
    D.t.closeTab('t1');
    ok(!D.tabs.has(t) && !D.t.asleep.has('t1'), 'closing a sleeping tab frees it');
    // YouTube and the like listen for being closed; only a page that would really stop you stays awake
    const w = D.t.views.get('t2').webContents.tab;
    D.t.openTab('https://other.example.com/');
    await D.wait(() => !D.t.attached.has('t2'));
    D.listens.set(w, true);
    D.t.sleepTabs(0);
    await D.settle();
    ok(D.t.views.has('t2') && !D.tabs.get(w).discarded, 'unsaved changes keep it awake');
    D.listens.set(w, false);
    D.t.sleepTabs(0);
    await D.wait(() => D.t.asleep.has('t2'));
    ok(D.tabs.get(w).discarded && !D.t.views.has('t2'), 'otherwise it sleeps');
    D.act({ type: 'select', id: 't2' });
    await D.wait(() => D.t.attached.has('t2'));
    ok(!D.tabs.get(w).discarded, 'and wakes');
  },
  async 'ad blocker'(D) {
    await D.wait(() => D.uboList && D.uboList.saved);
    ok(D.uboList.lines.includes('netflix.com') && D.uboList.lines.includes('about-scheme'), 'streaming sites are left alone');
    ok(![...D.tabs.values()].some(x => x.url.startsWith('chrome-extension')), 'its page is closed again');
    const started = () => D.blockerStarts;
    await D.t.loginStore().refresh();
    await D.settle();
    ok(started() === 1, 'it only runs where there are pages: ' + started());
    D.act({ type: 'switch-space', id: 's2' });
    await D.wait(() => D.t.views.get('w1') && D.t.views.get('w1').webContents.tab);
    ok(started() === 2, 'and is there before a profile’s first page: ' + started());
    D.act({ type: 'switch-space', id: 's1' });
    await D.settle();
    D.t.toggleSiteAdblock('https://news.example.org/x');
    await D.wait(() => D.uboList.lines.includes('example.org'));
    D.t.runCommand('toggle-adblock');
    await D.wait(() => D.uboList.lines.some(l => l.includes('drift-blocking-off')));
    D.t.runCommand('toggle-adblock');
    await D.wait(() => !D.uboList.lines.some(l => l.includes('drift-blocking-off')));
  },
  async 'streaming sites use Safari’s engine'(D) {
    D.t.openTab('https://www.netflix.com/browse');
    const id = D.t.activeItem().id;
    await D.wait(() => D.views.get(D.t.views.get(id).view)?.web?.url === 'https://www.netflix.com/browse');
    await D.settle();
    ok(!D.t.views.get(id).webContents.tab, 'no Chromium tab for it');
    ok(D.t.store().find(id).item.title.startsWith('Safari:'), 'title arrived');
    const wc = D.t.views.get(id).webContents;
    D.t.runCommand('theater');
    await D.wait(() => wc.tab);
    ok(!D.views.get(wc.page).web, 'switched to Chromium');
    D.t.runCommand('theater');
    await D.wait(() => D.views.get(wc.page).web);
    ok(!wc.tab, 'and back');
    const one = D.t.views.get('t1').webContents; // a link from an ordinary page
    D.engineEvent('url', { tab: one.tab, url: 'https://www.primevideo.com/' });
    await D.wait(() => one.web);
    // a file from a page in Safari's engine: the same settings, the same list
    const how = D.ask('whereToSave', { page: one.page });
    ok(how.ask === true && /Downloads$/.test(how.folder), 'asks where to save: ' + JSON.stringify(how));
    const file = (state, more) => D.tell('web', { page: one.page, name: 'download', about: { id: 'web1', url: 'https://www.primevideo.com/terms.pdf', filename: 'terms.pdf', startTime: Date.now(), state, received: 5, total: 5, ...more } });
    file('downloading', { path: D.dir + '/Downloads/terms.pdf' });
    file('finished', { path: D.dir + '/Downloads/terms.pdf' });
    ok(D.t.downloads().get('web1').state === 'completed' && D.toasts.includes('Downloaded terms.pdf'), 'in the list of downloads');
  },
  async 'a player that needs Safari’s engine'(D) {
    const wc = D.t.views.get('t1').webContents;
    const site = (url) => { D.engineEvent('url', { tab: wc.tab, url }); D.tabs.get(wc.tab).url = url; };
    const denied = () => D.engineEvent('pageMessage', { tab: wc.tab, kind: 'drift-protected', json: '{}', frame: 'F', main: true, origin: 'https://course.example.org' });
    site('https://learn.course.example.org/lesson/1');
    D.dialogs.push('Not Now');
    denied(); await D.settle(); denied(); await D.settle();
    ok(D.asked.filter(a => /Safari/.test(a.message)).length === 1 && wc.tab, 'asked once, and it stays when you say so');
    site('https://films.example.net/watch');
    D.dialogs.push('Use Safari');
    denied();
    await D.wait(() => wc.web && D.views.get(wc.page).web?.url === 'https://films.example.net/watch');
    ok(D.t.store().state.settings.safariEngineOn.join() === 'example.net', 'and remembered for the site');
  },
  async 'errors, retry'(D) {
    D.fail = (u) => u.includes('nowhere');
    D.t.openTab('https://nowhere.example/');
    const id = D.t.activeItem().id;
    const wc = await D.wait(() => D.t.views.get(id)?.webContents);
    await D.wait(() => D.views.get(wc.page).cover);
    ok(wc.getURL().includes('/error.html') && D.t.activeItem().url === 'https://nowhere.example/', 'Drift’s own screen, address kept: ' + D.t.activeItem().url);
    D.fail = null;
    D.tell('cover.go', { page: wc.page, url: 'https://nowhere.example/' });
    await D.wait(() => !D.views.get(wc.page).cover && D.t.activeItem().title.startsWith('Title of nowhere'));
  },
  async 'passwords'(D) {
    D.passwords.push({ origin: 'https://one.example.com', username: 'me', password: 's3cret' });
    D.dialogs.push('Save');
    D.engineEvent('passwordPrompt', { tab: D.t.views.get('t1').webContents.tab, prompt: { state: 'save', origin: 'https://one.example.com/', username: 'me' } });
    await D.wait(() => D.passwordAnswer);
    ok(D.passwordAnswer.action === 'save' && D.asked[0].message === 'Save your password for one.example.com?', 'asked and saved');
    await D.wait(() => D.t.loginStore().list().length === 1);
    const r = await D.query('palette:query', 'passwords: ', D.t.palette().view);
    ok(r.length === 1 && r[0].kind === 'password', 'listed in the command bar');
    D.t.paletteSubmit({ result: r[0] });
    await D.wait(() => D.clipboard === 's3cret');
  },
  async 'passkeys'(D) {
    const wc = D.t.views.get('t1').webContents;
    const say = (op, req, origin = 'https://one.example.com') => { const id = op + Math.random(); D.engineEvent('pageMessage', { tab: wc.tab, kind: 'drift-passkey', json: JSON.stringify({ id, op, req }), frame: 'F', main: true, origin }); return D.wait(() => (D.tabs.get(wc.tab).answers || []).find(a => a.data.id === id)).then(a => a.data.value); };
    D.t.setVerify(async () => 'verified');
    await D.settle();
    const made = await say('create', { rpId: 'example.com', rpName: 'X', challenge: 'AAAA', user: { id: 'AQID', name: 'me', displayName: 'Me' }, algs: [-7] });
    ok(made.ok && made.ok.attestationObject, 'made: ' + JSON.stringify(made).slice(0, 120));
    const got = await say('get', { rpId: 'example.com', challenge: 'BBBB', allow: [] });
    ok(got.ok && got.ok.id === made.ok.id && got.ok.signature, 'signs in');
    const bad = await say('get', { rpId: 'example.com', challenge: 'BBBB', allow: [] }, 'https://evil.test');
    ok(bad.error === 'SecurityError', 'another site can’t use it');
    // A sign-in window of its own isn't one of Drift's tabs.
    const pop = D.newTab('https://login.example.com/', 1, 1); pop.url = 'https://login.example.com/'; pop.popup = true;
    const ask = (op, req, origin = 'https://login.example.com') => { const id = op + Math.random(); D.engineEvent('pageMessage', { tab: pop.id, kind: 'drift-passkey', json: JSON.stringify({ id, op, req }), frame: 'F', main: true, origin }); return D.wait(() => (pop.answers || []).find(a => a.data.id === id)).then(a => a.data.value); };
    ok((await ask('get', { rpId: 'example.com', challenge: 'BBBB', allow: [] })).ok, 'works in a sign-in window too');
    ok((await ask('known', {})).ok === true, 'which hears that there is one to offer');
    const soon = ask('offer', { requestId: 'q', rpId: 'example.com', challenge: 'BBBB', allow: [] });
    await D.wait(() => D.toasts.some(t => /Sign in to example.com as me/.test(t)));
    D.tell('win', { win: [...D.windows.values()][0].id, name: 'notice' });
    ok((await soon).ok, 'and signs in from the offer');
    ok((await ask('offer', { rpId: 'other.test', challenge: 'BBBB', allow: [] }, 'https://other.test')).wait, 'a site without one just waits');
    D.dialogs.push('Use a Phone');
    ok((await ask('get', { rpId: 'login.example.com', challenge: 'BBBB', allow: [] })).native, 'one on a phone goes to Chromium');
  },
  async 'downloads'(D) {
    ok(D.downloadSettings && D.downloadSettings.askWhereToSave === true, 'the engine is told to ask');
    const say = (d) => D.tell('service', { topic: 'downloads.changed', json: JSON.stringify({ profile: 'Default', download: { id: 'd1', url: 'https://x.example/a.zip', filename: 'a.zip', startTime: Date.now(), ...d } }) });
    say({ state: 'downloading', received: 10, total: 100 });
    ok(D.t.downloads().summary().active === 1, 'in the list');
    say({ state: 'finished', received: 100, total: 100, path: D.dir + '/Downloads/a.zip' });
    ok(D.t.downloads().get('d1').state === 'completed' && D.toasts.some(t => /a\.zip/.test(t)), 'done: ' + D.toasts);
  },
  async 'permissions'(D) {
    D.dialogs.push('Allow');
    D.engineEvent('permissionRequest', { tab: D.t.views.get('t1').webContents.tab, request: { id: 'q1', origin: 'https://one.example.com/', permissions: ['camera', 'microphone'] } });
    await D.wait(() => D.engineCalls.some(c => c.op === 'resolvePermission'));
    const c = D.engineCalls.find(x => x.op === 'resolvePermission');
    ok(!D.notify, 'macOS isn’t asked about notifications yet');
    D.dialogs.push('Allow');
    D.engineEvent('permissionRequest', { tab: D.t.views.get('t1').webContents.tab, request: { id: 'q2', origin: 'https://one.example.com/', permissions: ['notifications'] } });
    await D.wait(() => D.notify);
    ok(c.result === 'allow' && c.remember && D.asked[0].message === 'one.example.com wants to use your camera and microphone', D.asked[0].message);
  },
  async 'the sidebar floats over the page'(D) {
    const w = [...D.windows.values()][0];
    const page = () => D.views.get(D.t.views.get('t1').webContents.view).frame.join();
    ok(w.side.at === 'docked' && !w.edge, 'docked, as it was left');
    D.t.runCommand('toggle-sidebar');
    ok(page() === '0,0,1360,860' && w.side.at === 'away' && w.side.pages === 260 && w.side.animate && w.edge, 'away: the page fills the window: ' + page() + JSON.stringify(w.side));
    const states = () => D.views.get(w.ui).sent.filter(m => m.channel === 'state').length;
    await D.settle();
    const n = states();
    D.t.store().find('t1').item.customTitle = 'Renamed';
    D.t.changed();
    await D.settle();
    ok(states() === n, 'nothing is drawn while nobody can see it');
    D.cursor = { x: w.x + 1, y: 300 };
    D.tell('win', { win: w.id, name: 'edge', inside: true });
    ok(states() === n + 1, 'it catches up as soon as the pointer is at the edge');
    await D.wait(() => w.side.at === 'floating');
    ok(page() === '0,0,1360,860', 'and comes out over the page, which stays as it is');
    D.tell('win', { win: w.id, name: 'side', inside: true });
    D.tell('win', { win: w.id, name: 'side', inside: false });
    await D.settle(300);
    ok(w.side.at === 'floating', 'it stays while the pointer is still on it');
    D.cursor = { x: 900, y: 300 }; D.busyMouse = true;
    D.tell('win', { win: w.id, name: 'side', inside: false });
    await D.settle(300);
    ok(w.side.at === 'floating', 'or a menu of its own is open');
    D.busyMouse = false;
    await D.wait(() => w.side.at === 'away');
    D.tell('win', { win: w.id, name: 'edge', inside: true });
    D.tell('win', { win: w.id, name: 'edge', inside: false });
    await D.settle(120);
    ok(w.side.at === 'away', 'passing by the edge does nothing');
    D.tell('win', { win: w.id, name: 'edge', inside: true });
    await D.wait(() => w.side.at === 'floating');
    D.t.runCommand('toggle-sidebar');
    ok(w.side.at === 'docked' && w.side.pages === -260 && page() === '260,0,1360,860', 'kept open: the page moves aside: ' + page());
    await D.wait(() => page() === '260,0,1100,860'); // and only then gets its new size
    D.act({ type: 'sidebar-width', width: 300, live: true });
    ok(page() === '300,0,1360,860' && w.side.width === 300, 'its edge can be dragged');
    D.act({ type: 'sidebar-width', width: 310 });
    ok(page() === '310,0,1050,860', 'and let go');
    D.act({ type: 'split-with', id: 't2' });
    await D.wait(() => D.t.attached.has('t2'));
    ok(D.views.get(D.t.views.get('t2').webContents.view).frame.join() === '835,0,525,860' && page() === '310,0,524,860', 'two pages, a hairline between');
  },
  async 'a space with nothing open'(D) {
    const w = [...D.windows.values()][0];
    D.t.runCommand('toggle-sidebar');
    ok(w.side.at === 'away' && !w.empty.on, 'away over a page');
    D.t.store().state.spaces[1].activeTabId = null;
    D.act({ type: 'switch-space', id: 's2' });
    await D.wait(() => w.empty.on && w.side.at === 'floating');
    ok(/Nothing open/.test(w.empty.title) && w.empty.width === 1360, 'the sidebar stays out, with a word in the page’s place');
    D.tell('win', { win: w.id, name: 'empty' });
    ok(D.views.get(D.t.palette().view).sent.some(m => m.channel === 'palette:open'), 'a click there opens the command bar');
    ok(D.views.get(D.t.palette().view).level > D.views.get(w.order[0]).level || w.order.length === 1, 'on top of everything');
    D.t.hidePalette();
    D.act({ type: 'select', id: 'w1' });
    await D.wait(() => w.side.at === 'away' && !w.empty.on);
  },
  async 'moving from a version with a docked sidebar'(D) {
    const w = [...D.windows.values()][0];
    ok(D.t.store().state.settings.sidebarFloats && !(w.side && w.side.at === 'docked'), 'it floats now');
    await D.wait(() => D.toasts.some(t => /left edge/.test(t)) && w.side.at === 'floating');
  },
  async 'window and shortcuts'(D) {
    const cmd = 1 << 20;
    ok(D.ask('reservedKey', { event: { key: 't', unshiftedKey: 't', modifiers: cmd } }) === true, '⌘T is Drift’s');
    ok(D.ask('reservedKey', { event: { key: 'f', unshiftedKey: 'f', modifiers: cmd } }) === false, '⌘F is offered to the page first');
    const item = (l, re) => l.flatMap(i => [i, ...(i.submenu ? item(i.submenu, re) : [])]).filter(i => re.test(i.label));
    const [m] = item(D.bar, /^New Tab$/);
    ok(m && m.accelerator === 'CmdOrCtrl+T', 'menu bar has it');
    D.tell('menu', { id: m.id });
    await D.wait(() => D.views.get(D.t.palette().view).sent.some(x => x.channel === 'palette:open'));
    D.t.hidePalette();
    D.t.runCommand('split');
    await D.settle();
  },
  async 'small window'(D) {
    D.t.store().state.settings.smallWindow = true;
    D.engineEvent('openUrls', { urls: ['https://from-another-app.example/'] });
    await D.wait(() => D.t.minis.size === 1);
    const m = [...D.t.minis.values()][0];
    await D.wait(() => m.view.webContents.tab && D.windows.get(m.win.id).visible);
    ok(D.tabs.get(m.view.webContents.tab).window === D.windows.get(m.win.id).engine, 'its page is in the small window');
    const t = m.view.webContents.tab;
    D.t.keepMini(m);
    await D.wait(() => D.t.minis.size === 0 && D.t.activeItem().url === 'https://from-another-app.example/');
    await D.settle();
    ok(D.windows.size === 1 && D.tabs.get(t).window === [...D.windows.values()][0].engine && D.tabs.get(t).shown, 'kept in the main window, same page');
  },
  async 'private space'(D) {
    D.t.openPrivate();
    await D.settle();
    D.t.paletteSubmit({ mode: 'new', result: { kind: 'url', url: 'https://secret.example/' } });
    await D.wait(() => { const v = D.t.views.get(D.t.activeItem()?.id); return v && v.webContents.tab; });
    await D.settle();
    D.t.store().saveNow();
    const fs = await import('node:fs');
    ok(!fs.readFileSync(D.userData + '/state.json', 'utf8').includes('secret.example'), 'nothing written');
    await D.t.closePrivate();
    ok(D.cleared && !D.t.store().state.spaces.some(s => s.private), 'and its data is cleared');
  },
};
const separate = {
  async 'brings sign-ins from an earlier Drift and from Arc'() {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); const { execFileSync } = await import('node:child_process');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-move-'));
    const drift = path.join(home, 'Library', 'Application Support', 'Drift');
    fs.mkdirSync(drift, { recursive: true });
    fs.writeFileSync(path.join(drift, 'state.json'), JSON.stringify(base()));
    execFileSync('node', ['--no-warnings', new URL('./old-data.mjs', import.meta.url).pathname, drift, path.join(home, 'arc')]);
    const D = startDrift({ home, env: { DRIFT_TEST_ARC_DIR: path.join(home, 'arc'), DRIFT_TEST_ARC_KEYCHAIN_PASSWORD: 'arc-test' }, dialogs: ['Bring', 'OK'] });
    await D.wait(() => D.t.viewsEnabled(), 9000);
    ok(D.cookies.filter(c => c.name === 'both').length === 2 && D.cookies.every(c => c.created > 1e12 && c.expires > Date.now()), 'cookies with their dates, for the engine to compare: ' + JSON.stringify(D.cookies[0]));
    ok(D.cookies.find(c => c.name === 'work_arc') && D.cookies.find(c => c.name === 'secret').httpOnly, 'every profile, protected ones marked');
    ok(D.passwords.length === 3 && D.passwords.find(p => p.username === 'me').password === 'pässword ✓', 'passwords: ' + D.passwords.map(p => p.username));
    ok(D.asked.length === 2 && D.t.store().state.movedIn > 1, 'asked once: ' + D.asked[1].detail.replace(/\n/g, ' | '));
    return D;
  },
};
tests['moving from a version with a docked sidebar'].state = () => { const s = base(); delete s.settings.sidebarFloats; return s; };
const only = process.argv[2];
for (const [name, fn] of Object.entries(separate)) {
  if (only && !name.includes(only)) continue;
  const before = failed;
  let D;
  try { D = await fn(); } catch (e) { failed++; console.log('  ✗ ' + e.message); }
  if (D) { const errors = D.errors.filter(e => !/offline/.test(e)); if (errors.length) { failed++; console.log('  ✗ errors: ' + errors.slice(0, 4).join('\n      ').slice(0, 1500)); } D.stop(); }
  console.log(`${failed === before ? '✓' : '✗'} ${name}`);
}
for (const [name, fn] of Object.entries(tests)) {
  if (only && !name.includes(only)) continue;
  const D = startDrift({ state: (fn.state || base)() });
  const before = failed;
  try { await D.wait(() => D.t.viewsEnabled(), 6000); await D.wait(() => D.t.attached.has('t1') && !D.tabs.get(D.t.views.get('t1').webContents.tab).loading); await fn(D); } catch (e) { failed++; console.log('  ✗ ' + e.message); }
  const errors = D.errors.filter(e => !/offline/.test(e));
  if (errors.length) { failed++; console.log('  ✗ errors: ' + errors.slice(0, 4).join('\n      ').slice(0, 1500)); }
  D.stop();
  console.log(`${failed === before ? '✓' : '✗'} ${name}`);
}
console.log(failed ? `${failed} PROBLEMS` : 'NO PROBLEMS');
process.exit(failed ? 1 : 0);
