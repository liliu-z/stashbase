#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DEFAULT_DIR="$REPO_ROOT/test/detective-case-run"
TARGET_DIR="${1:-$DEFAULT_DIR}"
SENTINEL=".stashbase-detective-case-workspace"

if [ -e "$TARGET_DIR" ]; then
  if [ ! -d "$TARGET_DIR" ]; then
    echo "Refusing to overwrite non-directory path: $TARGET_DIR" >&2
    exit 1
  fi
  if [ -n "$(ls -A "$TARGET_DIR" 2>/dev/null)" ] && [ ! -f "$TARGET_DIR/$SENTINEL" ]; then
    echo "Refusing to reset non-empty directory without $SENTINEL: $TARGET_DIR" >&2
    exit 1
  fi
  rm -rf "$TARGET_DIR"
fi

mkdir -p "$TARGET_DIR"
cp -R "$SCRIPT_DIR/template/." "$TARGET_DIR/"
printf 'stashbase-detective-case-workspace\n' > "$TARGET_DIR/$SENTINEL"

echo "Prepared clean detective case workspace at: $TARGET_DIR"
echo "Open project in StashBase: $TARGET_DIR/blackwood-estate"
echo "Start by opening: index.html (root)"
echo "External drop envelope (for Act 4): $TARGET_DIR/神秘信封"
