// Shared sandbox plumbing (port of spikes/s1-gondolin/sandbox-lib.mjs): gondolin 0.15.0 VM
// options for the krun backend, the pi-env daemon path, and the launcher command that
// pi-env's Connection spawns.
//
// Ground truth for the APIs used (0.15.0, not GitHub HEAD):
// - node_modules/@earendil-works/gondolin/dist/src/vm/types.d.ts       (VMOptions)
// - node_modules/@earendil-works/gondolin/dist/src/sandbox/server-options.d.ts (SandboxServerOptions: vmm, krunRunnerPath, rootDiskPath/Format)
// - node_modules/@earendil-works/gondolin/dist/src/vm/core.d.ts        (VM.create/start/exec/close/fs)
// - node_modules/@earendil-works/gondolin/dist/src/http/hooks.d.ts     (createHttpHooks)
// - node_modules/@earendil-works/gondolin/dist/src/vfs/node/index.d.ts (RealFSProvider)
// - node_modules/@earendil-works/pi-env/dist/connection.d.ts           (Connection: command + appended `serve --token <hex>`)
// - node_modules/@earendil-works/pi-env/dist/remote-env.d.ts           (RemoteExecutionEnv)
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VMOptions } from "@earendil-works/gondolin";
import { createEgressGate } from "./egress.ts";
import { resolveGuestImage } from "./pot-image.ts";
import {
	chooseVmm,
	kvmUsable,
	SANDBOX_HOST_NAMES,
	type SandboxHost,
	type SandboxVmm,
	sandboxHost,
} from "./preflight.ts";
import { runFoldersProvider, runStorage } from "./run-folders.ts";
import { inspectVmDisk, stampFromAssets, writeVmDiskMeta } from "./vm-disk.ts";

const require = createRequire(import.meta.url);

/** Directory of this module; the launcher next to it is the pi-env Connection command. */
export const SANDBOX_DIR = path.dirname(fileURLToPath(import.meta.url));

export { chooseVmm, kvmUsable, SANDBOX_HOST_NAMES, type SandboxHost, type SandboxVmm, sandboxHost };

/** The pi-env daemon binary for the guest (Linux, same arch as the host and so as the krun guest). */
export function guestDaemonHostPath(): string {
	const pkg = path.resolve(path.dirname(require.resolve("@earendil-works/pi-env")), "..");
	return path.join(pkg, "bin", requireSandboxHost().guestDaemon, "pi-env");
}

/** The backend this process uses, from `PI_BOT_SANDBOX_VMM` and the host. */
export function sandboxVmm(): SandboxVmm {
	return chooseVmm(
		requireSandboxHost(),
		process.env.PI_BOT_SANDBOX_VMM,
		undefined,
		process.platform === "linux" ? () => kvmUsable() : undefined,
	);
}

/** The krun runner installed next to gondolin (on macOS signed with com.apple.security.hypervisor). */
export function krunRunnerPath(): string {
	const runnerPackage = requireSandboxHost().runnerPackage;
	if (!runnerPackage)
		throw new Error(`pi-bot sandbox: no krun runner for ${process.platform}/${process.arch}`);
	const pkg = path.dirname(require.resolve(`${runnerPackage}/package.json`));
	return path.join(pkg, "bin", "gondolin-krun-runner");
}

function requireSandboxHost(): SandboxHost {
	const host = sandboxHost();
	if (!host)
		throw new Error(`pi-bot sandbox: unsupported platform ${process.platform}/${process.arch}`);
	return host;
}

/**
 * Fixed guest environment. Deliberately NOT derived from process.env: host variables
 * (secrets, PI_BOT_*) must never reach the guest (S1 point 3). This is also the environment
 * the sandboxed bash tool passes explicitly — never a host-derived allow-list, which would
 * leak host PATH/HOME/TMPDIR/... into the guest and break commands like mktemp.
 */
export function guestEnv(): Record<string, string> {
	return {
		HOME: "/root",
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		LANG: "C.UTF-8",
		// The runtime CA bundle gondolin's guest init builds (system bundle + the MITM CA, `alpine/init-scripts.js`), and the
		// MITM CA alone for Node, which adds it to its built-in list: the same four variables the init exports for a login
		// shell. Without them a venv's `requests` (own certifi bundle) fails TLS before the egress gate: no log line, no
		// approval card (docs/m3b-spike.md).
		SSL_CERT_FILE: GUEST_CA_BUNDLE,
		CURL_CA_BUNDLE: GUEST_CA_BUNDLE,
		REQUESTS_CA_BUNDLE: GUEST_CA_BUNDLE,
		NODE_EXTRA_CA_CERTS: GUEST_MITM_CA,
	};
}

/** The guest's runtime CA bundle: system CAs + the MITM CA (verified in a real VM: present, 120 certs, MITM included). */
export const GUEST_CA_BUNDLE = "/run/gondolin/ca-certificates.crt";
/** The sandbox's MITM CA certificate in the guest (for Node, which adds it to its built-in list). */
export const GUEST_MITM_CA = "/etc/gondolin/mitm/ca.crt";

/**
 * Whether a hostname is allowed by one allowlist pattern: `*` alone allows every host; `*`
 * inside a pattern is a wildcard segment; matching is case-insensitive and ignores one
 * trailing dot (guests can address FQDNs as `example.com.`). An empty pattern matches nothing.
 *
 * Linear-time glob match (no RegExp): the hostname is chosen by the guest, and a `.*`-regex of a multi-wildcard
 * pattern backtracks exponentially on long names (ReDoS that froze the matching process). Names longer than a DNS
 * name (253) never match.
 */
export function hostMatches(pattern: string, hostname: string): boolean {
	const wanted = pattern.trim().toLowerCase().replace(/\.$/, "");
	const name = hostname.toLowerCase().replace(/\.$/, "");
	if (wanted === "*") return true;
	if (wanted === "" || name.length > MAX_HOSTNAME_LENGTH) return false;
	const parts = wanted.split("*");
	if (parts.length === 1) return name === wanted;
	const first = parts[0] ?? "";
	const last = parts[parts.length - 1] ?? "";
	if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last))
		return false;
	// Middle segments in order, each at its leftmost position (greedy-leftmost is exact for `*`-only globs).
	let at = first.length;
	const end = name.length - last.length;
	for (const part of parts.slice(1, -1)) {
		if (part === "") continue;
		const found = name.indexOf(part, at);
		if (found < 0 || found + part.length > end) return false;
		at = found + part.length;
	}
	return true;
}

/** Whether an allowlist pattern names one exact host (no wildcard `*`). */
export function isExactHostPattern(pattern: string): boolean {
	const wanted = pattern.trim();
	return wanted !== "" && !wanted.includes("*");
}

/** Longest DNS name; longer guest-supplied names are refused before matching. */
const MAX_HOSTNAME_LENGTH = 253;

export type VmOptionsInput = {
	/** Host directory mounted at /workspace in the guest. */
	workspace: string;
	/** Host path of the per-bot raw root disk (copied from the base rootfs on first use). */
	disk: string;
	allowHosts?: readonly string[];
	label?: string;
	/**
	 * The M3b egress channel directory (`egress.ts`): refused sends are logged there and one-shot grants are read from
	 * it. Absent = no gate (only tests use that; the launcher always passes it).
	 */
	egressDir?: string;
	/** The launcher's clock (epoch ms) for the channel; default `Date.now`. */
	now?: () => number;
};

/**
 * VM options for one sandbox: the backend `sandboxVmm` picks (krun, or qemu where krun has no runner, on Linux without
 * read-write KVM, or with `PI_BOT_SANDBOX_VMM=qemu`); a
 * writable raw root disk copied atomically from the base image (the default "cow" rootfs mode shells out to
 * qemu-img, which need not be installed), and /workspace mounted from a host directory. Per-VM
 * memory (1G) and cpus (2) stay at the gondolin defaults.
 */
const REFLINK_FALLBACK_CODES = new Set([
	"ENOSYS",
	"EXDEV",
	"ENOTSUP",
	"EOPNOTSUPP",
	"EINVAL",
	"EPERM",
]);

/** Clone `src` to `dest` via copy-on-write reflink when the filesystem supports it, falling back to a full copy. */
export function cloneOrCopyFile(src: string, dest: string): void {
	try {
		copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE);
	} catch (error) {
		const code =
			error && typeof error === "object" && "code" in error
				? String((error as { code?: unknown }).code)
				: "";
		if (!REFLINK_FALLBACK_CODES.has(code)) throw error;
		copyFileSync(src, dest);
	}
}

export async function vmOptions({
	workspace,
	disk,
	allowHosts = [],
	label = "pi-bot",
	egressDir,
	now = Date.now,
}: VmOptionsInput): Promise<VMOptions> {
	const vmDir = path.dirname(disk);
	mkdirSync(vmDir, { recursive: true, mode: 0o700 });
	chmodSync(vmDir, 0o700);
	const resolvedImage = await resolveGuestImage();
	if (!existsSync(disk)) {
		// The caller holds the disk lock: any leftover temp copy is from a crashed launcher.
		for (const entry of readdirSync(vmDir)) {
			if (entry.startsWith(`${path.basename(disk)}.tmp-`)) rmSync(path.join(vmDir, entry));
		}
		// Atomic copy-on-write clone (with plain copy fallback): avoids duplicating rootfs bytes per bot on APFS/Btrfs/XFS.
		const tmp = `${disk}.tmp-${process.pid}`;
		cloneOrCopyFile(resolvedImage.assets.rootfsPath, tmp);
		renameSync(tmp, disk);
		const { getAssetVersion } = await import("@earendil-works/gondolin");
		writeVmDiskMeta(
			disk,
			stampFromAssets(resolvedImage.assets, getAssetVersion(), resolvedImage),
			now,
		);
	} else {
		const { getAssetVersion } = await import("@earendil-works/gondolin");
		const state = inspectVmDisk(
			disk,
			stampFromAssets(resolvedImage.assets, getAssetVersion(), resolvedImage),
		);
		if (state.status === "stale") {
			const slug = path.basename(disk, ".raw");
			process.stderr.write(
				`pi-bot sandbox: VM disk ${path.basename(disk)} is stale (${state.reason}); run "pot vm reset ${slug}" while Pot is stopped to recreate it.\n`,
			);
		}
	}

	// Host-side HTTP(S) policy: only allowlisted hosts get through. The request policy runs
	// before the host resolves any guest DNS name (no name leakage), as upstream p2 does.
	const { createHttpHooks, RealFSProvider } = await import("@earendil-works/gondolin");
	const { httpHooks, env } = createHttpHooks({
		allowedHosts: [...allowHosts],
		isRequestAllowed: (request) => {
			const hostname = new URL(request.url).hostname;
			return allowHosts.some((raw) => hostMatches(raw, hostname));
		},
		// The M3b gate (egress.ts): a send (any method but GET/HEAD) to an allowlisted host needs a one-shot grant. It
		// runs before `isRequestAllowed`, so a host that is not allowlisted falls through to that check and is refused as
		// before, with no approval card (a card would promise a send the allowlist still forbids). A redirect hop arrives
		// here like a request of its own, which is the honest model: a POST redirected with 307 asks again for the host
		// it goes to, and one redirected with 302 becomes a GET before it is checked.
		onRequest: egressDir
			? createEgressGate({
					dir: egressDir,
					allowed: (host) => allowHosts.some((raw) => hostMatches(raw, host)),
					exactAllowed: (host) =>
						allowHosts.some((raw) => isExactHostPattern(raw) && hostMatches(raw, host)),
					now,
				})
			: undefined,
	});

	return {
		httpHooks,
		env: { ...guestEnv(), ...env },
		vfs: {
			mounts: {
				"/workspace": new RealFSProvider(workspace),
				"/workspace/runs": runFoldersProvider(runStorage(disk)),
			},
		},
		sandbox:
			sandboxVmm() === "krun"
				? {
						vmm: "krun",
						krunRunnerPath: krunRunnerPath(),
						imagePath: resolvedImage.imagePath,
						rootDiskPath: disk,
						rootDiskFormat: "raw",
					}
				: {
						vmm: "qemu",
						qemuPath: requireSandboxHost().qemuBinary,
						imagePath: resolvedImage.imagePath,
						rootDiskPath: disk,
						rootDiskFormat: "raw",
					},
		memory: "1G",
		cpus: 2,
		sessionLabel: label,
	};
}

/** The line launch `bootId` writes to stderr once the guest daemon runs; the next VM may start booting after it. */
export function launcherReadyLine(bootId: string): string {
	return `pi-bot-launcher: ready ${bootId}\n`;
}

/** The line launch `bootId` writes to stderr when it stops before its ready line; the next VM may boot after it. */
export function launcherEndedLine(bootId: string): string {
	return `pi-bot-launcher: ended before ready ${bootId}\n`;
}

/** Matches either line above; group 1 is the boot id (a per-sandbox counter, so digits). */
export const LAUNCHER_MARKER = /pi-bot-launcher: (?:ready|ended before ready) (\d*)\n/g;

/** How long vm.close() may take during launcher teardown before the launcher force-exits. */
export const CLOSE_TIMEOUT_MS = 5_000;

/** Process start time (`ps -o lstart=` in UTC by default), the identity that tells a reused pid from the holder. */
export function processStartTime(pid: number, utc = true): string | null {
	try {
		const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			timeout: 2_000, // a hung ps must not freeze the server (the status route calls this); timeout → null
			env: utc ? { ...process.env, LC_ALL: "C", TZ: "UTC" } : { ...process.env, LC_ALL: "C" },
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || null;
	} catch {
		return null; // dead pid (ps exits 1) or ps unavailable
	}
}

type LockInfo = { pid: number; startedAt: string; tz?: string };

/** An unparseable lock file younger than this may still be mid-write by a foreign writer. */
const LOCK_GARBAGE_GRACE_MS = 2_000;
/** A takeover guard directory older than this belongs to a crashed taker and is removed. */
const LOCK_GUARD_STALE_MS = 5_000;

export type AcquireDiskLockOptions = {
	/** How long to wait for a live holder (e.g. a launcher still closing its VM). Default 10 s. */
	waitMs?: number;
	pollMs?: number;
};

function parseLock(raw: string): LockInfo | null {
	try {
		const value = JSON.parse(raw) as Partial<LockInfo>;
		if (
			Number.isInteger(value.pid) &&
			(value.pid as number) > 0 &&
			typeof value.startedAt === "string"
		) {
			return {
				pid: value.pid as number,
				startedAt: value.startedAt,
				...(typeof value.tz === "string" ? { tz: value.tz } : {}),
			};
		}
	} catch {
		// Not JSON: unparseable.
	}
	return null;
}

/** Live = pid alive AND (no recorded start time, or ps cannot tell, or the start time matches). */
function holderLive(info: LockInfo): boolean {
	if (!pidAlive(info.pid)) return false;
	if (!info.startedAt) return true;
	const utcNow = processStartTime(info.pid, true);
	if (utcNow === null || utcNow === info.startedAt) return true;
	// Legacy pre-UTC lock (no `tz` field): fall back once to local TZ so an in-place upgrade never steals a live lock.
	if (info.tz === undefined) {
		const localNow = processStartTime(info.pid, false);
		return localNow === null || localNow === info.startedAt;
	}
	return false;
}

/**
 * Exclusive lock for one VM disk, held by the launcher process. `<disk>.lock` never exists
 * empty: `{pid, startedAt}` is written to `<disk>.lock.tmp-<pid>` and `linkSync`ed into place
 * (EEXIST = held). A holder is stale when its pid is dead or alive with a different process
 * start time (pid reuse); an unparseable lock is only taken over once it is older than a short
 * grace period. Takeover is serialized by an atomic `<disk>.lock.takeover` directory and
 * re-checks the lock under it, so exactly one taker wins. A live holder (e.g. a launcher still
 * closing its VM after a lost connection) is waited for up to `waitMs`, then it is a hard
 * error: two launchers on one disk would corrupt it. Returns the release function (idempotent;
 * only removes a lock that is still ours).
 */
export async function acquireDiskLock(
	disk: string,
	{ waitMs = 10_000, pollMs = 100 }: AcquireDiskLockOptions = {},
): Promise<() => void> {
	const lockPath = `${disk}.lock`;
	const tmpPath = `${lockPath}.tmp-${process.pid}`;
	const guardPath = `${lockPath}.takeover`;
	mkdirSync(path.dirname(disk), { recursive: true, mode: 0o700 });
	chmodSync(path.dirname(disk), 0o700);
	const mine = `${JSON.stringify({ pid: process.pid, startedAt: processStartTime(process.pid, true) ?? "", tz: "UTC" })}\n`;
	const startedAt = Date.now();
	const deadline = startedAt + waitMs;
	// Even with waitMs=0, give an active stale-lock takeover up to 500ms so racing contenders observe the winner's live lock
	// instead of busy-spinning or throwing "unknown process".
	const takeoverDeadline = Math.max(
		deadline,
		startedAt + Math.min(waitMs || 500, LOCK_GUARD_STALE_MS),
	);
	const sleep = () => new Promise((resolve) => setTimeout(resolve, pollMs));
	let heldBy = "an unknown process";
	for (;;) {
		try {
			writeFileSync(tmpPath, mine, { mode: 0o600 });
			try {
				linkSync(tmpPath, lockPath);
				return () => {
					try {
						if (readFileSync(lockPath, "utf8") === mine) rmSync(lockPath, { force: true });
					} catch {
						// Missing or replaced: nothing of ours to remove.
					}
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw new Error(`pi-bot sandbox: cannot create disk lock ${lockPath}: ${String(error)}`);
				}
			}
		} finally {
			rmSync(tmpPath, { force: true });
		}
		let raw: string;
		let ageMs: number;
		try {
			raw = readFileSync(lockPath, "utf8");
			ageMs = Date.now() - statSync(lockPath).mtimeMs;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // released meanwhile: retry
			throw error;
		}
		const info = parseLock(raw);
		const stale = info ? !holderLive(info) : ageMs >= LOCK_GARBAGE_GRACE_MS;
		heldBy = stale
			? info
				? `stale lock from pid ${info.pid}`
				: "a stale lock"
			: info
				? `live pid ${info.pid}`
				: "a writer that has not finished the lock file";
		if (stale) {
			const outcome = takeOverStale(lockPath, guardPath, raw);
			if (outcome === "busy") {
				if (Date.now() >= takeoverDeadline) break;
				await sleep();
			}
			continue;
		}
		if (Date.now() >= deadline) break;
		await sleep();
	}
	throw new Error(
		`pi-bot sandbox: disk lock ${lockPath} is held by ${heldBy} — a launcher for this VM disk ` +
			"is already running; if that is wrong, remove the lock file",
	);
}

/**
 * Whether a live launcher holds the disk's lock right now: `<disk>.lock` exists, parses, and its holder is alive
 * (same liveness rule as `acquireDiskLock`). The launcher takes the lock when it starts and releases it when it
 * exits, so this is the truth about the process, not a flag we set. Read-only; synchronous (one small file, one `ps`).
 */
export function diskLockHeld(disk: string): boolean {
	let raw: string;
	try {
		raw = readFileSync(`${disk}.lock`, "utf8");
	} catch {
		return false; // no lock file: no launcher
	}
	const info = parseLock(raw);
	return info !== null && holderLive(info);
}

/** Remove the stale lock we saw (`seen`), serialized so that only one taker deletes it. */
export function takeOverStale(
	lockPath: string,
	guardPath: string,
	seen: string,
): "removed" | "replaced" | "busy" {
	try {
		mkdirSync(guardPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		try {
			if (Date.now() - statSync(guardPath).mtimeMs > LOCK_GUARD_STALE_MS) {
				rmSync(guardPath, { recursive: true, force: true }); // crashed taker
			}
		} catch {
			// Gone meanwhile.
		}
		return "busy"; // another taker is at work; caller waits briefly before re-reading
	}
	try {
		// Re-check under the guard: only delete the exact stale lock we saw, never a fresh one.
		let current: string;
		try {
			current = readFileSync(lockPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return "removed";
			throw error;
		}
		if (current !== seen) return "replaced";
		rmSync(lockPath, { force: true });
		return "removed";
	} finally {
		rmSync(guardPath, { recursive: true, force: true });
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM"; // EPERM: alive, not ours
	}
}

/**
 * The Connection command: spawns the launcher; pi-env appends `serve --token <hex>`,
 * which the launcher forwards verbatim to the guest daemon. `egressDir` is the M3b approval channel
 * (`egress.ts`); without it the launcher runs with no gate (tests only).
 */
export function launcherCommand({
	workspace,
	disk,
	allowHosts = [],
	label = "pi-bot",
	egressDir,
	bootId,
}: VmOptionsInput & { bootId: string }): string[] {
	return [
		process.execPath,
		path.join(SANDBOX_DIR, "launcher.ts"),
		"--workspace",
		workspace,
		"--disk",
		disk,
		"--allow-hosts",
		allowHosts.join(","),
		"--label",
		label,
		...(egressDir ? ["--egress-dir", egressDir] : []),
		"--boot-id",
		bootId,
	];
}
