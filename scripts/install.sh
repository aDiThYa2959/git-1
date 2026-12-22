#!/bin/bash
# Installs Drift. Nothing is compiled on this Mac: the app is ready-made (in the "app" folder next
# to this file), and Chromium is one 106 MB download. In the end Drift takes about 400 MB.
set -euo pipefail
cd "$(dirname "$0")"
say() { printf '\n→ %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || die "Drift is for Macs."
[ "$(uname -m)" = arm64 ] || sysctl -n hw.optional.arm64 2>/dev/null | grep -q 1 || die "This version needs a Mac with Apple silicon (M1 or later)."
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || die "This version needs macOS 14 or later. You have $(sw_vers -productVersion)."
[ -f app/engine.lock ] && [ -f app/Drift/Contents/MacOS/Drift ] || die "The app folder is missing. Unzip Drift.zip again and run this from the unzipped folder."
. app/engine.lock
free=$(df -g "$HOME" | awk 'NR==2 {print $4}')
[ "$free" -ge 2 ] || die "Drift needs about 1 GB free while it installs (you have ${free} GB)."

dest="${DRIFT_DEST:-/Applications}"; [ -w "$dest" ] || { dest="$HOME/Applications"; mkdir -p "$dest"; }
data="$HOME/Library/Application Support/Drift"
work="$(mktemp -d "${TMPDIR:-/tmp}/drift-install.XXXXXX")"
trap 'rm -rf "$work"' EXIT

say "Getting Chromium $chromium (106 MB)…"
curl -fL --retry 3 --progress-bar -o "$work/engine.tar.xz" "https://github.com/ardia-browser/ardia/releases/download/$tag/$file" || die "The download didn't work. Check your connection and run this again."
[ "$(shasum -a 256 "$work/engine.tar.xz" | cut -d' ' -f1)" = "$sha256" ] || die "The download is damaged. Run this again."

say "Putting Drift together…"
new="$work/Drift.app"
cp -R app/Drift "$new"
mkdir -p "$new/Contents/Frameworks"
tar -xJf "$work/engine.tar.xz" -C "$new/Contents/Frameworks"
rm -f "$work/engine.tar.xz"
chmod +x "$new/Contents/MacOS/Drift"
chmod -R u+rwX,go+rX "$new" # macOS itself reads the icon
bash "$new/Contents/Resources/alerts.sh" "$new" || die "The engine isn't what this version of Drift expects."
xattr -cr "$new" 2>/dev/null || true
codesign --force --deep --sign - "$new" >/dev/null 2>&1 || die "macOS couldn't sign the app."

say "Trying it out before anything is replaced. A window opens and closes by itself…"
if ! "$new/Contents/MacOS/Drift" --drift-check --drift-data="$work/try" >"$work/try.log" 2>&1; then
  mkdir -p "$data"; cp "$work/try.log" "$data/install-problem.log" 2>/dev/null || true
  die "The new Drift didn't start on this Mac, so nothing was changed. The details are in: $data/install-problem.log"
fi

if pgrep -xq Drift; then
  say "Closing the Drift that's open…"
  osascript -e 'tell application id "app.drift.browser" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do pgrep -xq Drift || break; sleep 0.5; done
  pgrep -xq Drift && die "Drift is still open. Quit it (⌘Q) and run this again."
fi
# The version before this one goes to the Trash, not away for good.
if [ -d "$dest/Drift.app" ]; then
  old="$HOME/.Trash/Drift (before $(date '+%Y-%m-%d %H.%M')).app"
  mv "$dest/Drift.app" "$old" 2>/dev/null || { # Terminal isn't always allowed to use the Trash
    mkdir -p "$data"; old="$data/Drift before $(date '+%Y-%m-%d %H.%M').app.old"
    mv "$dest/Drift.app" "$old" 2>/dev/null || die "Couldn't move the old Drift away. Drag $dest/Drift.app to the Trash yourself, then run this again."
    echo "  The Drift you had is kept in: $old"
  }
fi
mv "$new" "$dest/Drift.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest/Drift.app" >/dev/null 2>&1 || true

mkdir -p "$data"
# The earlier Drift's caches (copies of web files, not your data) aren't used any more.
find "$data" -maxdepth 3 -type d \( -name Cache -o -name "Code Cache" -o -name GPUCache -o -name DawnGraphiteCache -o -name DawnWebGPUCache -o -name GrShaderCache -o -name ShaderCache -o -name GraphiteDawnCache -o -name WidevineCdm \) -not -path "$data/Engine/*" -prune -exec rm -rf {} + 2>/dev/null || true
rm -rf "$data/Theater" "$data/adblock-engine.bin"
[ -f arc-data.json ] && cp arc-data.json "$data/import-on-launch.json" # brought in once; ignored if it already was
say "Done. Drift is in $dest."
echo "  Your spaces, favorites, tabs and colours are kept. The first time it opens, Drift offers to bring"
echo "  your sign-ins; macOS then asks for your Mac's password. Click Always Allow."
[ -n "${DRIFT_NO_OPEN:-}" ] || open "$dest/Drift.app"
