#!/usr/bin/env bash
# Screenshots every concept in three views (chat, menu open, load states) into shots/.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p shots
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
for f in "${@:-[a-e]-*.html}"; do
  for f2 in $f; do
    base="${f2%.html}"
    for view in chat menu states; do
      q=""; [ "$view" != chat ] && q="?$view"
      "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
        --window-size=1440,900 --virtual-time-budget=1500 \
        --screenshot="shots/$base-$view.png" "file://$PWD/$f2$q" >/dev/null 2>&1
    done
    echo "shot $base"
  done
done
