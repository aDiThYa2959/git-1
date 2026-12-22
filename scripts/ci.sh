#!/bin/bash
# What the cloud Mac does: test the logic, build the app, run it, and show what it looks like.
set -uo pipefail
cd "$(dirname "$0")/.."
sw_vers | tr '\n' ' '; echo; xcrun clang --version | head -1; node -v
rm -rf results; mkdir -p results
bash scripts/app.sh || exit 1
[ "$(uname -m)" = arm64 ] || { echo 'compiled (this Mac has an Intel chip, so it cannot run it)'; exit 0; }
node test/logic.mjs 2>&1 | grep -v "ExperimentalWarning\|trace-warnings" || true
python3 -m http.server 8765 --bind 127.0.0.1 --directory test/pages >/dev/null 2>&1 & web=$!
run() { # name, test script, seconds
  local data="$PWD/build/data-$1"
  rm -rf "$data"; node test/demo-state.mjs "$data"
  echo "=== $1"
  DRIFT_RESULTS="$PWD/results" build/Drift.app/Contents/MacOS/Drift --drift-test="$PWD/$2" --drift-data="$data" > "results/$1.log" 2>&1 & local pid=$!
  for i in $(seq 1 "$3"); do sleep 1; kill -0 $pid 2>/dev/null || break; done
  if kill -0 $pid 2>/dev/null; then echo "still running after $3 s"; screencapture -x results/stuck-$1.png; kill $pid; sleep 2; kill -9 $pid 2>/dev/null; fi
  grep -aE "^DRIFT" "results/$1.log" | cut -c1-900 | head -150
  echo "--- other output"; grep -avE "^DRIFT|^\s*$" "results/$1.log" | cut -c1-260 | sort | uniq -c | sort -rn | head -25
}
run main test/mac.js 150
kill $web 2>/dev/null
for f in results/*.png; do [ -f "$f" ] && bash scripts/show.sh "$(basename "$f" .png)" "$f"; done
for c in ~/Library/Logs/DiagnosticReports/Drift*; do [ -f "$c" ] && { echo "=== crash $c"; grep -v "^ *$" "$c" | head -c 9000; cp "$c" results/; }; done
exit 0
