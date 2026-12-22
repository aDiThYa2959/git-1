// "Does this copy of Drift work?" Run by install.sh and update.sh in a throwaway folder, before the
// copy is put in place: the engine has to start, open a page and run a script in it.
(async () => {
  const H = globalThis.__driftHost;
  const D = globalThis.__driftTest;
  const stop = (code, why) => { H.call('log', { level: 'check', text: why }); H.call('app.exit', { code }); };
  setTimeout(() => stop(1, 'nothing happened for 60 seconds'), 60000);
  try {
    while (!D.viewsEnabled()) await new Promise(r => setTimeout(r, 100));
    D.openTab('data:text/html,<title>ready</title><p>Drift');
    for (;;) {
      const wc = D.activeWC();
      const v = wc && wc.tab ? await wc.executeJavaScript('document.title + (6 * 7)').catch(() => null) : null;
      if (v === 'ready42') return stop(0, 'works');
      await new Promise(r => setTimeout(r, 200));
    }
  } catch (e) { stop(1, String(e && e.message)); }
})();
