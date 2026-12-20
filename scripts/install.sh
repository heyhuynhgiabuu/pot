#!/bin/sh
# One-command checkout installer for pi-bot (M11): verifies Node, host/sandbox preflight,
# installs npm dependencies cleanly, builds the UI, and prints start & data instructions.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)
cd "$REPO_ROOT"

if [ ! -f "$REPO_ROOT/package.json" ]; then
	echo "Error: package.json not found in $REPO_ROOT. Run this script from inside a pi-bot checkout." >&2
	exit 1
fi

sh "$REPO_ROOT/scripts/check-node.sh"

echo "Checking host and sandbox requirements..."
node src/sandbox/preflight-cli.ts

echo "Installing npm dependencies (npm ci --ignore-scripts)..."
npm ci --ignore-scripts

echo "Building web UI (npm run build:ui)..."
npm run build:ui

echo "Checking Gondolin guest VM image..."
node src/sandbox/ensure-guest-assets.ts

DATA_DIR="${PI_BOT_DATA:-$REPO_ROOT/data}"
echo ""
echo "Install complete."
echo "  Data directory: $DATA_DIR (override with PI_BOT_DATA)"
echo "  Start web UI:   npm run serve"
echo "  Start REPL:     npm start"
