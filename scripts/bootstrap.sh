#!/bin/sh
# Standalone one-command installer for Pot / pi-bot (M11): checks git + Node >=24.24.0 <25 || >=26.15.1 + npm,
# clones (or fast-forward updates) into PI_BOT_HOME, runs scripts/install.sh, and installs
# a user-local `pot` launcher shim without sudo or system package installs.
set -eu

REPO_URL="${PI_BOT_REPO:-https://github.com/heyhuynhgiabuu/pot.git}"
REPO_REF="${PI_BOT_REF:-}"
INSTALL_HOME="${PI_BOT_HOME:-$HOME/.local/share/pi-bot}"
BIN_DIR="${PI_BOT_BIN_DIR:-$HOME/.local/bin}"
START_AFTER=0
INSTALL_BIN=1

print_help() {
	cat <<'EOF'
Pot (pi-bot) one-command installer

Usage:
  sh scripts/bootstrap.sh [--start] [--no-bin]

Options:
  --start    Start Pot immediately after installation finishes
  --no-bin   Do not install the `pot` launcher into PI_BOT_BIN_DIR
  --help     Show this help message

Environment overrides:
  PI_BOT_HOME     Install directory (default: ~/.local/share/pi-bot)
  PI_BOT_BIN_DIR  Launcher directory (default: ~/.local/bin)
  PI_BOT_DATA     Data directory (default: <PI_BOT_HOME>/data)
  PI_BOT_REPO     Git repository URL
  PI_BOT_REF      Optional branch or tag to clone
EOF
}

for arg in "$@"; do
	case "$arg" in
		--start) START_AFTER=1 ;;
		--no-bin) INSTALL_BIN=0 ;;
		--help|-h)
			print_help
			exit 0
			;;
		*)
			echo "Error: unknown option '$arg'" >&2
			print_help >&2
			exit 1
			;;
	esac
done

linux_family() {
	if [ -r /etc/os-release ]; then
		if grep -qiE '(ubuntu|debian)' /etc/os-release; then
			echo "debian"
			return
		fi
		if grep -qiE '(fedora|rhel|centos|rocky|almalinux)' /etc/os-release; then
			echo "fedora"
			return
		fi
	fi
	echo "other"
}

print_prereq_hint() {
	os_name=$(uname -s 2>/dev/null || echo "unknown")
	echo "To install the required tools (git and Node.js 24.24.0+ or 26.15.1+):" >&2
	case "$os_name" in
		Darwin)
			echo "  brew install git node" >&2
			;;
		Linux)
			case "$(linux_family)" in
				debian)
					echo "  sudo apt-get update && sudo apt-get install -y git nodejs npm" >&2
					echo "  (If your distribution ships an older Node, install Node.js 24.24.0+ or 26.15.1+ from https://nodejs.org/ or NodeSource.)" >&2
					;;
				fedora)
					echo "  sudo dnf install -y git nodejs npm" >&2
					;;
				*)
					echo "  Install git and Node.js 24.24.0+ or 26.15.1+ from your package manager or https://nodejs.org/" >&2
					;;
			esac
			;;
		*)
			echo "  Install git and Node.js 24.24.0+ or 26.15.1+ from https://nodejs.org/" >&2
			;;
	esac
}

if ! command -v git >/dev/null 2>&1; then
	echo "Error: git is not installed." >&2
	print_prereq_hint
	exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
	echo "Error: Node.js 24.24.0+ or 26.15.1+ and npm are required." >&2
	print_prereq_hint
	exit 1
fi

# ES5 Node >=24.24.0 <25 || >=26.15.1 check so older Node prints a clear message instead of a syntax error.
if ! node -e '
var raw = String(process.versions.node || "").trim();
var m = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(raw);
if (!m) {
  console.error("Error: Could not parse Node.js version " + raw + ".");
  process.exit(1);
}
var maj = Number(m[1]);
var min = Number(m[2]);
var pat = Number(m[3]);
var ok24 = maj === 24 && min >= 24;
var ok26 = maj > 26 || (maj === 26 && (min > 15 || (min === 15 && pat >= 1)));
if (!ok24 && !ok26) {
  var shown = raw.charAt(0) === "v" ? raw : "v" + raw;
  console.error("Error: Node.js " + shown + " is not supported. Pot requires Node.js >=24.24.0 <25 || >=26.15.1.");
  process.exit(1);
}
'; then
	print_prereq_hint
	exit 1
fi

# Canonicalize relative paths to absolute paths (without creating stray dirs) so the generated shim works from any cwd.
abs_path() {
	node -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' -- "$1"
}

INSTALL_HOME=$(abs_path "$INSTALL_HOME")
BIN_DIR=$(abs_path "$BIN_DIR")
if [ -n "${PI_BOT_DATA:-}" ]; then
	PI_BOT_DATA=$(abs_path "$PI_BOT_DATA")
fi

if [ ! -e "$INSTALL_HOME" ]; then
	mkdir -p "$(dirname "$INSTALL_HOME")"
	echo "Cloning Pot into $INSTALL_HOME..."
	if [ -n "$REPO_REF" ]; then
		git clone --branch "$REPO_REF" "$REPO_URL" "$INSTALL_HOME"
	else
		git clone "$REPO_URL" "$INSTALL_HOME"
	fi
elif [ -d "$INSTALL_HOME/.git" ]; then
	if [ -n "$(git -C "$INSTALL_HOME" status --porcelain)" ]; then
		echo "Error: $INSTALL_HOME has uncommitted or untracked changes. Refusing to overwrite (no stash or reset will be run)." >&2
		exit 1
	fi
	echo "Updating existing Pot checkout at $INSTALL_HOME..."
	git -C "$INSTALL_HOME" pull --ff-only
else
	if [ -d "$INSTALL_HOME" ] && [ -z "$(ls -A "$INSTALL_HOME" 2>/dev/null)" ]; then
		echo "Cloning Pot into $INSTALL_HOME..."
		if [ -n "$REPO_REF" ]; then
			git clone --branch "$REPO_REF" "$REPO_URL" "$INSTALL_HOME"
		else
			git clone "$REPO_URL" "$INSTALL_HOME"
		fi
	else
		echo "Error: $INSTALL_HOME already exists and is not an empty directory or a Pot git checkout." >&2
		echo "Choose another location with PI_BOT_HOME=/path/to/dir and re-run." >&2
		exit 1
	fi
fi

if [ "${PI_BOT_SKIP_INSTALL:-0}" != "1" ]; then
	sh "$INSTALL_HOME/scripts/install.sh"
fi

# Single-quote a value safely for POSIX sh.
sh_quote() {
	printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

if [ "$INSTALL_BIN" -eq 1 ]; then
	mkdir -p "$BIN_DIR"
	SHIM="$BIN_DIR/pot"
	QUOTED_HOME=$(sh_quote "$INSTALL_HOME")
	{
		echo "#!/bin/sh"
		echo "# Pot launcher shim installed by scripts/bootstrap.sh"
		echo "[ -n \"\${PI_BOT_HOME:-}\" ] || PI_BOT_HOME=$QUOTED_HOME"
		echo "export PI_BOT_HOME"
		if [ -n "${PI_BOT_DATA:-}" ]; then
			QUOTED_DATA=$(sh_quote "$PI_BOT_DATA")
			echo "[ -n \"\${PI_BOT_DATA:-}\" ] || PI_BOT_DATA=$QUOTED_DATA"
			echo "export PI_BOT_DATA"
		fi
		echo "exec sh \"\$PI_BOT_HOME/scripts/pot.sh\" \"\$@\""
	} > "$SHIM"
	chmod 0755 "$SHIM"
	echo ""
	echo "Installed launcher: $SHIM"
	case ":$PATH:" in
		*":$BIN_DIR:"*) ;;
		*)
			echo "Note: $BIN_DIR is not on your PATH yet. Add this line to your shell profile (~/.zshrc or ~/.bashrc):"
			echo "  export PATH=\"$BIN_DIR:\$PATH\""
			;;
	esac
fi

echo ""
echo "Pot is ready."
if [ "$INSTALL_BIN" -eq 1 ]; then
	echo "  Start Pot:          pot start"
	echo "  Update later:       pot update"
	echo "  Check environment:  pot doctor"
	echo "  Run in background:  pot service install"
else
	echo "  Start Pot:          sh \"$INSTALL_HOME/scripts/pot.sh\" start"
fi

if [ "$START_AFTER" -eq 1 ]; then
	exec sh "$INSTALL_HOME/scripts/pot.sh" start
fi
