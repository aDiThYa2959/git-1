// A made-up set of spaces, tabs and favorites for the cloud Mac's tests and pictures.
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const now = Date.now();
let n = 0;
const tab = (url, title, more = {}) => ({ id: 'd' + (++n), type: 'tab', url, homeUrl: url, title, lastActive: now, ...more });
const folder = (title, children, open = false) => ({ id: 'd' + (++n), type: 'folder', title, open, children });
const space = (id, name, icon, color, more) => ({ id, name, icon, color, profile: 'Default', pinned: [], today: [], activeTabId: null, ...more });
const state = {
  spaces: [
    space('s1', 'Personal', '🏠', '#3b82f6', {
      theme: { colors: ['#7cc4ff', '#b69cff'], intensity: 0.7 },
      pinned: [tab('https://en.wikipedia.org/wiki/Main_Page', 'Wikipedia'), folder('Reading', [tab('https://www.w3.org/', 'W3C'), tab('https://developer.mozilla.org/en-US/', 'MDN Web Docs')], true), folder('Travel', [tab('https://www.openstreetmap.org/', 'OpenStreetMap')])],
      today: [tab('http://localhost:8765/article.html', 'A Quiet Morning'), tab('https://example.com/', 'Example Domain'), tab('https://news.ycombinator.com/', 'Hacker News')],
    }),
    space('s2', 'Work', '💼', '#f97316', { profile: 'Work', pinned: [tab('https://github.com/', 'GitHub')], today: [tab('http://localhost:8765/form.html', 'Form')] }),
    space('s3', 'Study', '📚', '#10b981', { today: [tab('https://www.python.org/', 'Python')] }),
  ],
  activeSpaceId: 's1',
  favorites: [tab('https://github.com/', 'GitHub', { spaceId: 's1' }), tab('https://www.wikipedia.org/', 'Wikipedia'), tab('https://www.mozilla.org/', 'Mozilla'), tab('https://stackoverflow.com/', 'Stack Overflow')],
  archive: [], movedIn: 1,
  settings: { adblock: true, sidebarVisible: true, sidebarFloats: true, sidebarWidth: 260, searchEngine: 'google', windowBounds: { x: 0, y: 25, width: 1024, height: 700 } },
};
state.spaces[0].activeTabId = state.spaces[0].today[0].id;
state.spaces[1].activeTabId = state.spaces[1].today[0].id;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
