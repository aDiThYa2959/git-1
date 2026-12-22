#!/bin/bash
# Prints a picture into the build log, small, so it can be looked at from there.
[ -f "$2" ] || { echo "no picture: $2"; exit 0; }
t="$(mktemp -d)/p.jpg"
sips -s format jpeg -s formatOptions "${4:-60}" --resampleWidth "${3:-1280}" "$2" --out "$t" >/dev/null 2>&1 || exit 0
echo "<<<IMG $1"; base64 -i "$t" | fold -w 4000; echo "IMG>>>"
