#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
sw_vers; xcrun clang --version | head -1
fw="$(bash scripts/engine.sh)"
app=build/Probe.app
rm -rf "$app" results; mkdir -p "$app/Contents/MacOS" "$app/Contents/Frameworks" results
time xcrun clang++ -std=c++20 -fobjc-arc -fobjc-exceptions -O1 -arch arm64 -mmacosx-version-min=14.0 -Wno-unused-parameter -Wno-objc-protocol-method-implementation -Wno-incomplete-implementation \
  -Iengine/bridge -Iengine/bridge/pip -isystem engine/include \
  native/probe.mm engine/bridge/bridge.mm engine/bridge/pip/*.mm engine/bridge/capture/*.mm engine/bridge/sheets/*.mm \
  -framework Cocoa -framework WebKit -framework JavaScriptCore -framework UniformTypeIdentifiers -framework QuartzCore -framework ApplicationServices -framework ImageIO -lobjc \
  -Wl,-exported_symbol,__mh_execute_header -o "$app/Contents/MacOS/Probe"
cp -cR "$fw" "$app/Contents/Frameworks/" 2>/dev/null || cp -R "$fw" "$app/Contents/Frameworks/"
cat > "$app/Contents/Info.plist" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Probe</string><key>CFBundleIdentifier</key><string>app.drift.probe</string><key>CFBundleName</key><string>Drift</string>
<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>1</string>
<key>NSPrincipalClass</key><string>BrowserCrApplication</string><key>NSHighResolutionCapable</key><true/><key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
P
codesign --force --deep --sign - "$app" 2>&1 | tail -2
du -sh "$app"
"$app/Contents/MacOS/Probe" --user-data-dir="$PWD/build/data" --use-mock-keychain > results/probe.log 2>&1 &
pid=$!
sleep 25
screencapture -x results/screen.png || echo "no screen capture"
ps -axo pid,%cpu,rss,comm | grep -iE "probe|chromium helper|WebContent" | head -20 | tee results/ps.txt
kill $pid 2>/dev/null || true; sleep 2
grep -E "^OUT|^NEWWINDOW" results/probe.log | cut -c1-300 || true
echo "--- events"; grep -E "^EVENT" results/probe.log | cut -c1-200 | head -40 || true
echo "--- other"; grep -vE "^OUT|^EVENT|^COMPLETE" results/probe.log | cut -c1-220 | head -40 || true
grep -E "^COMPLETE" results/probe.log | cut -c1-300 | head -10 || true
bash scripts/show.sh screen results/screen.png
ls ~/Library/Logs/DiagnosticReports 2>/dev/null | head; cp ~/Library/Logs/DiagnosticReports/Probe* results/ 2>/dev/null || true
