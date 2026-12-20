#!/bin/sh
# Manual update script for pi-bot (M11): refuses on a dirty tree, fast-forward pulls,
# reinstalls dependencies, rebuilds the UI, prints old->new commit, and restarts the daemon if running here.
set -eu

NO_RESTART=0
for arg in "$@"; do
	case "$arg" in
		--no-restart)
			NO_RESTART=1
			;;
		--help|-h)
			echo "Usage: pot update [--no-restart]"
			exit 0
			;;
		*)
			echo "Unknown option for 'pot update': $arg" >&2
			exit 1
			;;
	esac
done

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd -P)
cd "$REPO_ROOT"

if ! command -v git >/dev/null 2>&1; then
	echo "Error: git is not installed." >&2
	exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
	echo "Error: node and npm must be installed. Run sh scripts/install.sh first." >&2
	exit 1
fi

TOPLEVEL=$(git rev-parse --show-toplevel 2>/dev/null || true)
REAL_ROOT=$(pwd -P)
if [ -z "$TOPLEVEL" ] || [ "$TOPLEVEL" != "$REAL_ROOT" ]; then
	echo "Error: $REPO_ROOT is not the root of a git checkout." >&2
	exit 1
fi

STATUS=$(git status --porcelain)
if [ -n "$STATUS" ]; then
	echo "Error: working tree has uncommitted or untracked changes. Refusing to update (no stash or reset will be run)." >&2
	echo "Commit, move, or remove your local changes first, then re-run sh scripts/update.sh." >&2
	exit 1
fi

OLD_FULL=$(git rev-parse HEAD)
OLD_SHORT=$(git rev-parse --short HEAD)

echo "Pulling latest changes (git pull --ff-only)..."
if ! git pull --ff-only; then
	echo "Error: git pull --ff-only failed. Resolve branch divergence manually and re-run sh scripts/update.sh." >&2
	exit 1
fi

NEW_FULL=$(git rev-parse HEAD)
NEW_SHORT=$(git rev-parse --short HEAD)

if ! sh "$REPO_ROOT/scripts/check-node.sh"; then
	echo "Upgrade Node.js and re-run sh scripts/update.sh (or pot update) to finish installing dependencies and rebuilding the UI." >&2
	exit 1
fi

echo "Reinstalling dependencies (npm ci --ignore-scripts)..."
npm ci --ignore-scripts

echo "Rebuilding web UI (npm run build:ui)..."
npm run build:ui

# A gondolin upgrade can change the default guest image, and the server refuses to start without it.
node src/sandbox/ensure-guest-assets.ts

# Changelog fragments (changelog.d/README.md): the plain-language notes added between the old and the new commit, so
# an owner who updates sees what changed without reading the git log. Only files ADDED between the two commits are
# listed, so an old fragment never reappears after the next update (they live in the tree, not in a CHANGELOG.md).
# This is a nicety AFTER a successful update, so it must never be able to abort the script: a subshell does not hide a
# failure from `set -eu` (the status propagates), hence the explicit `|| true` on the block.
if [ "$OLD_FULL" != "$NEW_FULL" ] && git cat-file -e "$NEW_FULL:changelog.d" 2>/dev/null; then
	(
		added=$(git diff --diff-filter=A --name-only "$OLD_FULL" "$NEW_FULL" -- changelog.d/ | sort) || exit 0
		[ -n "$added" ] || exit 0
		echo ""
		echo "What's new in this update:"
		printf '%s\n' "$added" | while IFS= read -r fragment; do
			[ -n "$fragment" ] || continue
			case "$fragment" in
				*.md) ;;
				*) continue ;;
			esac
			# The convention note is not a fragment.
			if [ "$fragment" = "changelog.d/README.md" ]; then
				continue
			fi
			echo "  $fragment:"
			# An unreadable fragment prints as a note and the update carries on.
			git show "$NEW_FULL:$fragment" 2>/dev/null | sed 's/^/    /' || true
		done
	) || true
fi

echo ""
if [ "$OLD_FULL" = "$NEW_FULL" ]; then
	echo "Already up to date at $NEW_SHORT (dependencies and UI rebuilt)."
else
	echo "Updated: $OLD_SHORT -> $NEW_SHORT"
fi
if [ "$NO_RESTART" -eq 1 ]; then
	echo "Skipped background service restart (--no-restart). Run 'pot service restart' when ready."
else
	restart_rc=0
	node "$REPO_ROOT/scripts/service-cli.ts" restart --if-running || restart_rc=$?
	if [ "$restart_rc" -eq 0 ]; then
		:
	elif [ "$restart_rc" -eq 2 ]; then
		echo "Reminder: if Pot is running in a terminal, restart it (Ctrl+C and 'pot start'), or run 'pot service restart' for the background service."
	else
		echo "Warning: update finished, but restarting the background service failed. Run 'pot service restart' manually." >&2
		exit 1
	fi
fi
