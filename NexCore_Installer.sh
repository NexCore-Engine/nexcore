#!/usr/bin/env bash
set -euo pipefail

echo "========================================================"
echo "  NexCore Installer for SillyTavern"
echo "========================================================"
echo

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ST_DIR=""

CANDIDATE="$(cd "$SRC/../../../../.." 2>/dev/null && pwd || true)"
if [[ -n "$CANDIDATE" && -f "$CANDIDATE/server.js" ]]; then
    ST_DIR="$CANDIDATE"
    echo "Auto-detected SillyTavern at: $ST_DIR"
else
    read -r -p "Enter path to your SillyTavern folder: " ST_DIR
    ST_DIR="${ST_DIR/#\~/$HOME}"
    ST_DIR="${ST_DIR%/}"
fi

if [[ ! -f "$ST_DIR/server.js" ]]; then
    echo
    echo "[ERROR] Could not find server.js in: $ST_DIR"
    echo "Make sure you pointed to your main SillyTavern folder."
    exit 1
fi

echo
echo "[1/3] Copying server plugin to plugins/nexcore/ ..."
mkdir -p "$ST_DIR/plugins/nexcore"
cp -r "$SRC/plugins/nexcore/." "$ST_DIR/plugins/nexcore/"

echo "[2/3] Copying client extension to public/scripts/extensions/third-party/nexcore/ ..."
mkdir -p "$ST_DIR/public/scripts/extensions/third-party/nexcore"
cp -r "$SRC/public/scripts/extensions/third-party/nexcore/." "$ST_DIR/public/scripts/extensions/third-party/nexcore/"

echo "[3/3] Installing Node.js dependencies in plugins/nexcore/ ..."
if [[ -f "$ST_DIR/plugins/nexcore/package.json" ]]; then
    (cd "$ST_DIR/plugins/nexcore" && npm install)
fi

echo
echo "========================================================"
echo "  Done! Next steps:"
echo "  1. Open $ST_DIR/config.yaml"
echo "  2. Set: enableServerPlugins: true"
echo "  3. Restart SillyTavern"
echo "  4. Open Extensions -> NexCore in ST to verify SQLITE LIVE"
echo "========================================================"