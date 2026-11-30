#!/usr/bin/env bash
# Fetch the pinned llama.cpp macOS arm64 release into app/resources/llama/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VER="$(tr -d '[:space:]' < "$ROOT/llama.version")"
DEST="$ROOT/app/resources/llama"
STAMP="$DEST/.version"

if [[ -x "$DEST/llama-server" && -f "$STAMP" && "$(cat "$STAMP")" == "$VER" ]]; then
  echo "llama.cpp $VER already present in $DEST"
  exit 0
fi

URL="https://github.com/ggml-org/llama.cpp/releases/download/${VER}/llama-${VER}-bin-macos-arm64.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "Downloading $URL"
curl -fL --retry 3 -o "$TMP/llama.tar.gz" "$URL"

rm -rf "$DEST"
mkdir -p "$DEST"
tar -xzf "$TMP/llama.tar.gz" -C "$DEST" --strip-components=1

# Keep only llama-server and the dylibs.
find "$DEST" -mindepth 1 -maxdepth 1 \( -type f -o -type l \) \
  ! -name 'llama-server' ! -name '*.dylib' -delete
find "$DEST" -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} +

xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

# Contingency: add @executable_path rpath only when dylibs fail to resolve and
# the binary does not already carry that rpath.
if ! "$DEST/llama-server" --version >/dev/null 2>&1; then
  if otool -l "$DEST/llama-server" >"$TMP/otool.txt" 2>/dev/null; then
    if ! grep -A2 LC_RPATH "$TMP/otool.txt" | grep -q 'path @executable_path '; then
      install_name_tool -add_rpath @executable_path "$DEST/llama-server"
      codesign --force -s - "$DEST/llama-server"
    fi
  else
    echo "warning: llama-server failed to start and otool is unavailable; cannot add rpath" >&2
  fi
fi

echo "$VER" > "$STAMP"
echo "llama.cpp $VER installed into $DEST"
