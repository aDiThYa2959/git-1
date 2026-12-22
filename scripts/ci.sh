#!/bin/bash
# What the cloud Mac does: test the logic, build the app, run it, and show what it looks like.
set -uo pipefail
cd "$(dirname "$0")/.."
sw_vers | tr '\n' ' '; echo; xcrun clang --version | head -1; node -v
rm -rf results; mkdir -p results
echo "engine releases:"; curl -s "https://api.github.com/repos/ardia-browser/ardia/releases?per_page=40" | python3 -c 'import json,sys,re
for r in json.load(sys.stdin):
    a=[x for x in r["assets"] if re.match(r"ArdiaCore-[0-9a-f]+\.tar\.xz$",x["name"])]
    if a: print("  ", r["tag_name"], r["published_at"], a[0]["name"], a[0].get("digest"))' 2>&1 | head -12
bash scripts/app.sh || exit 1
# This Mac can build Drift but has an Intel chip, so it can't run it: it hands over the program.
[ "$(uname -m)" = arm64 ] || { echo "<<<BIN Drift.bz2"; bzip2 -9 -c build/Drift.app/Contents/MacOS/Drift | base64 | fold -w 4000; echo "BIN>>>"; echo "<<<BIN alerts.bz2"; bzip2 -9 -c build/Drift.app/Contents/Resources/alerts | base64 | fold -w 4000; echo "BIN>>>"; cp build/Drift.app/Contents/MacOS/Drift results/; exit 0; }
node test/url.mjs; node test/logic.mjs 2>&1 | grep -v "ExperimentalWarning\|trace-warnings" || true
python3 -m http.server 8765 --bind 127.0.0.1 --directory test/pages >/dev/null 2>&1 & web=$!
run() { # name, test script, seconds
  local data="$PWD/build/data-$1"
  rm -rf "$data"; node test/demo-state.mjs "$data"
  if [ "$1" = movein ]; then # an earlier Drift and Arc were here before
    rm -rf build/arc; node --no-warnings test/old-data.mjs "$data" "$PWD/build/arc" "$PWD/build/data-main/Engine/Default/Local Storage"
    export DRIFT_TEST_ARC_DIR="$PWD/build/arc" DRIFT_TEST_ARC_KEYCHAIN_PASSWORD=arc-test
  fi
  echo "=== $1"
  DRIFT_RESULTS="$PWD/results" build/Drift.app/Contents/MacOS/Drift --drift-test="$PWD/$2" --drift-data="$data" > "results/$1.log" 2>&1 & local pid=$!
  for i in $(seq 1 "$3"); do sleep 1; kill -0 $pid 2>/dev/null || break; done
  if kill -0 $pid 2>/dev/null; then echo "still running after $3 s"; screencapture -x results/stuck-$1.png; kill $pid; sleep 2; kill -9 $pid 2>/dev/null; fi
  grep -aE "^DRIFT|^  *[0-9].*(Drift|Chromium|WebKit)|^memory MB" "results/$1.log" | uniq | cut -c1-900 | head -260
  echo "--- other output"; grep -avE "^DRIFT|^\s*$" "results/$1.log" | cut -c1-260 | sort | uniq -c | sort -rn | head -25
}
run main test/mac.js 600
run movein test/movein.js 90
echo "=== installer"
rm -rf build/pack; bash scripts/pack.sh build/pack >/dev/null && ( cd build/pack/Drift && HOME="$PWD/../home" && mkdir -p "$HOME/Library/Application Support" "$HOME/.Trash" "$HOME/Applications" && DRIFT_DEST="$HOME/Applications" DRIFT_NO_OPEN=1 bash install.sh 2>&1 | tail -12; [ -f "$HOME/Library/Application Support/Drift/install-problem.log" ] && head -c 3000 "$HOME/Library/Application Support/Drift/install-problem.log"; ls "$HOME/Applications"; du -sh "$HOME/Applications/Drift.app" )
kill $web 2>/dev/null
echo "=== sizes"; du -sh build/Drift.app build/data-main/Engine 2>/dev/null; du -sh build/data-main/Engine/* build/data-main/Engine/Default/* 2>/dev/null | sort -rh | head -14
for f in results/*.png; do [ -f "$f" ] && bash scripts/show.sh "$(basename "$f" .png)" "$f"; done
for c in ~/Library/Logs/DiagnosticReports/Drift*; do [ -f "$c" ] && { echo "=== crash $c"; grep -v "^ *$" "$c" | head -c 9000; cp "$c" results/; }; done
exit 0
