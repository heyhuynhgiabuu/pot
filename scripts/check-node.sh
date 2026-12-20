#!/bin/sh
# Shared Node.js and npm prerequisite + semver floor check for scripts/install.sh and scripts/update.sh.
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)
cd "$REPO_ROOT"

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

print_node_install_hint() {
	os_name=$(uname -s 2>/dev/null || echo "unknown")
	echo "To install Node.js 24.24.0+ or 26.15.1+ (and npm):" >&2
	case "$os_name" in
		Darwin)
			echo "  brew install node" >&2
			;;
		Linux)
			case "$(linux_family)" in
				debian)
					echo "  sudo apt-get update && sudo apt-get install -y nodejs npm" >&2
					echo "  (If your distribution ships an older Node, install Node.js 24.24.0+ or 26.15.1+ from https://nodejs.org/ or NodeSource.)" >&2
					;;
				fedora)
					echo "  sudo dnf install -y nodejs npm" >&2
					;;
				*)
					echo "  Install Node.js 24.24.0+ or 26.15.1+ and npm from your package manager or https://nodejs.org/" >&2
					;;
			esac
			;;
		*)
			echo "  Install Node.js 24.24.0+ or 26.15.1+ and npm from https://nodejs.org/" >&2
			;;
	esac
}

if ! command -v node >/dev/null 2>&1; then
	echo "Error: Node.js is not installed. pi-bot requires Node.js >=24.24.0 <25 || >=26.15.1." >&2
	print_node_install_hint
	exit 1
fi

# Check Node version against package.json engines.node if present, otherwise >=24.24.0 <25 || >=26.15.1.
# Written in ES5 so even an older Node prints a clean message instead of a syntax error.
if ! node -e '
var fs = require("fs");
var req = ">=24.24.0 <25 || >=26.15.1";
try {
  var pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  if (pkg && pkg.engines && typeof pkg.engines.node === "string" && pkg.engines.node.trim()) {
    req = pkg.engines.node.trim();
  }
} catch (e) {}

function parseVer(s) {
  var m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(String(s || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)];
}

function cmp(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function matchComp(ver, comp) {
  var m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comp.trim());
  if (!m) return false;
  var op = m[1] || "=";
  var target = parseVer(m[2]);
  if (!target) return false;
  if (op === "^") {
    if (cmp(ver, target) < 0) return false;
    var upper = target[0] > 0 ? [target[0] + 1, 0, 0] : (target[1] > 0 ? [0, target[1] + 1, 0] : [0, 0, target[2] + 1]);
    return cmp(ver, upper) < 0;
  }
  if (op === "~") {
    if (cmp(ver, target) < 0) return false;
    return cmp(ver, [target[0], target[1] + 1, 0]) < 0;
  }
  var c = cmp(ver, target);
  if (op === ">=") return c >= 0;
  if (op === ">") return c > 0;
  if (op === "<=") return c <= 0;
  if (op === "<") return c < 0;
  return c === 0;
}

var rawCur = String(process.versions.node || "").trim();
var curMatch = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(rawCur);
if (!curMatch) {
  console.error("Error: Could not parse Node.js version " + rawCur + ".");
  process.exit(1);
}
var cur = [Number(curMatch[1]), Number(curMatch[2]), Number(curMatch[3])];
var clauses = req.split("||");
var ok = false;
for (var i = 0; i < clauses.length; i++) {
  var parts = clauses[i].trim().split(/\s+/);
  var all = true;
  for (var j = 0; j < parts.length; j++) {
    if (parts[j] && !matchComp(cur, parts[j])) { all = false; break; }
  }
  if (all && parts.length > 0 && parts[0]) { ok = true; break; }
}
if (!ok) {
  var shown = rawCur.charAt(0) === "v" ? rawCur : "v" + rawCur;
  console.error("Error: Node.js " + shown + " is not supported. pi-bot requires " + req + " (Node.js 24.24.0+ or 26.15.1+ recommended).");
  process.exit(1);
}
'; then
	print_node_install_hint
	exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
	echo "Error: npm is not installed. pi-bot needs npm to install dependencies and build the UI." >&2
	print_node_install_hint
	exit 1
fi
