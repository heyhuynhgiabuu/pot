#!/bin/sh
# Everyday launcher CLI for Pot / pi-bot (M11): start, login, update, doctor, service, version.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT="${PI_BOT_HOME:-$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)}"

if [ ! -f "$REPO_ROOT/package.json" ]; then
	echo "Error: Pot installation not found at $REPO_ROOT (package.json missing)." >&2
	exit 1
fi

print_help() {
	cat <<'EOF'
Pot (pi-bot) — everyday launcher

Usage:
  pot [start] [--no-open]   Start Pot and open the one-time sign-in link in your browser
  pot login [--open] [--token-only] [--qr] [--url <https-origin>]
                            Mint a fresh one-time sign-in link without restarting Pot
  pot update [--no-restart] Pull latest updates, reinstall dependencies, rebuild UI, and restart daemon if running
  pot doctor                Check Node, sandbox/VM preflight, UI build, and service status
  pot service <cmd>         Manage background service (start | stop | restart | status | logs [-f] [-n <lines>] | install | uninstall)
  pot backup <dest-dir>     Create an atomic snapshot of Pot's data directory (secrets excluded by default)
  pot restore <backup-dir>  Restore a snapshot into Pot's data directory (requires Pot to be stopped)
  pot vm <status|reset>     Inspect or reset per-bot VM rootfs disks (keeps workspace & chat)
  pot version               Show the installed Pot version
  pot help                  Show this help message
EOF
}

cmd="${1:-start}"
if [ $# -gt 0 ]; then
	shift
fi

case "$cmd" in
	start)
		open_flag="--open"
		for arg in "$@"; do
			case "$arg" in
				--no-open)
					open_flag=""
					;;
				--help|-h)
					print_help
					exit 0
					;;
				*)
					echo "Unknown option for 'pot start': $arg" >&2
					exit 1
					;;
			esac
		done
		cd "$REPO_ROOT"
		if [ ! -f "$REPO_ROOT/dist/ui/ui-manifest.json" ]; then
			echo "Building web UI..."
			npm run build:ui
		fi
		if [ -n "$open_flag" ] && [ -z "${CI:-}" ]; then
			exec node src/server.ts --open
		fi
		exec node src/server.ts
		;;
	login)
		cd "$REPO_ROOT"
		exec node "$REPO_ROOT/scripts/login-cli.ts" "$@"
		;;
	update)
		exec sh "$REPO_ROOT/scripts/update.sh" "$@"
		;;
	doctor)
		cd "$REPO_ROOT"
		echo "Pot version: $(node -e 'import("./src/core/version.ts").then((m) => console.log(m.formatVersion(m.packageVersion(), m.gitShortCommit())))')"
		echo "Install dir:  $REPO_ROOT"
		echo "Data dir:     ${PI_BOT_DATA:-$REPO_ROOT/data}"
		echo "Node:         $(node -v)"
		if [ -f "$REPO_ROOT/dist/ui/ui-manifest.json" ]; then
			echo "Web UI build: ready"
		else
			echo "Web UI build: missing (run 'npm run build:ui' or 'pot start')"
		fi
		echo ""
		echo "Sandbox preflight:"
		node "$REPO_ROOT/src/sandbox/preflight-cli.ts"
		echo ""
		echo "VM disks:"
		node "$REPO_ROOT/scripts/vm-cli.ts" status
		echo ""
		echo "Background service:"
		node "$REPO_ROOT/scripts/service-cli.ts" status
		;;
	service)
		cd "$REPO_ROOT"
		exec node "$REPO_ROOT/scripts/service-cli.ts" "$@"
		;;
	backup|restore)
		exec node "$REPO_ROOT/scripts/backup-cli.ts" "$cmd" "$@"
		;;
	vm)
		exec node "$REPO_ROOT/scripts/vm-cli.ts" "$@"
		;;
	version|--version|-v)
		cd "$REPO_ROOT"
		node -e 'import("./src/core/version.ts").then((m) => console.log(m.formatVersion(m.packageVersion(), m.gitShortCommit())))'
		;;
	help|--help|-h)
		print_help
		;;
	*)
		echo "Unknown command: $cmd" >&2
		echo "" >&2
		print_help >&2
		exit 1
		;;
esac
