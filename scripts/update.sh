#!/bin/bash
# Gives Drift a newer Chromium engine. The new one is tried out in a copy of Drift first; if it
# doesn't work with this version, nothing changes.  usage: update.sh engine-<tag>
set -euo pipefail
tag="${1:?which engine?}"
app="$(cd "$(dirname "$0")/../.." && pwd)"
die() { printf '\n✗ %s\n' "$*" >&2; read -r -p "Press Return to close." _ || true; exit 1; }
[[ "$tag" =~ ^engine-[A-Za-z0-9._-]+$ ]] || die "That isn't an engine version."
work="$(mktemp -d "${TMPDIR:-/tmp}/drift-update.XXXXXX")"; trap 'rm -rf "$work"' EXIT
echo "→ Looking up $tag…"
curl -fsSL "https://api.github.com/repos/ardia-browser/ardia/releases/tags/$tag" -o "$work/release.json" || die "Couldn't reach GitHub."
i=0; name=""
while n="$(plutil -extract "assets.$i.name" raw "$work/release.json" 2>/dev/null)"; do
  if [[ "$n" =~ ^ArdiaCore-[0-9a-f]+\.tar\.xz$ ]]; then name="$n"; url="$(plutil -extract "assets.$i.browser_download_url" raw "$work/release.json")"; digest="$(plutil -extract "assets.$i.digest" raw "$work/release.json" 2>/dev/null || true)"; fi
  i=$((i+1))
done
[ -n "$name" ] || die "That version has no engine for Macs."
case "$url" in https://github.com/ardia-browser/ardia/releases/download/*) ;; *) die "Unexpected download address." ;; esac
echo "→ Downloading…"
curl -fL --retry 3 --progress-bar -o "$work/e.tar.xz" "$url" || die "The download didn't work."
case "$digest" in sha256:*) [ "$(shasum -a 256 "$work/e.tar.xz" | cut -d' ' -f1)" = "${digest#sha256:}" ] || die "The download is damaged." ;; *) die "GitHub gave no checksum for this download, so it can't be checked." ;; esac
echo "→ Trying it out…"
cp -cR "$app" "$work/Drift.app" 2>/dev/null || cp -R "$app" "$work/Drift.app"
rm -rf "$work/Drift.app/Contents/Frameworks/Chromium Framework.framework"
tar -xJf "$work/e.tar.xz" -C "$work/Drift.app/Contents/Frameworks"; rm -f "$work/e.tar.xz"
date="$(plutil -extract published_at raw "$work/release.json")"
printf '{"version":"%s","engineTag":"%s","engineDate":"%s"}\n' "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" "$tag" "$date" > "$work/Drift.app/Contents/Resources/build.json"
bash "$work/Drift.app/Contents/Resources/alerts.sh" "$work/Drift.app" || die "The newer engine isn't what this version of Drift expects."
codesign --force --deep --sign - "$work/Drift.app" >/dev/null 2>&1 || die "macOS couldn't sign the app."
"$work/Drift.app/Contents/MacOS/Drift" --drift-check --drift-data="$work/try" >"$work/try.log" 2>&1 || die "The newer engine doesn't work with this version of Drift yet, so nothing was changed. A new version of Drift is needed for it."
echo "→ Putting it in place…"
osascript -e 'tell application id "app.drift.browser" to quit' >/dev/null 2>&1 || true
for _ in $(seq 1 40); do pgrep -xq Drift || break; sleep 0.5; done
pgrep -xq Drift && die "Drift is still open. Quit it (⌘Q) and update again."
mv "$app" "$HOME/.Trash/Drift (before $(date -u '+%Y-%m-%d %H.%M')).app" || die "Couldn't replace Drift."
mv "$work/Drift.app" "$app"
echo "✓ Updated. Opening Drift."
open "$app"
