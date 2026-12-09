// Headless-Chrome `--dump-dom` runner shared by test/web/*-browser.test.ts: a fresh profile per attempt and at most
// one retry, and only when the run itself stalled — the exec rejected (timeout, non-zero exit, signal), the dump was
// empty, or the dump is an incomplete skeleton missing the page's completion marker (its script never finished before
// Chrome dumped). A dump that carries the marker is the page's real answer, wrong values and ERROR reports included,
// and fails or passes without a retry. Also the bounded non-blocking temp-dir cleanup Chrome's late-released profile
// locks need, and the find-Chrome-or-skip dance every browser test starts with.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { chromeArgs, findChrome } from "../../scripts/chrome.ts";

const execFileAsync = promisify(execFile);

/** One Chrome invocation's captured output. */
export type ChromeOutput = { stdout: string; stderr: string };

/** The low-level Chrome invocation seam, injected by tests so the stall/retry logic runs without a browser. */
export type ChromeExec = (
	chrome: string,
	args: string[],
	timeoutMs: number,
) => Promise<ChromeOutput>;

/** What `dumpDom` needs for one page load: where, what proves completion, and how to report a retry. */
export type DumpDomOptions = {
	/** The Chrome/Chromium binary path, as `findChrome` returned it. */
	chrome: string;
	/** The page URL Chrome dumps, usually a `file:` URL of the fixture's index.html. */
	url: string;
	/** A directory that already exists; each attempt gets a fresh `profile-*` subdirectory inside it. */
	workDir: string;
	/** The completion marker: present in the dump only when the page script ran to its end. */
	readyPattern: RegExp;
	/** Extra Chrome flags after `--dump-dom`, e.g. `["--virtual-time-budget=8000"]`. */
	extraArgs?: string[];
	/** execFile timeout per attempt, default 30s. */
	timeoutMs?: number;
	/** Receives the human-readable line when a stalled first attempt is retried (usually `t.diagnostic`). */
	diagnostic?: (message: string) => void;
	/** Test seam replacing the real execFile call. */
	exec?: ChromeExec;
};

type Attempt = { kind: "done"; stdout: string } | { kind: "stalled"; summary: string };

/** The Chrome binary's path, or `undefined` after `t.skip` when no Chrome/Chromium is installed. */
export function findChromeOrSkip(t: TestContext): string | undefined {
	let chrome: string;
	try {
		chrome = findChrome();
	} catch {
		t.skip("Chrome is not installed");
		return undefined;
	}
	if (!existsSync(chrome)) {
		t.skip(`Chrome not found at ${chrome}`);
		return undefined;
	}
	return chrome;
}

/**
 * The page's DOM after Chrome finished it. Retries once with a fresh profile ONLY on a runner stall; a dump carrying
 * `readyPattern` is returned as-is even when the page reported an error, so real failures are never hidden. Throws when
 * both attempts stall.
 */
export async function dumpDom(options: DumpDomOptions): Promise<string> {
	const exec = options.exec ?? execChrome;
	const first = await attemptOnce(options, exec, 1);
	if (first.kind === "done") return first.stdout;
	options.diagnostic?.(
		`First Chrome run stalled (${first.summary}); retrying once with a fresh profile`,
	);
	const second = await attemptOnce(options, exec, 2);
	if (second.kind === "done") return second.stdout;
	throw new Error(
		`Chrome --dump-dom stalled twice: first attempt ${first.summary}; second attempt ${second.summary}`,
	);
}

/**
 * Remove a fixture temp dir without throwing: Chrome's helper processes can outlive the dump and keep the profile
 * locked, so the removal is retried for a bounded 25 x 200ms. Returns a warning string when the dir survives,
 * `undefined` when it is gone.
 */
export async function removeTempDir(dir: string): Promise<string | undefined> {
	for (let attempt = 1; attempt <= 25; attempt++) {
		try {
			await rm(dir, { recursive: true, force: true });
			return undefined;
		} catch (error) {
			if (attempt === 25) {
				const detail =
					error instanceof Error
						? error.message.split("\n")[0]?.trim() || "unknown error"
						: String(error);
				return `Could not remove temp dir ${dir}: ${detail}`;
			}
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}
	return undefined;
}

async function execChrome(
	chrome: string,
	args: string[],
	timeoutMs: number,
): Promise<ChromeOutput> {
	const { stdout, stderr } = await execFileAsync(chrome, args, {
		timeout: timeoutMs,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { stdout, stderr };
}

async function attemptOnce(
	options: DumpDomOptions,
	exec: ChromeExec,
	attempt: number,
): Promise<Attempt> {
	const profile = mkdtempSync(path.join(options.workDir, `profile-${attempt}-`));
	// about:blank and the debugging port go: the dumped page replaces them, and the port would race other Chrome instances.
	const args = chromeArgs(profile, ["--dump-dom", ...(options.extraArgs ?? [])]).filter(
		(arg) => arg !== "about:blank" && !arg.startsWith("--remote-debugging-port"),
	);
	const timeoutMs = options.timeoutMs ?? 30_000;
	const started = Date.now();
	try {
		const { stdout, stderr } = await exec(options.chrome, [...args, options.url], timeoutMs);
		const elapsed = `${Date.now() - started}ms`;
		const detail = `${elapsed}, ${stdout.length} bytes${stderrSnippet(stderr)}`;
		if (stdout.trim() === "") return { kind: "stalled", summary: `empty DOM dump after ${detail}` };
		if (!options.readyPattern.test(stdout)) {
			return {
				kind: "stalled",
				summary: `dump without the completion marker ${options.readyPattern} after ${detail}`,
			};
		}
		return { kind: "done", stdout };
	} catch (error) {
		const rawStdout = (error as { stdout?: unknown }).stdout;
		const stdoutLen = typeof rawStdout === "string" ? `, ${rawStdout.length} bytes` : "";
		return {
			kind: "stalled",
			summary: `${describeExecError(error)} after ${Date.now() - started}ms${stdoutLen}${stderrSnippet(readStderr(error))}`,
		};
	}
}

function readStderr(error: unknown): string {
	return (error as { stderr?: string }).stderr ?? "";
}

function stderrSnippet(stderr: string): string {
	const first = stderr
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line !== "");
	if (first === undefined) return "";
	const clipped = first.length > 120 ? `${first.slice(0, 117)}...` : first;
	return `, stderr: ${clipped}`;
}

function describeExecError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const failure = error as Error & {
		killed?: boolean;
		signal?: NodeJS.Signals | null;
		code?: number | string | null;
	};
	if (failure.killed) return `timed out${failure.signal ? ` (${failure.signal})` : ""}`;
	if (typeof failure.code === "number") return `exited with code ${failure.code}`;
	if (failure.signal) return `killed by ${failure.signal}`;
	const first = error.message.split("\n")[0]?.trim() || "unknown error";
	return first.length > 100 ? `${first.slice(0, 97)}...` : first;
}
