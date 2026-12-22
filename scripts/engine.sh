#!/bin/bash
# Downloads the Chromium engine named in engine/engine.lock (about 106 MB) once, checks it, and
# prints where it is.
set -euo pipefail
cd "$(dirname "$0")/.."
. engine/engine.lock
cache="${DRIFT_ENGINE_CACHE:-$PWD/.engine}"
dir="$cache/${tag#engine-}"
if [ ! -f "$dir/.complete" ]; then
  mkdir -p "$cache"
  tmp="$(mktemp -d "$cache/.part.XXXXXX")"
  echo "→ Downloading the Chromium engine ($chromium, about 106 MB)…" >&2
  curl -fL --retry 3 --progress-bar -o "$tmp/e.tar.xz" "https://github.com/ardia-browser/ardia/releases/download/$tag/$file" >&2
  [ "$(shasum -a 256 "$tmp/e.tar.xz" | cut -d' ' -f1)" = "$sha256" ] || { echo "The engine download is damaged. Try again." >&2; rm -rf "$tmp"; exit 1; }
  tar -xJf "$tmp/e.tar.xz" -C "$tmp"
  rm -f "$tmp/e.tar.xz"
  touch "$tmp/.complete"
  rm -rf "$dir"; mv "$tmp" "$dir"
fi
echo "$dir/Chromium Framework.framework"
