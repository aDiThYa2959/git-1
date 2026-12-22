#!/bin/bash
# Puts uBlock Origin (GPL-3.0, by Raymond Hill and contributors; this build by the Helium project)
# into build/ublock, as part of Drift: a fixed identity, no toolbar badge, no page menu, and lists
# that update a while after launch instead of straight away.
set -euo pipefail
cd "$(dirname "$0")/.."
version=1.77.4-5
sha256=68c7014112b227071e2c754e3fe840d6f6c224b487584227abd6e2a4aba749da
cache="${DRIFT_ENGINE_CACHE:-$PWD/.engine}"; mkdir -p "$cache"
zip="$cache/ublock-$version.zip"
if [ "$(shasum -a 256 "$zip" 2>/dev/null | cut -d' ' -f1)" != "$sha256" ]; then
  echo "→ Downloading uBlock Origin…" >&2
  curl -fsSL --retry 3 -o "$zip" "https://github.com/imputnet/uBlock/releases/download/$version/uBlock0_$version.chromium.zip"
  [ "$(shasum -a 256 "$zip" | cut -d' ' -f1)" = "$sha256" ] || { echo "The uBlock Origin download is damaged. Try again." >&2; rm -f "$zip"; exit 1; }
fi
rm -rf build/ublock build/.ub; mkdir -p build/.ub
unzip -q "$zip" -d build/.ub
mv build/.ub/uBlock0.chromium build/ublock; rm -rf build/.ub
python3 -I - "$PWD/build/ublock" <<'PY'
import json, os, sys
ext = sys.argv[1]
KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwVG8qxQz4ccy+8C4NSi1AFYN81DiIvMP87rSz/bVfoEfkQZYeprY6/Qgz3qdq2htJlDwWsRZ0tktmz5YuEpcGaOLDbyW2PFHAtIauLgPkDAj7zo08lXbvKrzSb3EBO3lEBJKK+6wBXKOPxhpZg1BN7uRXPh++qzqITC7z79ad5yAFNuQvHqfFKqczjjwnbhR3w2VY9zDOq7MLplyWjhxUtaxQwGf/M+s1lown7t9pvfKmKRVI6fsaJAPhG55TzRCe78ju9kQxig5Ix0bxEgPM1otqnYYpeutKBpsc91RY8fmAq1XlRfpQV7p2t+O1mu+R7JMR3zVkQbqTpVEeoHunQIDAQAB"
path = os.path.join(ext, "manifest.json")
m = json.load(open(path, encoding="utf-8"))
m["key"] = KEY
m["incognito"] = "spanning"
m["permissions"] = [p for p in m["permissions"] if p != "<all_urls>"] + ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"]
m.get("storage", {}).pop("managed_schema", None)
if not m.get("storage"): m.pop("storage", None)
json.dump(m, open(path, "w", encoding="utf-8"), indent=2)
path = os.path.join(ext, "js", "background.js")
s = open(path, encoding="utf-8").read()
for old, new in (("showIconBadge: true,", "showIconBadge: false,"), ("contextMenuEnabled: true,", "contextMenuEnabled: false,"),
                 ("autoUpdateDelayAfterLaunch: 37,", "autoUpdateDelayAfterLaunch: 600,"), ("selfieDelayInSeconds: 53,", "selfieDelayInSeconds: 3,")):
    if s.count(old) != 1: sys.exit(f"ublock.sh: {old!r} not found")
    s = s.replace(old, new)
open(path, "w", encoding="utf-8").write(s)
PY
echo "$PWD/build/ublock"
