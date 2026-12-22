'use strict';
// Downloads. The engine does the downloading and, by default, asks where to save every file.
// This keeps Drift's list of them for the sidebar and the command bar.
const path = require('path');
const fs = require('fs');

const isDir = (p) => { try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; } };

function formatBytes(n) {
  if (!n || n < 0) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
const STATES = { complete: 'completed', completed: 'completed', cancelled: 'cancelled', canceled: 'cancelled', interrupted: 'interrupted', in_progress: 'progressing', inProgress: 'progressing' };

function createDownloads({ app, settings, save, toast, changed, sessions, keep }) {
  const list = []; // newest first: { id, name, url, path, state, received, total, started, session }

  function folders() {
    const s = settings();
    const fixed = isDir(s.downloadDir) ? s.downloadDir : app.getPath('downloads');
    const last = isDir(s.lastDownloadDir) ? s.lastDownloadDir : fixed;
    return { fixed, last };
  }
  // Tells the engine how you want downloads saved. When it asks, it starts in the folder used last.
  function apply(session) {
    if (session.isPrivate) return Promise.resolve(); // goes by the ordinary profile's settings
    const ask = settings().askWhereToSave !== false;
    const { fixed, last } = folders();
    return session.service('ac_downloads_set_settings', { askWhereToSave: ask, folder: ask ? last : fixed }).catch((e) => console.error('downloads', e));
  }

  // One download, as the engine reports it.
  function note(session, x) {
    let d = list.find(e => e.id === x.id);
    const state = STATES[x.state] || (x.error ? 'interrupted' : 'progressing');
    if (!d) {
      if (state === 'completed' && Date.now() - (x.startTime || 0) > 60e3) return; // from an earlier session
      d = { id: x.id, name: x.filename || 'download', url: x.url, path: '', state: 'progressing', received: 0, total: 0, started: x.startTime || Date.now(), session, told: false };
      list.unshift(d);
      if (list.length > 100) list.length = 100;
    }
    const was = d.state;
    Object.assign(d, { state, received: x.received || 0, total: x.total > 0 ? x.total : 0, dangerous: !!x.dangerous });
    if (x.url) d.url = x.url;
    if (x.path && path.isAbsolute(x.path) && !/\.crdownload$/.test(x.path)) { d.path = x.path; d.name = path.basename(x.path); }
    // When it doesn't ask where to save, the engine holds back files that could do harm (a program from
    // a site you've never been to, or anything sent without encryption) until you say so.
    if (d.dangerous && state === 'progressing') {
      if (!d.asked) {
        d.asked = 1;
        keep(d).then((yes) => { d.kept = yes ? 1 : 0; return command(d.id, yes ? 'keep' : 'cancel'); }).catch(() => {});
      } else if (d.kept && d.kept < 3) { d.kept++; command(d.id, 'keep').catch(() => {}); } // for both reasons
    }
    if (!d.told && d.path && state === 'progressing') { d.told = true; toast(`Downloading ${d.name}…`); }
    if (state === 'completed' && was !== 'completed') {
      d.received = d.received || d.total;
      settings().lastDownloadDir = path.dirname(d.path);
      save();
      apply(session);
      toast(`Downloaded ${d.name}`, { type: 'show-file', path: d.path });
    } else if (state === 'cancelled' && !d.path) list.splice(list.indexOf(d), 1); // you closed the Save dialog
    else if (state === 'interrupted' && was !== 'interrupted') toast(`Download failed: ${d.name}`);
    changed();
  }

  function summary() {
    const active = list.filter(d => d.state === 'progressing');
    const total = active.reduce((a, d) => a + (d.total || 0), 0);
    const got = active.reduce((a, d) => a + (d.received || 0), 0);
    return { count: list.length, active: active.length, progress: total > 0 ? Math.min(1, got / total) : null };
  }

  function describe(d) {
    if (d.state === 'completed') return `${formatBytes(d.received || d.total)} · ${path.basename(path.dirname(d.path))}`;
    if (d.state === 'cancelled') return 'Cancelled';
    if (d.state === 'interrupted') return 'Interrupted, press Enter to try again';
    if (!d.path) return 'Choosing where to save…';
    const pct = d.total ? `${Math.floor((d.received / d.total) * 100)}% · ` : '';
    return `${pct}${formatBytes(d.received)}${d.total ? ' of ' + formatBytes(d.total) : ''}`;
  }

  const command = (id, what) => { const d = list.find(x => x.id === id); return d ? d.session.service('ac_downloads_command', { id, command: what }) : Promise.reject(new Error('gone')); };
  return {
    list, summary, describe, folders, note, apply,
    applyAll: () => { for (const s of sessions()) apply(s); },
    get: (id) => list.find(d => d.id === id) || null,
    cancel: (id) => { command(id, 'cancel').catch(() => {}); },
    resume: (id) => command(id, 'resume'),
    knows: (p) => list.some(d => d.path && path.resolve(d.path) === path.resolve(p)),
  };
}

module.exports = { createDownloads, formatBytes };
