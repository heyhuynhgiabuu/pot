// CLI entry for `pot login [--open] [--token-only]` (M11): mints a fresh one-time sign-in link for a running Pot
// server without restarting it, writing only its HMAC-bound SHA-256 hash into `<dataDir>/state/signin/`.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOwnerKey } from "../src/web/auth.ts";
import { readRunningServer, SigninTokenStore } from "../src/web/signin-store.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
	console.log(`Usage: pot login [--open] [--token-only]

Mint a fresh one-time sign-in link (valid 10 minutes) for a running Pot server
without restarting it.

Options:
  --open        Open the one-time sign-in link in your default browser
  --token-only  Print only the bare token (for pasting into the sign-in form)
  --help, -h    Show this help message`);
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
for (const arg of process.argv.slice(2)) {
	if (arg === "--open") openBrowser = true;
	else if (arg === "--token-only") tokenOnly = true;
	else if (arg === "--help" || arg === "-h") {
		printHelp();
		process.exit(0);
	} else {
		console.error(`Unknown option for 'pot login': ${arg}`);
		printHelp();
		process.exit(1);
	}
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

if (tokenOnly) {
	console.log(token);
} else {
	console.log(`Sign in (one-time link, valid 10 minutes): ${link}`);
	console.log(`Or paste this token at ${running.url}: ${token}`);
}

if (openBrowser && !process.env.CI) {
	openInBrowser(link);
}
