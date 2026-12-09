// Shared headless Chrome discovery and launch flags for scripts/*-browser.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";

const MACOS_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const LINUX_CANDIDATES = [
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/opt/google/chrome/chrome",
];

function isExecutable(filePath: string): boolean {
	try {
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function findInPath(name: string): string | undefined {
	const pathEnv = process.env.PATH ?? "";
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, name);
		if (existsSync(full) && isExecutable(full)) return full;
	}
	return undefined;
}

function resolveCandidate(candidate: string): string | undefined {
	if (candidate.includes("/") || candidate.includes(path.sep)) {
		return existsSync(candidate) ? candidate : undefined;
	}
	return findInPath(candidate);
}

/** Locate Chrome/Chromium, honouring CHROME_PATH and keeping macOS local behaviour unchanged. */
export function findChrome(): string {
	const override = process.env.CHROME_PATH?.trim();
	if (override) {
		return resolveCandidate(override) ?? override;
	}
	if (process.platform === "darwin") {
		if (existsSync(MACOS_CHROME)) return MACOS_CHROME;
		for (const candidate of ["google-chrome", "chromium"]) {
			const found = resolveCandidate(candidate);
			if (found) return found;
		}
		return MACOS_CHROME;
	}
	for (const candidate of LINUX_CANDIDATES) {
		const found = resolveCandidate(candidate);
		if (found) return found;
	}
	throw new Error("Could not find Chrome/Chromium; install google-chrome or set CHROME_PATH");
}

/** Build headless Chrome launch arguments; adds Linux sandbox/shm flags on Linux runners. */
export function chromeArgs(profileDir: string, extraArgs: string[] = []): string[] {
	const args = [
		"--headless=new",
		"--remote-debugging-port=0",
		`--user-data-dir=${profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-gpu",
	];
	if (process.platform === "linux") {
		args.push(
			"--no-sandbox",
			"--disable-dev-shm-usage",
			"--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
		);
	}
	args.push(...extraArgs, "about:blank");
	return args;
}

/** Spawn headless Chrome with a temporary user-data-dir and return the child process. */
export function spawnChrome(profileDir: string, extraArgs: string[] = []): ChildProcess {
	return spawn(findChrome(), chromeArgs(profileDir, extraArgs), { stdio: "ignore" });
}

/** Wait up to `timeoutMs` for Chrome to write a non-empty port to `DevToolsActivePort`. */
export async function waitForChromePort(
	profileDir: string,
	chrome?: ChildProcess,
	timeoutMs = 30_000,
): Promise<string> {
	const file = path.join(profileDir, "DevToolsActivePort");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (existsSync(file)) {
			const port = (readFileSync(file, "utf8").split("\n")[0] ?? "").trim();
			if (port !== "") return port;
		}
		if (chrome && (chrome.exitCode !== null || chrome.signalCode !== null)) {
			throw new Error(
				`Chrome exited before opening a debugging port (code=${chrome.exitCode}, signal=${chrome.signalCode})`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error("Chrome never opened a debugging port");
}
