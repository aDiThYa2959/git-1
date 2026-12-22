# Drift

A small, Arc-style browser for Mac, on the full Chromium engine. Personal project, for one person's use.

- **Pages** are real Chromium tabs (Chromium 159): its extensions, password manager, downloads, developer tools and site isolation.
- **Streaming services** (Netflix, Prime Video, Hotstar…) open in Apple's WebKit inside the same tab, because services send a Mac their best picture only there. Sound goes straight to macOS, untouched.
- **The sidebar, command bar and everything Drift does** is in `src/`, drawn by WebKit and run by JavaScriptCore, both part of macOS. There is no Electron.
- **Ads** are blocked by uBlock Origin.

| Folder | What's in it |
| --- | --- |
| `src/` | Drift's logic (`main.js`) and interface (`ui/`) |
| `shim/` | Stand-ins for the few Node and Electron names the logic uses |
| `native/` | The Mac side: windows, keys, files, menus, WebKit tabs |
| `engine/` | Which Chromium engine to download, and the bridge to it (see `engine/README.md` for credits and licences) |
| `scripts/` | Build, install, update, and what the cloud Mac runs |
| `test/` | `logic.mjs` runs the logic against a stand-in engine; `mac.js` runs inside the finished app |

GitHub's Macs build and test every push to this branch. Nothing personal belongs in this repository: spaces, tabs, logins and passwords live only in `~/Library/Application Support/Drift` on the Mac that runs Drift.

Drift isn't made, endorsed or supported by The Browser Company, Google, or the Ardia project. The Chromium engine it downloads is distributed under the GPL-3.0; a built copy passed on to anyone else has to follow that licence.
