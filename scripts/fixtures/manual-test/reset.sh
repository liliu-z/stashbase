#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
DEFAULT_DIR="$REPO_ROOT/test/manual-test-run"
TARGET_DIR="${1:-$DEFAULT_DIR}"
SENTINEL=".stashbase-manual-test-workspace"

if [ -e "$TARGET_DIR" ]; then
  if [ ! -d "$TARGET_DIR" ]; then
    echo "Refusing to overwrite non-directory path: $TARGET_DIR" >&2
    exit 1
  fi
  # Refuse to wipe any non-empty directory that was not created by this script.
  if [ -n "$(ls -A "$TARGET_DIR" 2>/dev/null)" ] && [ ! -f "$TARGET_DIR/$SENTINEL" ]; then
    echo "Refusing to reset non-empty directory without $SENTINEL: $TARGET_DIR" >&2
    echo "Pass an empty directory, a previous manual-test-run directory, or omit the path to use $DEFAULT_DIR." >&2
    exit 1
  fi
  rm -rf "$TARGET_DIR"
fi

mkdir -p "$TARGET_DIR"
cp -R "$SCRIPT_DIR/template/." "$TARGET_DIR/"
for guide in PLAYBOOK SCENARIOS; do
  cp "$SCRIPT_DIR/$guide.md" "$TARGET_DIR/$guide.md"
  if [ -f "$SCRIPT_DIR/$guide.zh.md" ]; then
    cp "$SCRIPT_DIR/$guide.zh.md" "$TARGET_DIR/$guide.zh.md"
  fi
done
printf 'stashbase-manual-test-workspace\n' > "$TARGET_DIR/$SENTINEL"

echo "Prepared clean manual test workspace at: $TARGET_DIR"
echo "Note: reset.sh resets fixture files only (reuses your existing dev logins and registered projects)."
echo "For a clean factory profile (fresh Onboarding / empty Recent list), run: pnpm dev:fresh"
