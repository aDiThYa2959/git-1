#!/bin/bash
# Makes the engine's notification helpers part of Drift: they show Drift's name and icon, and stay out
# of the way until you allow a site to notify you.  usage: alerts.sh <Drift.app>  (before signing)
set -euo pipefail
app="${1:?which app?}"; res="$app/Contents/Resources"
[ -f "$res/alerts" ] || exit 0
id="$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")"
for h in "$app/Contents/Frameworks/Chromium Framework.framework/Versions/"[0-9]*"/Helpers/"*"Alerts).app"; do
  [ -d "$h" ] || continue
  p="$h/Contents/Info.plist"; exe="$(plutil -extract CFBundleExecutable raw "$p")"
  [ -f "$h/Contents/MacOS/$exe engine" ] || mv "$h/Contents/MacOS/$exe" "$h/Contents/MacOS/$exe engine"
  cp "$res/alerts" "$h/Contents/MacOS/$exe"; chmod +x "$h/Contents/MacOS/$exe"
  plutil -replace CFBundleName -string Drift "$p"; plutil -replace CFBundleDisplayName -string Drift "$p"
  plutil -replace CFBundleIdentifier -string "$id.alerts" "$p"
  plutil -remove CFBundleIconName "$p" 2>/dev/null || true
  cp "$res/icon.icns" "$h/Contents/Resources/app.icns"
  rm -rf "$h/Contents/Resources/"*.lproj "$h/Contents/Resources/Assets.car"
done
