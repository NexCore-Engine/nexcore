#!/usr/bin/env bash
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "============================================================"
echo "  NexCore v2.0 - One-Click Installer for SillyTavern"
echo "============================================================"

if ! command -v node >/dev/null 2>&1; then
    echo "[ERROR] Node.js not found in PATH. Please install Node.js v22.16+ first."
    exit 1
fi

NODE_MAJ="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [ "${NODE_MAJ}" -lt 22 ]; then
    echo "[WARN] Node.js v22+ is recommended for built-in SQLite (found $(node -v))."
fi

DETECTED_ST=""
for CAND in \
    "$PKG_DIR/../../../../.." \
    "$PKG_DIR" \
    "$PWD" \
    "$PKG_DIR/.." \
    "$PKG_DIR/../SillyTavern"
do
    if [ -d "$CAND" ]; then
        ABS_CAND="$(cd "$CAND" && pwd)"
        if [ -f "$ABS_CAND/config.yaml" ] && { [ -f "$ABS_CAND/server.js" ] || [ -f "$ABS_CAND/package.json" ]; }; then
            DETECTED_ST="$ABS_CAND"
            break
        fi
    fi
done

ST_DIR="${1:-}"
if [ -z "$ST_DIR" ]; then
    echo "Note: Directory paths are case-sensitive on Linux (e.g. /home/user/SillyTavern)."
    if [ -n "$DETECTED_ST" ]; then
        echo "Detected SillyTavern at: $DETECTED_ST"
        read -r -p "Press Enter to use detected path, or type a different path: " USER_ST
        ST_DIR="${USER_ST:-$DETECTED_ST}"
    else
        read -r -p "Enter full path to your SillyTavern folder: " ST_DIR
    fi
fi
ST_DIR="${ST_DIR%/}"

if [ ! -d "$ST_DIR" ]; then
    echo "[ERROR] Directory '$ST_DIR' not found (check spelling and case-sensitivity). Aborting."
    exit 1
fi
if [ ! -f "$ST_DIR/config.yaml" ]; then
    echo "[ERROR] Could not find config.yaml in '$ST_DIR'. Aborting."
    exit 1
fi

echo "[1/4] Checking server plugin at '$ST_DIR/plugins/nexcore'..."
if [ -d "$PKG_DIR/plugins/nexcore" ]; then
    SRC_PLUG="$(cd "$PKG_DIR/plugins/nexcore" && pwd)"
    DST_PLUG="$ST_DIR/plugins/nexcore"
    if [ "$SRC_PLUG" != "$DST_PLUG" ]; then
        mkdir -p "$DST_PLUG"
        cp -a "$SRC_PLUG/." "$DST_PLUG/"
        echo "      Copied plugins/nexcore."
    else
        echo "      Already in target plugins/nexcore; skipping self-copy."
    fi
elif [ -d "$ST_DIR/plugins/nexcore" ]; then
    echo "      Using existing '$ST_DIR/plugins/nexcore'."
else
    echo "[ERROR] plugins/nexcore not found in '$PKG_DIR' or '$ST_DIR/plugins/nexcore'."
    exit 1
fi

echo "[2/4] Checking client extension at '$ST_DIR/public/scripts/extensions/third-party/nexcore'..."
DST_EXT="$ST_DIR/public/scripts/extensions/third-party/nexcore"
if [ -d "$PKG_DIR/public/scripts/extensions/third-party/nexcore" ]; then
    SRC_EXT="$(cd "$PKG_DIR/public/scripts/extensions/third-party/nexcore" && pwd)"
    if [ "$SRC_EXT" != "$DST_EXT" ]; then
        mkdir -p "$DST_EXT"
        cp -a "$SRC_EXT/." "$DST_EXT/"
        echo "      Copied public/scripts/extensions/third-party/nexcore."
    else
        echo "      Already in target extension folder; skipping self-copy."
    fi
elif [ "$PKG_DIR" = "$DST_EXT" ]; then
    echo "      Running from target extension folder; skipping self-copy."
else
    echo "[WARN] Client extension source not found in '$PKG_DIR'; keeping existing target if present."
fi
DST_WS="$ST_DIR/public/scripts/extensions/third-party/nexcore-v1-stage"
if [ -d "$PKG_DIR/public/scripts/extensions/third-party/nexcore-v1-stage" ]; then
    SRC_WS="$(cd "$PKG_DIR/public/scripts/extensions/third-party/nexcore-v1-stage" && pwd)"
    if [ "$SRC_WS" != "$DST_WS" ]; then
        mkdir -p "$DST_WS"
        cp -a "$SRC_WS/." "$DST_WS/"
        echo "      Copied public/scripts/extensions/third-party/nexcore-v1-stage (NexCore Workspace)."
    fi
fi

echo "[3/4] Installing plugin dependencies (npm install)..."
echo "      This may take 30-60 seconds on first run..."
(
    cd "$ST_DIR/plugins/nexcore" || exit 1
    NPM_LOG="$(mktemp)"
    npm install --no-audit --no-fund --loglevel=error >"$NPM_LOG" 2>&1 &
    NPM_PID=$!
    START_TS=$(date +%s)
    SPIN='|/-\'
    I=0
    while kill -0 "$NPM_PID" 2>/dev/null; do
        NOW_TS=$(date +%s)
        ELAPSED=$((NOW_TS - START_TS))
        CH="${SPIN:$((I % 4)):1}"
        printf "\r      Installing packages... %s %ds   " "$CH" "$ELAPSED"
        I=$((I + 1))
        sleep 0.25
    done
    NPM_RC=0
    wait "$NPM_PID" || NPM_RC=$?
    END_TS=$(date +%s)
    ELAPSED=$((END_TS - START_TS))
    if [ "$NPM_RC" -eq 0 ]; then
        printf "\r      npm install completed in %ds.          \n" "$ELAPSED"
        rm -f "$NPM_LOG"
    else
        printf "\r      npm install failed after %ds.          \n" "$ELAPSED"
        cat "$NPM_LOG"
        rm -f "$NPM_LOG"
        exit "$NPM_RC"
    fi
)

echo "[4/4] Enabling server plugins in config.yaml..."
if grep -qE '^\s*enableServerPlugins:' "$ST_DIR/config.yaml"; then
    sed -i.bak 's/enableServerPlugins:[[:space:]]*false/enableServerPlugins: true/g' "$ST_DIR/config.yaml"
    rm -f "$ST_DIR/config.yaml.bak"
else
    printf '\nenableServerPlugins: true\n' >> "$ST_DIR/config.yaml"
fi

echo "============================================================"
echo "  NexCore v2.0 installed cleanly!"
echo "  - Target: $ST_DIR"
echo "  - SQLite is zero-config by default (nexcore.sqlite auto-creates on first boot)."
echo "  - Optional MariaDB: copy plugins/nexcore/.env.example to .env"
echo "  - Restart SillyTavern and confirm the badge shows SQLITE LIVE."
echo "============================================================"
