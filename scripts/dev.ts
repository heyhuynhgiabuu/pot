// Runs the dev server and UI watchers with disposable data and build directories.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { watchUi } from "./build-ui.ts";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--faux")) {
	console.error("Usage: npm run dev [-- --faux]");
	process.exit(1);
}
const faux = args[0] === "--faux";
const dataDir = await mkdtemp(path.join(tmpdir(), "pibot-dev-"));
const uiDir = path.join(dataDir, "ui");
let stopWatching: (() => Promise<void>) | undefined;
let server: ChildProcess | undefined;
let killTimer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;
const stop = () => {
	if (stopping) return;
	stopping = true;
	if (server?.kill("SIGTERM")) {
		killTimer = setTimeout(() => server?.kill("SIGKILL"), 5_000).unref();
	}
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
	stopWatching = await watchUi(uiDir);
	if (!stopping) {
		const env = {
			...process.env,
			PI_BOT_DATA: dataDir,
			PI_BOT_AUTH: (!faux && process.env.PI_BOT_AUTH) || path.join(dataDir, "auth.json"),
			PI_BOT_HOST: "127.0.0.1",
			PI_BOT_PORT: process.env.PI_BOT_PORT ?? "8789",
			PI_BOT_PUBLIC_URL: "",
			...(faux ? { PI_PROVIDER: "", PI_MODEL: "" } : {}),
		};
		const entry = fileURLToPath(new URL("./dev-server.ts", import.meta.url));
		const child = spawn(process.execPath, [entry, uiDir, ...args], {
			env,
			stdio: "inherit",
			// Let the launcher forward one shutdown signal when the terminal sends Ctrl-C.
			detached: process.platform !== "win32",
		});
		server = child;
		const exitCode = await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => resolve(code ?? 1));
		});
		process.exitCode = stopping ? 0 : exitCode;
	}
} finally {
	clearTimeout(killTimer);
	try {
		await stopWatching?.();
	} finally {
		await rm(dataDir, { recursive: true, force: true });
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
