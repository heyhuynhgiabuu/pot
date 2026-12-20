// CLI entry for `pot login [--open] [--token-only] [--qr] [--url <https-origin>]` (M11): mints a fresh one-time sign-in link for a running
// Pot server without restarting it, writing only its HMAC-bound SHA-256 hash into `<dataDir>/state/signin/`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeQr, qrTerminal } from "../src/shared/qr.ts";
import { loadOwnerKey } from "../src/web/auth.ts";
import { parseHttpsOrigin, readRunningServer, SigninTokenStore } from "../src/web/signin-store.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
	console.log(`Usage: pot login [--open] [--token-only] [--qr] [--url <https-origin>]

Mint a fresh one-time sign-in link (valid 10 minutes) for a running Pot server
without restarting it.

Options:
  --open              Open the one-time sign-in link in your default browser
  --token-only        Print only the bare token (for pasting into the sign-in form)
  --qr                Print a scannable QR code in the terminal (uses remote URL when set)
  --url <origin>      Use this https:// origin for the printed link and QR code (must be
                      allowed by the running server via PI_BOT_EXTERNAL_URL or PI_BOT_ALLOWED_HOSTS)
  --help, -h          Show this help message`);
}

function openInBrowser(url: string): void {
	const command =
		process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
	if (!command) return;
	try {
		const child = spawn(command, [url], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	} catch {
		// Headless or missing opener: the link is already printed on stdout.
	}
}

let openBrowser = false;
let tokenOnly = false;
let showQr = false;
let explicitUrlRaw: string | undefined;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
	const arg = args[i] as string;
	if (arg === "--open") openBrowser = true;
	else if (arg === "--token-only") tokenOnly = true;
	else if (arg === "--qr") showQr = true;
	else if (arg === "--url") {
		const next = args[i + 1];
		if (!next || next.startsWith("-")) {
			console.error("Missing https:// origin after '--url'.");
			printHelp();
			process.exit(1);
		}
		explicitUrlRaw = next;
		i += 1;
	} else if (arg.startsWith("--url=")) {
		explicitUrlRaw = arg.slice("--url=".length);
		if (!explicitUrlRaw) {
			console.error("Missing https:// origin after '--url='.");
			printHelp();
			process.exit(1);
		}
	} else if (arg === "--help" || arg === "-h") {
		printHelp();
		process.exit(0);
	} else {
		console.error(`Unknown option for 'pot login': ${arg}`);
		printHelp();
		process.exit(1);
	}
}

// Validate --url before reading state or minting any token so bad input never writes a token file.
const explicitUrl = explicitUrlRaw !== undefined ? parseHttpsOrigin(explicitUrlRaw) : undefined;
if (explicitUrlRaw !== undefined && !explicitUrl) {
	console.error(
		`Invalid '--url' value: ${JSON.stringify(explicitUrlRaw)}. Expected an https:// origin without path, query, or fragment.`,
	);
	process.exit(1);
}

const dataDir = path.resolve(process.env.PI_BOT_DATA || path.join(REPO_ROOT, "data"));
const stateDir = path.join(dataDir, "state");

const running = readRunningServer(stateDir);
if (!running) {
	console.error("Pot is not running. Start it with 'pot start'.");
	process.exit(1);
}

if (!existsSync(path.join(stateDir, "owner.key"))) {
	console.error("Error: Pot owner key not found. Start Pot first with 'pot start'.");
	process.exit(1);
}

const ownerKey = loadOwnerKey(stateDir);
const token = new SigninTokenStore(stateDir, ownerKey).issue();
const link = `${running.url}/signin?token=${token}`;
const remoteOrigin = explicitUrl ?? running.secureUrl;
const remoteLink = remoteOrigin ? `${remoteOrigin}/signin?token=${token}` : undefined;
const remoteLabel =
	remoteOrigin && new URL(remoteOrigin).hostname.endsWith(".ts.net")
		? "Tailscale sign-in"
		: "Remote sign-in";

if (tokenOnly) {
	console.log(token);
} else {
	console.log(`Sign in (one-time link, valid 10 minutes): ${link}`);
	if (remoteLink) {
		console.log(`${remoteLabel} (one-time link, valid 10 minutes): ${remoteLink}`);
	}
	console.log(`Or paste this token at ${remoteOrigin ?? running.url}: ${token}`);
	if (showQr) {
		console.log("");
		console.log(qrTerminal(encodeQr(remoteLink ?? link)));
	}
}

if (openBrowser && !process.env.CI) {
	openInBrowser(link);
}
