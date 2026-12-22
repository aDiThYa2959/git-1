# Engine

Drift runs on **ArdiaCore**, a build of the full Chromium browser that an app can put its own
interface on. It's made by the open-source [Ardia browser](https://github.com/ardia-browser/ardia).

- `engine.lock` names the published engine Drift uses and its checksum. `scripts/engine.sh` downloads it.
- `include/ArdiaCore.h` and `bridge/` are Ardia's own source files, copyright 2026 Mantra Patel,
  used under the Apache License 2.0 (`LICENSE.Apache-2.0`). Changes made for Drift are marked `Drift:`.
- The engine itself is distributed under the GPL 3.0. Its source: the release named in `engine.lock`
  at https://github.com/ardia-browser/ardia/releases, and https://github.com/ardia-browser/ardia/tree/main/engine

Drift is not made or endorsed by the Ardia project.
