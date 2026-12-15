#!/usr/bin/env bash
# Copy the shared web app into app/www and add the native bridge script.
set -euo pipefail
cd "$(dirname "$0")"
rm -rf www && mkdir -p www
cp ../index.html ../logic.js ../manifest.webmanifest ../icon-192.png ../icon-512.png www/
cp native.js www/
echo "window.APP_BUILD = ${BUILD_NUMBER:-0};" > www/version.js
python3 - <<'PY'
p = 'www/index.html'
s = open(p, encoding='utf-8').read()
tag = '<script src="logic.js"></script>'
assert s.count(tag) == 1
s = s.replace(tag, tag + '\n<script src="version.js"></script>\n<script src="native.js"></script>')
open(p, 'w', encoding='utf-8').write(s)
PY
echo "www ready"
