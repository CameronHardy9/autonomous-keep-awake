#!/usr/bin/env bash
# Zips the contents of extension/ (manifest.json at the top level, as the Chrome Web
# Store expects), leaving out hidden files such as .DS_Store. Prints the zip's path.
# Writes to dist/ unless OUT_DIR is set.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(node -p "require('$root/extension/manifest.json').version")"
out_dir="${OUT_DIR:-$root/dist}"
mkdir -p "$out_dir"
out="$(cd "$out_dir" && pwd)/autonomous-keep-awake-$version.zip"

rm -f "$out"
(cd "$root/extension" && zip -r -X -q "$out" . -x '.*' '*/.*')
echo "$out"
