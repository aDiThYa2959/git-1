#!/bin/bash
# Makes the folder that gets sent to the Mac it's for: the app without its engine, and the
# installer, which downloads the engine.  usage: pack.sh <folder>
set -euo pipefail
cd "$(dirname "$0")/.."
out="${1:?where?}/Drift"
rm -rf "$out"; mkdir -p "$out/app/Drift/Contents"
for d in MacOS Resources Info.plist; do cp -R "build/Drift.app/Contents/$d" "$out/app/Drift/Contents/$d"; done
cp engine/engine.lock "$out/app/engine.lock"
cp scripts/install.sh "$out/install.sh"
echo "$out"
