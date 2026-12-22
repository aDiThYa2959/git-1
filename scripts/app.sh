#!/bin/bash
# Builds build/Drift.app. Needs a Mac with Apple's command line tools; runs on GitHub's Macs.
set -euo pipefail
cd "$(dirname "$0")/.."
. engine/engine.lock
version="$(node -p 'require("./package.json").version')"
[ -d node_modules/esbuild ] || npm ci --no-audit --no-fund --silent
node build.mjs
bash scripts/ublock.sh >/dev/null
fw="$(bash scripts/engine.sh)"
app=build/Drift.app
rm -rf "$app"; mkdir -p "$app/Contents/MacOS" "$app/Contents/Frameworks" "$app/Contents/Resources"
flags=(-std=c++20 -fobjc-arc -fobjc-exceptions -O2 -arch arm64 -mmacosx-version-min=14.0 -Wno-unused-parameter -Wno-objc-protocol-method-implementation -Wno-incomplete-implementation -Iengine/bridge -Iengine/bridge/pip -isystem engine/include)
mkdir -p build/obj
objs=(); jobs=()
for f in native/core.mm native/system.mm native/window.mm native/stream.mm native/testing.mm native/main.mm engine/bridge/bridge.mm engine/bridge/pip/*.mm engine/bridge/capture/*.mm engine/bridge/sheets/*.mm; do
  o="build/obj/$(echo "$f" | tr / _).o"; objs+=("$o")
  xcrun clang++ "${flags[@]}" -c "$f" -o "$o" & jobs+=($!)
  if [ ${#jobs[@]} -ge 4 ]; then wait "${jobs[0]}"; jobs=("${jobs[@]:1}"); fi
done
for j in "${jobs[@]}"; do wait "$j"; done
xcrun clang++ -arch arm64 -mmacosx-version-min=14.0 "${objs[@]}" -lsqlite3 -lobjc \
  -framework Cocoa -framework WebKit -framework JavaScriptCore -framework UniformTypeIdentifiers -framework QuartzCore -framework ApplicationServices -framework ImageIO \
  -framework IOKit -framework LocalAuthentication -framework Security -framework SystemConfiguration \
  -Wl,-exported_symbol,__mh_execute_header -o "$app/Contents/MacOS/Drift"
strip -x "$app/Contents/MacOS/Drift" 2>/dev/null || true
xcrun clang -O2 -arch arm64 -mmacosx-version-min=14.0 native/alerts.c -o "$app/Contents/Resources/alerts"
cp -R build/resources/ "$app/Contents/Resources/"
cp -R build/ublock "$app/Contents/Resources/ublock"
cp assets/icon.icns "$app/Contents/Resources/icon.icns"
cp engine/README.md "$app/Contents/Resources/Credits and licences.md"
cp scripts/update.sh scripts/alerts.sh "$app/Contents/Resources/"
printf '{"version":"%s","engineTag":"%s","engineDate":"%s","chromium":"%s"}\n' "$version" "$tag" "${date:-}" "$chromium" > "$app/Contents/Resources/build.json"
sed -e "s/@VERSION@/$version/" -e "s/@BUILD@/${GITHUB_RUN_NUMBER:-1}/" native/Info.plist > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null
cp -cR "$fw" "$app/Contents/Frameworks/" 2>/dev/null || cp -R "$fw" "$app/Contents/Frameworks/"
bash scripts/alerts.sh "$app"
codesign --force --deep --sign - "$app" 2>&1 | tail -1
du -sh "$app" "$app/Contents/MacOS" "$app/Contents/Resources" | sed 's/^/  /'
