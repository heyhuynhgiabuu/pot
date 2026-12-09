// Secure access S1 (docs/secure-access-design.md): the only way pi-bot touches Tailscale. It turns Tailscale Serve for
// pi-bot on and off through the Tailscale CLI and reports one state for the Settings page: four fixed argv (ARGV below),
// no shell, one run at a time, PATH and HOME as the whole environment, the binary path never from a request. CLI output
// never leaves this file (`status --json` holds sign-in names, the device list and a sign-in URL): callers get
// `{ state, address?, canTurnOff? }`, the address being pi-bot's own https address while Serve is on.
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Every state the Settings page can show, decided by `classify` (docs/secure-access-design.md §1, first match wins). */
export type TailscaleState =
	| "not-installed"
	| "not-running"
	| "signed-out"
	| "needs-approval"
	| "paused"
	| "too-old"
	| "https-off"
	| "needs-permission"
	| "address-in-use"
	| "ready-off"
	| "on"
	| "exposed"
	| "error";

/** What callers get: one state; pi-bot's own https address when Serve is on (`on`, `exposed`); and `canTurnOff: true` when
 * Turn off has something to remove (always in `on`; under Funnel only while the `/` mount is pi-bot's own), absent otherwise. */
export type TailscaleResult = { state: TailscaleState; address?: string; canTurnOff?: true };

/** The fields of `status --json` this module reads (`ipn.State`, ipn/ipnstate/api.go); `DNSName` ends with a dot. */
export type TailscaleStatus = {
	BackendState: string;
	Version: string;
	CertDomains: string[];
	Self: { DNSName: string };
	CurrentTailnet: { MagicDNSEnabled: boolean };
};

/** The fields of `serve status --json` this module reads (`ipn.ServeConfig`, ipn/serve.go): the background configuration
 * (`TCP`, `Web`, `AllowFunnel`) and, per foreground session, the TCP ports it holds. */
export type ServeConfig = {
	TCP: Record<string, { HTTPS: boolean }>;
	Web: Record<string, { Handlers: Record<string, { Proxy?: string }> }>;
	AllowFunnel: Record<string, boolean>;
	Foreground: Record<string, { TCP: Record<string, { HTTPS: boolean }> }>;
};

/** A read that did not produce its data, with the state that explains it to the owner. */
export type ReadFailure = "not-installed" | "not-running" | "error";

/** What a `status --json` read yielded: the fields `classify` reads, or why there are none. */
export type StatusReply =
	| { ok: true; status: TailscaleStatus }
	| { ok: false; reason: ReadFailure };
/** What a `serve status --json` read yielded: the configuration `classify` reads, or why there is none. */
export type ServeReply = { ok: true; config: ServeConfig } | { ok: false; reason: ReadFailure };

/** The one state for a `status` reply, a `serve status` reply and pi-bot's port; pure, the first match wins. */
export function classify(
	status: StatusReply,
	serveStatus: ServeReply,
	port: number,
): TailscaleResult {
	if (!status.ok) return { state: status.reason };
	const current = status.status;
	switch (current.BackendState) {
		case "NeedsLogin":
		case "NoState":
			return { state: "signed-out" };
		case "NeedsMachineAuth":
			return { state: "needs-approval" };
		case "Stopped":
			return { state: "paused" };
		case "Starting":
			// tailscaled is still coming up; the next read says more.
			return { state: "not-running" };
		case "Running":
			break;
		default:
			return { state: "error" };
	}
	if (versionBelow(current.Version, 1, 52)) return { state: "too-old" };
	if (current.CertDomains.length === 0 || !current.CurrentTailnet.MagicDNSEnabled) {
		return { state: "https-off" };
	}
	if (!serveStatus.ok) return { state: serveStatus.reason };

	// Serve files web handlers under "<device name>:443", the name being `DNSName` without its final dot. Anything but
	// a plain name (empty, or with a space, a slash or a markup character) is neither shown nor looked up.
	const name = current.Self.DNSName.toLowerCase().replace(/\.$/, "");
	if (!DEVICE_NAME.test(name)) return { state: "error" };
	const host = `${name}:443`;
	const ours = `http://127.0.0.1:${port}`;
	const address = `https://${name}`;
	const site = atHost(serveStatus.config.Web, host);
	// The ROOT mount being pi-bot's own is the one thing Turn off removes, and the one the address leads to; a mount such as
	// `/api` left behind after Turn off does not count.
	const rootIsOurs = site?.Handlers["/"]?.Proxy === ours;
	// Funnel makes the WHOLE address public, whatever is mounted on it, so it is checked before anything about mounts and
	// wins over `address-in-use`: the public exposure is the more urgent message. Turn on never runs here either: writing
	// the Serve configuration makes Tailscale switch Funnel off for the address, which is the owner's decision, never
	// pi-bot's. Funnel is never pi-bot's doing (another tool turned it on), so it is reported, never fixed.
	if (atHost(serveStatus.config.AllowFunnel, host)) {
		// `canTurnOff` says whether Turn off would do anything: `exposed` alone does not (the `/` mount may be another
		// app's, a leftover, or nothing at all).
		return rootIsOurs
			? { state: "exposed", address, canTurnOff: true }
			: { state: "exposed", address };
	}
	// A foreground session (`tailscale serve` without `--bg`) holding port 443 owns it: Tailscale refuses a background
	// listener on a port a foreground session has, so the address is taken like any other app's.
	const foregroundOn443 = Object.values(serveStatus.config.Foreground).some(
		(session) => "443" in session.TCP,
	);
	// Any other mount on this address (another app's, or pi-bot's own left from another port) means it is taken too.
	const foreign = Object.values(site?.Handlers ?? {}).some((handler) => handler.Proxy !== ours);
	if (foregroundOn443 || foreign) return { state: "address-in-use" };
	// pi-bot is on only when the ROOT mount is ours. HTTPS on 443 is what opens the listener; a handler without it is not
	// being served.
	if (!rootIsOurs || !atHost(serveStatus.config.TCP, "443")?.HTTPS) return { state: "ready-off" };
	return { state: "on", address, canTurnOff: true };
}

/** True below `major.minor`, and for a version that does not read as a number: it cannot be shown to be new enough. */
function versionBelow(version: string, major: number, minor: number): boolean {
	const match = /^(\d+)\.(\d+)/.exec(version);
	if (!match) return true;
	return Number(match[1]) < major || (Number(match[1]) === major && Number(match[2]) < minor);
}

/** A plain device name (`pi-box.tail1234.ts.net`): the only text that may become pi-bot's address or a Serve key. */
const DEVICE_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** The entry keyed `host` in a serve map, keys compared lowercased (device names are case-insensitive;
 * Tailscale writes the key from `Self.DNSName`). */
function atHost<T>(map: Record<string, T>, host: string): T | undefined {
	const key = Object.keys(map).find((candidate) => candidate.toLowerCase() === host);
	return key === undefined ? undefined : map[key];
}

/** Why a CLI run produced nothing: the binary was missing or may not be run, the run timed out, printed too much, or
 * failed in another way. */
export type RunFailure = "not-found" | "not-executable" | "timeout" | "too-big" | "other";
/** How one CLI run ended: its exit code and text (`ran`), or the class of its failure. The text is for this module only
 * and is never returned or logged. */
export type RunResult =
	| { kind: "ran"; exit: number; stdout: string; stderr: string }
	| { kind: "failed"; failure: RunFailure; stderr: string };

/** Runs the binary once with exactly `args` and `env` (the default: execFile without a shell; tests inject a recorder). */
export type Runner = (
	file: string,
	args: string[],
	env: Record<string, string>,
) => Promise<RunResult>;

/** 10 s per run: a hung CLI is killed by Node and reported, never waited on. */
const RUN_TIMEOUT_MS = 10_000;
/** 1 MiB of output per run, likewise. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** How long past the deadline a run may take to report its own end before it is reported as hung. */
const SETTLE_GRACE_MS = 1000;

/** The default runner: execFile without a shell, `timeoutMs` per run. On the deadline or the output cap Node kills the
 * child with SIGKILL, which no program can ignore; the promise settles even if that end were never reported. It never
 * rejects: a program that cannot start, and a call Node refuses outright (it throws some spawn errors instead of reporting
 * them to the callback), are failed runs. */
export function execFileRunner(timeoutMs: number): Runner {
	return (file, args, env) =>
		new Promise((resolve) => {
			let settled = false;
			let fallback: ReturnType<typeof setTimeout> | undefined;
			const settle = (result: RunResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(fallback);
				resolve(result);
			};
			let child: ReturnType<typeof execFile>;
			try {
				child = execFile(
					file,
					args,
					{
						shell: false,
						timeout: timeoutMs,
						killSignal: "SIGKILL",
						maxBuffer: MAX_OUTPUT_BYTES,
						env,
						encoding: "utf8",
					},
					(error, stdout, stderr) => {
						if (!error) return settle({ kind: "ran", exit: 0, stdout, stderr });
						const failure = failureOf(error);
						if (failure !== "other") return settle({ kind: "failed", failure, stderr });
						if (error.killed) return settle({ kind: "failed", failure: "timeout", stderr });
						if (typeof error.code === "number") {
							return settle({ kind: "ran", exit: error.code, stdout, stderr });
						}
						settle({ kind: "failed", failure: "other", stderr });
					},
				);
			} catch (error) {
				// Thrown out of execFile itself, never handed to the callback (ENOEXEC for an executable file that is no program,
				// ENOTDIR): the same failed run.
				return settle({
					kind: "failed",
					failure: failureOf((error ?? {}) as { code?: string | number | null }),
					stderr: "",
				});
			}
			// Referenced on purpose: a hung run keeps the process up until it has been reported, never lets it exit silently.
			fallback = setTimeout(() => {
				child.kill("SIGKILL");
				settle({ kind: "failed", failure: "timeout", stderr: "" });
			}, timeoutMs + SETTLE_GRACE_MS);
		});
}

/** Why an error from `execFile` is a run that produced no data: the program is missing or cannot be run, or printed too
 * much. A non-zero exit (a numeric `code`) and the deadline (`killed`) are told apart by the caller. */
function failureOf(error: { code?: string | number | null }): RunFailure {
	switch (error.code) {
		case "ENOENT":
		case "ENOTDIR":
			return "not-found";
		case "EACCES":
		case "EPERM":
		case "ENOEXEC":
			return "not-executable";
		case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER":
			return "too-big";
		default:
			return "other";
	}
}

/** Where Tailscale installs its CLI; the first that exists and is executable wins (before any PATH lookup). */
const CANDIDATES: Partial<Record<NodeJS.Platform, readonly string[]>> = {
	darwin: [
		"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
		"/usr/local/bin/tailscale",
		"/opt/homebrew/bin/tailscale",
	],
	linux: ["/usr/bin/tailscale", "/usr/sbin/tailscale"],
	win32: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
};

/** The Mac app's binary is also its GUI: it only acts as a CLI when TAILSCALE_BE_CLI is set. */
const MAC_APP_BINARY = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

/** The whole environment of a run: PATH and HOME, plus the Mac app's CLI switch. Nothing else is inherited. */
function childEnv(binary: string): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
	};
	if (isMacAppBinary(binary)) env.TAILSCALE_BE_CLI = "1";
	return env;
}

/** True for the Mac app binary itself or a symlink to it (`/usr/local/bin/tailscale` usually is one). */
function isMacAppBinary(binary: string): boolean {
	if (binary === MAC_APP_BINARY) return true;
	try {
		return realpathSync(binary) === MAC_APP_BINARY;
	} catch {
		return false;
	}
}

/** True when `file` is a regular file (a link to one counts) that this user may execute; Windows has no mode bits. What
 * every candidate and `PATH` entry must pass here, and what the server checks a configured path for when it starts. */
export function isExecutable(file: string, platform: NodeJS.Platform): boolean {
	try {
		if (!statSync(file).isFile()) return false;
		accessSync(file, platform === "win32" ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Finds the CLI: the injected path, then the fixed candidates (or `candidates`, when given), then PATH. Undefined when
 * there is none. Only absolute paths are honoured: a relative one would run whatever sits at that spot in the working
 * directory. The injected path is returned as configured and is not checked here; every candidate and `PATH` entry must be
 * a regular file this user may execute. */
function findBinary(
	injected: string | undefined,
	platform: NodeJS.Platform,
	candidates?: readonly string[],
): string | undefined {
	if (injected) return isAbsolute(injected) ? injected : undefined;
	const executable = platform === "win32" ? "tailscale.exe" : "tailscale";
	const onPath = (process.env.PATH ?? "")
		.split(platform === "win32" ? ";" : ":")
		.filter((dir) => isAbsolute(dir))
		.map((dir) => join(dir, executable));
	for (const file of [...(candidates ?? CANDIDATES[platform] ?? []), ...onPath]) {
		if (isExecutable(file, platform)) return file;
	}
	return undefined;
}

/** Every argv this module can ever run. Nothing else reaches the runner; test/tailscale.test.ts checks each logged run. */
const ARGV = {
	status: ["status", "--json"],
	serveStatus: ["serve", "status", "--json"],
	turnOn: (port: number) => [
		"serve",
		"--bg",
		"--yes",
		"--https=443",
		"--set-path=/",
		`http://127.0.0.1:${port}`,
	],
	turnOff: ["serve", "--https=443", "--set-path=/", "--yes", "off"],
} as const;

/** The port becomes argv, so it has to be a port number; anything else is refused before anything runs. */
const isPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

/** Linux refusing a serve change to a user who is neither root nor the "operator". Two wordings: the older one names the
 * operator (ipn/ipnserver/server.go `checkServePermission`); Tailscale 1.80.0 lets that user read the Serve config but
 * answers the write with HTTP 403 `serve config denied`, printed as `sending serve config: Access denied: serve config
 * denied`. Read from source and the PR review, never observed on a real Tailscale. */
const OPERATOR_ERROR = /operator|must be root|permission denied|access denied|serve config denied/i;

const CACHE_MS = 2000;

function objectOf(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		return objectOf(JSON.parse(text));
	} catch {
		return undefined;
	}
}

/** Why a run that did not exit 0 gives no data. `whenUnavailable` is the state for a refusal or for silence. */
function readFailure(run: RunResult, whenUnavailable: "not-running" | "error"): ReadFailure {
	if (run.kind === "failed") {
		if (run.failure === "not-found") return "not-installed";
		if (run.failure === "timeout") return whenUnavailable;
		return "error";
	}
	return whenUnavailable;
}

/** `status --json` as the fields `classify` reads; a non-zero exit is how the CLI says tailscaled is not answering. */
function toStatus(run: RunResult): StatusReply {
	if (run.kind !== "ran" || run.exit !== 0)
		return { ok: false, reason: readFailure(run, "not-running") };
	const root = parseObject(run.stdout);
	if (!root || typeof root.BackendState !== "string" || typeof root.Version !== "string") {
		return { ok: false, reason: "error" };
	}
	const self = objectOf(root.Self);
	const tailnet = objectOf(root.CurrentTailnet);
	return {
		ok: true,
		status: {
			BackendState: root.BackendState,
			Version: root.Version,
			CertDomains: Array.isArray(root.CertDomains)
				? root.CertDomains.filter((domain): domain is string => typeof domain === "string")
				: [],
			Self: { DNSName: typeof self?.DNSName === "string" ? self.DNSName : "" },
			CurrentTailnet: { MagicDNSEnabled: tailnet?.MagicDNSEnabled === true },
		},
	};
}

/** `serve status --json` as the fields `classify` reads. No configuration at all prints as `null` or nothing, which is off. */
function toServeConfig(run: RunResult): ServeReply {
	if (run.kind !== "ran" || run.exit !== 0) return { ok: false, reason: readFailure(run, "error") };
	const text = run.stdout.trim();
	const root = text === "" || text === "null" ? {} : parseObject(run.stdout);
	if (!root) return { ok: false, reason: "error" };
	const web: ServeConfig["Web"] = {};
	for (const [host, site] of Object.entries(objectOf(root.Web) ?? {})) {
		const handlers: Record<string, { Proxy?: string }> = {};
		for (const [handlerPath, handler] of Object.entries(objectOf(site)?.Handlers ?? {})) {
			const proxy = objectOf(handler)?.Proxy;
			handlers[handlerPath] = typeof proxy === "string" ? { Proxy: proxy } : {};
		}
		web[host] = { Handlers: handlers };
	}
	const tcp = listenersOf(root.TCP);
	const allowFunnel: Record<string, boolean> = {};
	for (const [host, allowed] of Object.entries(objectOf(root.AllowFunnel) ?? {})) {
		allowFunnel[host] = allowed === true;
	}
	// A foreground session is itself a ServeConfig; only its TCP ports matter here (they own their ports).
	const foreground: ServeConfig["Foreground"] = {};
	for (const [session, config] of Object.entries(objectOf(root.Foreground) ?? {})) {
		foreground[session] = { TCP: listenersOf(objectOf(config)?.TCP) };
	}
	return {
		ok: true,
		config: { TCP: tcp, Web: web, AllowFunnel: allowFunnel, Foreground: foreground },
	};
}

/** The TCP listeners of a config: port → whether it terminates TLS for the web handlers. */
function listenersOf(value: unknown): Record<string, { HTTPS: boolean }> {
	const out: Record<string, { HTTPS: boolean }> = {};
	for (const [port, listener] of Object.entries(objectOf(value) ?? {})) {
		out[port] = { HTTPS: objectOf(listener)?.HTTPS === true };
	}
	return out;
}

/** What `createTailscale` takes from its host. Every field has a production default; tests inject their own. */
export type TailscaleDeps = {
	/** How one command runs; the default is execFile without a shell. */
	runner?: Runner;
	/** How long one run may take before it is killed (default 10 s). Tests shorten it. */
	runTimeoutMs?: number;
	/** Where the CLI is when the caller knows it: a server setting, never a value from a request. Taken as given, so the
	 * caller makes sure it is an absolute path to a program this user may run. */
	binaryPath?: string;
	/** Whose candidate paths and PATH lookup are used (default: this machine). */
	platform?: NodeJS.Platform;
	/** Where to look before `PATH`, instead of the platform's fixed list. Tests pass an empty list, so nothing on the
	 * test machine can be picked. */
	candidates?: readonly string[];
	/** The clock behind the read cache. */
	now?: () => number;
};

/** The public surface of the module: read the state, turn Serve on, turn Serve off. Every call answers
 * `{ state, address? }`; raw CLI text never leaves the module. */
export type Tailscale = {
	/** The state for pi-bot's `port`; reads are reused for about two seconds. */
	state(port: number): Promise<TailscaleResult>;
	/** Turns Serve on. Runs only from `ready-off`, and reports `on` only once pi-bot's own handler reads back. */
	turnOn(port: number): Promise<TailscaleResult>;
	/** Turns Serve off by removing pi-bot's own handler; another app's handler is never touched. */
	turnOff(port: number): Promise<TailscaleResult>;
};

/** Builds the control over the Tailscale CLI: four fixed argv, one run at a time, reads reused for about two seconds. */
export function createTailscale(deps: TailscaleDeps = {}): Tailscale {
	const runner = deps.runner ?? execFileRunner(deps.runTimeoutMs ?? RUN_TIMEOUT_MS);
	const platform = deps.platform ?? process.platform;
	const now = deps.now ?? Date.now;

	let tail: Promise<void> = Promise.resolve();
	/** Runs `work` once every earlier one has settled; a rejection never blocks the ones behind it. */
	function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
		const result = tail.then(work);
		tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	let found: { file: string; env: Record<string, string> } | undefined;
	/** A run that could not start the binary at all: it moved, or it lost its permission. */
	const CANNOT_START: ReadonlySet<RunFailure> = new Set(["not-found", "not-executable"]);
	/** Looks for the binary (an absolute path to a regular executable file) and builds its environment. */
	const locate = () => {
		const file = findBinary(deps.binaryPath, platform, deps.candidates);
		return file === undefined ? undefined : { file, env: childEnv(file) };
	};
	/** Runs one fixed argv. The binary is looked for once; when the one that was found can no longer be started (it
	 * moved, or lost its permission) it is forgotten, looked for once more, and the run is retried once on a new one. */
	async function call(args: readonly string[]): Promise<RunResult> {
		const binary = found ?? locate();
		if (!binary) return { kind: "failed", failure: "not-found", stderr: "" };
		found = binary;
		const result = await runner(binary.file, [...args], binary.env);
		if (result.kind === "failed" && CANNOT_START.has(result.failure)) {
			found = locate();
			if (found && found.file !== binary.file) return runner(found.file, [...args], found.env);
		}
		return result;
	}
	const readStatus = async () => toStatus(await call(ARGV.status));
	const readServeConfig = async () => toServeConfig(await call(ARGV.serveStatus));

	let cached: { port: number; at: number; result: TailscaleResult } | undefined;
	// Set when Linux refused a turn-on for lack of the operator (learned, never probed for): the page keeps saying so
	// until a turn-on works, instead of flipping back to "ready" after every failed try.
	let needsPermission = false;

	/** What the owner is shown: `ready-off` reads as `needs-permission` after such a refusal. */
	const shown = (result: TailscaleResult): TailscaleResult =>
		needsPermission && result.state === "ready-off" ? { state: "needs-permission" } : result;
	const remember = (port: number, result: TailscaleResult) => {
		cached = { port, at: now(), result };
		return result;
	};

	/** A `serve` run that did not exit cleanly, as the owner's state; undefined when it ran cleanly. Only Linux's
	 * operator refusal is recognised (by its wording), and it is kept until a turn-on works. */
	const serveFailure = (run: RunResult): TailscaleState | undefined => {
		if (run.kind === "ran" && run.exit === 0) return undefined;
		if (platform === "linux" && OPERATOR_ERROR.test(run.stderr)) {
			needsPermission = true;
			return "needs-permission";
		}
		return run.kind === "failed" && run.failure === "not-found" ? "not-installed" : "error";
	};

	return {
		state(port) {
			return oneAtATime(async () => {
				if (cached && cached.port === port && now() - cached.at < CACHE_MS) return cached.result;
				return remember(port, shown(classify(await readStatus(), await readServeConfig(), port)));
			});
		},

		async turnOn(port) {
			return oneAtATime(async () => {
				if (!isPort(port)) return remember(port, { state: "error" });
				const status = await readStatus();
				const before = classify(status, await readServeConfig(), port);
				// Never outside `ready-off`: when HTTPS is not enabled for the tailnet, `serve` stops to ask for it
				// and may hang, or exit 0 without writing anything.
				if (before.state !== "ready-off") return remember(port, before);
				const failed = serveFailure(await call(ARGV.turnOn(port)));
				if (failed) return remember(port, { state: failed });
				// The exit code proves nothing (see above): `on` only once pi-bot's own handler is read back.
				const after = classify(status, await readServeConfig(), port);
				if (after.state === "on") needsPermission = false;
				return remember(port, shown(after));
			});
		},

		async turnOff(port) {
			return oneAtATime(async () => {
				if (!isPort(port)) return remember(port, { state: "error" });
				const status = await readStatus();
				const before = classify(status, await readServeConfig(), port);
				// Only pi-bot's own `/` mount is ever removed, and only when it is the one served. Another app's stays
				// (`address-in-use`), and under Funnel with nothing of pi-bot's at the root (`exposed`) there is nothing to
				// turn off: in both cases nothing runs, and Funnel itself is never touched.
				if (before.canTurnOff !== true) return remember(port, before);
				const failed = serveFailure(await call(ARGV.turnOff));
				if (failed) return remember(port, { state: failed });
				// Verified by reading back, like the turn-on; a clean turn-off proves the permission too.
				needsPermission = false;
				return remember(port, classify(status, await readServeConfig(), port));
			});
		},
	};
}
