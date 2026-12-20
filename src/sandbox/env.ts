// The default sandbox environment (M0.5): one Gondolin Linux micro-VM per bot, reached
// through a pi-env daemon inside the guest (`RemoteExecutionEnv`), so CodingTools results
// match the local `NodeExecutionEnv`. Port of the verified S1 spike (spikes/s1-gondolin).
//
// The VM boots lazily: `createSandboxEnv` only runs cheap pre-flight checks and builds the
// pi-env `Connection` (lazy per its contract); the launcher process and the VM start on the
// first tool call and die with it (stdin end, SIGTERM, or daemon exit).
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
	Connection,
	RemoteError,
	RemoteExecutionEnv,
	type Transport,
	type TransportEvents,
} from "@earendil-works/pi-env";
import { type BootQueue, createBootQueue } from "./boot-queue.ts";
import { egressDirFor } from "./egress.ts";
import {
	CLOSE_TIMEOUT_MS,
	diskLockHeld,
	hostMatches,
	krunRunnerPath,
	LAUNCHER_MARKER,
	launcherCommand,
	launcherEndedLine,
	launcherReadyLine,
} from "./lib.ts";
import { hasActiveGuestImageSync } from "./pot-image.ts";
import {
	assertGlibcSupported,
	assertHostSupported,
	assertKvmUsable,
	assertQemuUsable,
	assertQemuVersion,
	linuxGlibcVersion,
	OFF_HINT,
	PreflightError,
	parseQemuVersion,
} from "./preflight.ts";

export type SandboxEnv = {
	/** ExecutionEnv for the Harness (`RemoteExecutionEnv`; results match `NodeExecutionEnv`). */
	env: RemoteExecutionEnv;
	/**
	 * Whether the launcher (and so the VM) is running right now: false before the first tool call and after the
	 * launcher exits or `close` resolves, true while it lives (also while it boots). Read from the launcher's disk
	 * lock, which only a live launcher holds — pi-env's `Connection` exposes no spawn/exit event to listen to
	 * (`node_modules/@earendil-works/pi-env/dist/connection.d.ts`: no events, its session is private).
	 */
	readonly running: boolean;
	/** Stops the daemon and the VM; resolves once the launcher process is gone. */
	close: () => Promise<void>;
};

/** Boots that wait for each other, shared by every sandbox in this process (see `boot-queue.ts`). */
const bootQueue = createBootQueue();

export type CreateSandboxEnvOptions = {
	/** Names the per-bot raw disk `<dataDir>/state/vm/<botId>.raw` and its egress channel dir. */
	botId: string;
	dataDir: string;
	/** Host directory mounted at /workspace in the guest. */
	workspace: string;
	/** HTTP(S) egress allowlist; empty means no egress, `*` means open egress. */
	allowHosts?: readonly string[];
	/** Test seam: the queue that serializes VM boots; default is the process-wide one. */
	bootQueue?: BootQueue;
};

/** `PI_BOT_ALLOW_HOSTS` contents: comma-separated host patterns; empty/absent = no egress. */
export function parseAllowHosts(raw: string | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((host) => host.trim())
		.filter(Boolean);
}

/** Most entries one bot's allowlist may hold. */
export const MAX_ALLOW_HOSTS = 64;

/**
 * Validate and normalize a per-bot allowlist (user input: CLI or API). Each entry is trimmed and lowercased and must
 * be `*` (open egress — only ever allowed as an explicit entry) or a host pattern that `hostMatches` understands:
 * letters, digits, `-`, `.` and at most 4 `*` wildcards, starting and ending with a letter, digit or `*`, with at least
 * one letter or digit (so `**`, `*.*` — open egress in disguise — are refused), at most 253 characters. Schemes, ports,
 * paths, spaces, empty entries and a trailing dot are junk. Duplicates collapse; order is kept. Throws on the first bad entry.
 */
export function validateAllowHosts(hosts: readonly unknown[]): string[] {
	if (hosts.length > MAX_ALLOW_HOSTS) {
		throw new Error(`too many hosts: at most ${MAX_ALLOW_HOSTS} entries`);
	}
	const out: string[] = [];
	for (const raw of hosts) {
		if (typeof raw !== "string") throw new Error("every host must be a string");
		const host = raw.trim().toLowerCase();
		const bad = (why: string) =>
			new Error(`invalid host ${JSON.stringify(raw.slice(0, 80))}: ${why}`);
		if (host === "") throw bad("empty entry");
		if (host !== "*") {
			if (host.length > 253) throw bad("longer than 253 characters");
			if (!/^[a-z0-9*]([a-z0-9*.-]*[a-z0-9*])?$/.test(host)) {
				throw bad(
					"use a host name or pattern such as example.com or *.example.com (no scheme, port or path)",
				);
			}
			if (host.includes("..")) throw bad("empty label");
			if (!/[a-z0-9]/.test(host)) throw bad('only "*" itself opens egress to every host');
			if (host.split("*").length > 5) throw bad("too many wildcards");
			// The pattern must be able to match a host name under the policy's own matching rules.
			if (!hostMatches(host, host.replaceAll("*", "a"))) throw bad("not a usable pattern");
		}
		if (!out.includes(host)) out.push(host);
	}
	return out;
}

export {
	assertGlibcSupported,
	assertKvmUsable,
	assertQemuUsable,
	assertQemuVersion,
	linuxGlibcVersion,
	parseQemuVersion,
};

/** Fail fast, with a clear message, when the sandbox cannot work on this machine. */
export function assertSandboxSupported(): void {
	assertHostSupported({
		platform: process.platform,
		arch: process.arch,
		vmmEnv: process.env.PI_BOT_SANDBOX_VMM,
		krunRunnerCheck: () => {
			try {
				accessSync(krunRunnerPath(), constants.X_OK);
			} catch {
				// The runner is an optional dependency: `npm ci --omit=optional` or a node_modules copied from another OS lacks it.
				throw new PreflightError(
					"runner",
					`pi-bot sandbox: krun runner for ${process.platform}/${process.arch} is missing or not executable${OFF_HINT}`,
				);
			}
		},
	});
	if (!hasActiveGuestImageSync()) {
		throw new Error(
			"pi-bot sandbox: the gondolin guest image is not installed (first use downloads ~330 MB) — " +
				"boot any gondolin VM once to fetch it, or point GONDOLIN_GUEST_DIR / POT_VM_IMAGE_DIR at built assets" +
				OFF_HINT,
		);
	}
}

/**
 * One sandbox environment for a bot: a `RemoteExecutionEnv` over a pi-env `Connection` whose
 * command boots the VM through `launcher.ts`. The guest gets a fixed environment (never the
 * host's), /workspace backed by `workspace`, and HTTP(S) egress restricted to `allowHosts`.
 * No VM is booted here; the first tool call boots it.
 */
export function createSandboxEnv(options: CreateSandboxEnvOptions): SandboxEnv {
	assertSandboxSupported();
	const botId = options.botId.replace(/[^A-Za-z0-9._-]/g, "-");
	// Absolute paths: they go into the launcher argv, which doubles as the pgrep needle that
	// close() waits on, and the launcher's cwd is not ours.
	const dataDir = path.resolve(options.dataDir);
	const workspace = path.resolve(options.workspace);
	const disk = path.join(dataDir, "state", "vm", `${botId}.raw`);
	const allowHosts = [...(options.allowHosts ?? [])];
	// The M3b channel lives beside the VM disk, in the 0700 state tree the guest never sees. The launcher creates the
	// directory when it first logs or reads a grant, so starting a VM writes nothing here.
	const egressDir = egressDirFor(dataDir, botId);
	const queue = options.bootQueue ?? bootQueue;
	const turns = bootTurns();
	let logTail = "";
	let closed = false;
	const connection = new Connection({
		// Waits for the previous VM to finish booting before spawning the launcher, so pi-env's 60 s start timeout
		// counts this boot only. Using `transport` (connection.d.ts:68, connection.js:424-447) lets us observe child
		// exit/close directly so a SIGKILLed launcher releases the boot slot immediately instead of stalling 65 s.
		transport: createLauncherTransport({
			queue,
			turns,
			isClosed: () => closed,
			command: (bootId) =>
				launcherCommand({
					workspace,
					disk,
					allowHosts,
					label: `pi-bot-${botId}`,
					egressDir,
					bootId,
				}),
		}),
		// Launcher progress (PI_BOT_DEBUG=1) and daemon stderr, as they arrive.
		onLog: (chunk) => {
			const log = readLauncherLog(logTail, chunk);
			logTail = log.tail;
			turns.end(log.bootIds);
			if (log.text) process.stderr.write(log.text);
		},
	});
	const env = new RemoteExecutionEnv({
		connection,
		id: `pi-env:${botId}`,
		cwd: "/workspace",
	});
	return {
		env,
		get running() {
			return diskLockHeld(disk);
		},
		close: async () => {
			closed = true;
			// Ends the launcher's stdin and SIGTERMs it; the launcher then closes the VM (`Connection.close` returns Promise<void> in pi-env 1.10.0, dist/connection.d.ts:124).
			await connection.close().catch(() => {});
			try {
				await waitForLauncherExit(disk);
			} finally {
				// A launcher killed before its ready line never releases its turn; after its exit the next boot may start.
				turns.endCurrent();
			}
		},
	};
}

/**
 * Builds a pi-env `Connection` transport (`node_modules/@earendil-works/pi-env/dist/connection.d.ts:37-73`,
 * matching `spawnTransport` in `connection.js:424-447`) that acquires the boot queue before spawning and releases
 * the turn immediately on `error` or `close` — preventing a SIGKILLed launcher from stalling the boot queue for 65 s.
 */
export function createLauncherTransport(options: {
	queue: BootQueue;
	turns: ReturnType<typeof bootTurns>;
	isClosed: () => boolean;
	command: (bootId: string) => readonly string[];
}): (token: string, events: TransportEvents, signal?: AbortSignal) => Promise<Transport> {
	return async (token, events, signal) => {
		if (options.isClosed() || signal?.aborted) {
			throw new Error("sandbox closed");
		}
		const acquired = options.queue.acquire();
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error("sandbox closed"));
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		let release: () => void;
		try {
			release = await Promise.race([acquired, aborted]);
		} catch (error) {
			// Release the boot-queue turn immediately if it arrives after close/abort.
			void acquired.then(
				(later) => later(),
				() => {},
			);
			throw error;
		} finally {
			if (onAbort) signal?.removeEventListener("abort", onAbort);
		}
		if (options.isClosed() || signal?.aborted) {
			release();
			throw new Error("sandbox closed");
		}
		const bootId = options.turns.begin(release);
		let command: readonly string[];
		try {
			command = options.command(bootId);
		} catch (error) {
			options.turns.end([bootId]);
			throw error;
		}
		const [program, ...args] = command;
		if (program === undefined) {
			options.turns.end([bootId]);
			throw new RemoteError({ code: "spawn_error", message: "No daemon command", lost: true });
		}
		const child = spawn(program, [...args, "serve", "--token", token], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const readyMarker = launcherReadyLine(bootId);
		let readyTail = "";
		let sawReady = false;
		let ended = false;
		const endOnce = (reason: string | RemoteError): void => {
			if (ended) return;
			ended = true;
			events.end(reason);
		};

		child.once("error", (error) => {
			options.turns.end([bootId]);
			endOnce(
				sawReady
					? "pi-env connection lost"
					: new RemoteError({ code: "spawn_error", message: error.message, lost: true }),
			);
		});
		child.stdout.on("data", (chunk: Buffer) => events.data(chunk));
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			if (!sawReady) {
				const combined = readyTail + text;
				if (combined.includes(readyMarker)) {
					sawReady = true;
					readyTail = "";
				} else {
					readyTail = combined.slice(-(readyMarker.length - 1));
				}
			}
			events.log(text);
		});
		child.once("exit", () => {
			// Ending stdin immediately ensures an orphaned launcher-vm grandchild sees EOF even if launcher.ts was SIGKILLed.
			child.stdin.end();
			if (sawReady) endOnce("pi-env connection lost");
		});
		child.once("close", (code, signal) => {
			options.turns.end([bootId]);
			endOnce(
				sawReady
					? "pi-env connection lost"
					: `pi-env exited with ${signal ? `signal ${signal}` : `code ${code}`} before it was ready`,
			);
		});
		child.stdin.on("error", () => {});
		return {
			write: (data) => {
				child.stdin.write(data);
			},
			close: () => {
				child.stdin.end();
				child.kill();
			},
		};
	};
}

/**
 * A sandbox's boot turns: each launch gets the next id, which its launcher puts in its ready and ended lines. Only the
 * current launch's line ends the turn, so a late line from an older launch (e.g. one pi-env gave up on that took
 * until its slot timed out to close) cannot end a newer one's.
 */
export function bootTurns(): {
	begin: (release: () => void) => string;
	end: (bootIds: string[]) => void;
	endCurrent: () => void;
} {
	let current: { id: string; release: () => void } | undefined;
	let count = 0;
	return {
		begin: (release) => {
			current = { id: String(++count), release };
			return current.id;
		},
		end: (bootIds) => {
			if (current && bootIds.includes(current.id)) current.release();
		},
		endCurrent: () => current?.release(),
	};
}

/** Enough of the last stderr chunk to finish a launcher marker that the next chunk completes. */
const MARKER_TAIL = launcherEndedLine("9".repeat(15)).length - 1;

/**
 * One launcher stderr chunk: the boot ids of the ready or ended markers it completes (stderr arrives in chunks, so a
 * marker may start in the previous one, whose end `tail` keeps), the chunk with whole markers removed, and the next
 * `tail`, which never holds a whole marker, so no marker is counted twice.
 */
export function readLauncherLog(
	tail: string,
	chunk: string,
): { bootIds: string[]; text: string; tail: string } {
	const seen = tail + chunk;
	return {
		bootIds: [...seen.matchAll(LAUNCHER_MARKER)].map((match) => match[1] ?? ""),
		text: chunk.replace(LAUNCHER_MARKER, ""),
		tail: seen.replace(LAUNCHER_MARKER, "").slice(-MARKER_TAIL),
	};
}

const execFileP = promisify(execFile);

/** Escape a pgrep -f needle: pgrep patterns are extended regular expressions. */
function pgrepPattern(needle: string): string {
	return needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pids whose command line contains `needle`; [] when none matched; null when pgrep could not
 * answer (missing binary or it failed). Callers must treat null as "unknown" — never as
 * "nothing matches".
 */
async function pgrepPids(needle: string): Promise<number[] | null> {
	try {
		const { stdout } = await execFileP("pgrep", ["-f", pgrepPattern(needle)]);
		return stdout.split("\n").filter(Boolean).map(Number);
	} catch (error) {
		const err = error as { status?: number; code?: number | string };
		if (err.status === 1 || err.code === 1) return []; // pgrep's "no processes matched"
		return null;
	}
}

/** Direct children of `pid` (pgrep -P); [] when none; null when pgrep cannot answer. */
async function pgrepChildren(pid: number): Promise<number[] | null> {
	try {
		const { stdout } = await execFileP("pgrep", ["-P", String(pid)]);
		return stdout.split("\n").filter(Boolean).map(Number);
	} catch (error) {
		const err = error as { status?: number; code?: number | string };
		if (err.status === 1 || err.code === 1) return [];
		return null;
	}
}

/** SIGKILL `pid` and, recursively, everything it spawned (a SIGKILLed launcher leaks the runner). */
async function killTree(pid: number): Promise<void> {
	const children = await pgrepChildren(pid);
	if (children) for (const child of children) await killTree(child);
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}

/**
 * Best-effort wait until no process still has `needle` in its command line (the launcher's
 * argv carries the unique disk path). Skipped when pgrep cannot answer (never treated as
 * "gone"); after the timeout a still-alive launcher and its children get a last-resort
 * SIGKILL, since a SIGKILLed launcher cannot close its VM.
 */
async function waitForLauncherExit(
	needle: string,
	timeoutMs = CLOSE_TIMEOUT_MS + 3_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let alive = false;
	for (;;) {
		const pids = await pgrepPids(needle);
		if (pids === null) {
			process.stderr.write("pi-bot sandbox: pgrep unavailable; skipping the launcher-exit wait\n");
			return;
		}
		if (pids.length === 0) return;
		if (Date.now() >= deadline) {
			alive = true;
			break;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	if (!alive) return;
	// Last resort for a hung launcher: SIGKILL it and its children (the krun runner), since a
	// SIGKILLed launcher cannot close its VM itself.
	const pids = await pgrepPids(needle);
	if (pids === null) return;
	process.stderr.write(
		`pi-bot sandbox: launcher did not exit after the teardown signal; sending SIGKILL to ${pids.join(", ")}\n`,
	);
	for (const pid of pids) await killTree(pid);
	const killDeadline = Date.now() + 2_000;
	while (Date.now() < killDeadline) {
		const rest = await pgrepPids(needle);
		if (rest === null || rest.length === 0) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
