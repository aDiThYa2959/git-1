#!/bin/bash
# Tests Drift on your own Mac. Everything stays in this folder: delete the folder and it's all gone.
#
# It downloads the Chromium engine once (106 MB), then opens a test copy of Drift that clicks and
# types by itself for a few minutes, with made-up tabs and passwords. The test copy has its own name
# for macOS, so links never open in it, and it never looks at your Drift, Arc or keychain.
# It waits here for newer versions to test. Close this window to stop.
set -uo pipefail
cd "$(dirname "$0")"; here="$PWD"
say() { printf '\n→ %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = 1 ] || die "This needs a Mac with Apple silicon."
. ./engine.lock
w="$here/work.nosync" # iCloud Drive leaves folders with this ending alone
mkdir -p "$w" results
{ sw_vers; sysctl -n machdep.cpu.brand_string; } > results/mac.txt 2>&1

if [ ! -f "$w/engine/.complete" ]; then
  say "Getting Chromium $chromium (106 MB, only once)…"
  rm -rf "$w/engine"; mkdir -p "$w/engine"
  curl -fL --retry 3 --progress-bar -o "$w/e.tar.xz" "https://github.com/ardia-browser/ardia/releases/download/$tag/$file" || die "The download didn't work. Run this again."
  [ "$(shasum -a 256 "$w/e.tar.xz" | cut -d' ' -f1)" = "$sha256" ] || die "The download is damaged. Run this again."
  tar -xJf "$w/e.tar.xz" -C "$w/engine" && rm -f "$w/e.tar.xz" && touch "$w/engine/.complete"
fi

if lsof -nP -iTCP:8765 -sTCP:LISTEN >/dev/null 2>&1; then die "Something else on this Mac uses port 8765. Quit it and run this again."; fi
if python3 -c 1 >/dev/null 2>&1; then python3 -m http.server 8765 --bind 127.0.0.1 --directory "$here/test/pages" >/dev/null 2>&1 &
else ruby -run -e httpd -- --bind-address=127.0.0.1 --port=8765 "$here/test/pages" >/dev/null 2>&1 & fi
web=$!; app=""
tidy() { # what macOS itself keeps for the test copy outside this folder
  for d in WebKit Caches HTTPStorages "Saved Application State"; do rm -rf "$HOME/Library/$d/app.drift.browser.test" "$HOME/Library/$d/app.drift.browser.test.savedState" "$HOME/Library/$d/app.drift.browser.test.binarycookies"; done
  rm -f "$HOME/Library/Preferences/app.drift.browser.test.plist"
}
trap 'kill $web $app 2>/dev/null; tidy' EXIT
trap 'exit 0' INT TERM HUP

run() { # name (test/<name>.js), seconds
  local out="$here/results/$v"
  DRIFT_OWN_MAC=1 DRIFT_RESULTS="$out" DRIFT_ONLY="${only:-}" DRIFT_TEST_ARC_DIR="$w/arc" DRIFT_TEST_ARC_KEYCHAIN_PASSWORD=arc-test \
    "$w/app/Drift Test.app/Contents/MacOS/Drift" --drift-test="$here/test/$1.js" --drift-data="$w/data-$1" > "$out/$1.log" 2>&1 & app=$!
  for _ in $(seq 1 "$2"); do sleep 1; kill -0 $app 2>/dev/null || break; done
  if kill -0 $app 2>/dev/null; then echo "still running after $2 s" >> "$out/$1.log"; kill $app; sleep 2; kill -9 $app 2>/dev/null; fi
  app=""
}
last=""; stop=$(( $(date +%s) + 4 * 3600 ))
while [ "$(date +%s)" -lt $stop ]; do
  v="$(tr -dc '0-9' < version 2>/dev/null)"
  if [ -z "$v" ] || [ "$v" = "$last" ]; then sleep 3; continue; fi
  last="$v"; only="$(cat only 2>/dev/null)"
  say "Testing version $v. A window named Drift opens and moves by itself for a few minutes. Please leave it alone."
  rm -rf "$w/app" "$w"/data-* "$w/arc" "results/$v"; mkdir -p "$w/app" "results/$v"
  tar -xzf Drift.tgz -C "$w/app" && mv "$w/app/Drift" "$w/app/Drift Test.app" || { echo unpack > "results/$v/failed"; continue; }
  a="$w/app/Drift Test.app"; mkdir -p "$a/Contents/Frameworks"
  cp -cR "$w/engine/Chromium Framework.framework" "$a/Contents/Frameworks/"
  plutil -replace CFBundleIdentifier -string app.drift.browser.test "$a/Contents/Info.plist"
  plutil -replace CFBundleDisplayName -string "Drift Test" "$a/Contents/Info.plist"
  plutil -remove CFBundleURLTypes "$a/Contents/Info.plist"; plutil -remove CFBundleDocumentTypes "$a/Contents/Info.plist"
  bash "$a/Contents/Resources/alerts.sh" "$a" > "results/$v/alerts.log" 2>&1
  chmod +x "$a/Contents/MacOS/Drift"; xattr -cr "$a" 2>/dev/null
  codesign --force --deep --sign - "$a" > "results/$v/sign.log" 2>&1 || { echo sign > "results/$v/failed"; continue; }
  cp -R seed/main "$w/data-mac"; cp -R seed/movein "$w/data-movein"; cp -R seed/arc "$w/arc"
  run mac 700
  [ -d "$w/data-mac/Engine/Default/Local Storage" ] && cp -R "$w/data-mac/Engine/Default/Local Storage" "$w/arc/User Data/Default/Local Storage"
  [ -z "$only" ] && run movein 90
  for p in "results/$v"/*.png; do [ -f "$p" ] && sips -s format jpeg -s formatOptions 65 --resampleWidth 1280 "$p" --out "${p%.png}.jpg" >/dev/null 2>&1 && rm -f "$p"; done
  tidy
  touch "results/$v/done"
  echo "  $(cat "results/$v"/*.log | grep -c 'CHECK ok') checks passed, $(cat "results/$v"/*.log | grep -c 'CHECK BAD') didn't."
  say "Version $v is done. Waiting for the next one. Close this window to stop."
done
say "That's all for now."
