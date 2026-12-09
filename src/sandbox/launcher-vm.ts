// pi-bot sandbox VM owner (port of spikes/s1-gondolin/launcher.mjs), started by launcher.ts in
// its own session/process group (see there). Boots one Gondolin VM (krun backend, or qemu where krun has no runner),
// mounts /workspace from a host directory, copies the pi-env Linux daemon into the guest, then
// runs it with this process's stdin/stdout/stderr piped through — so pi-env's Connection talks
// to the daemon in the VM as if it were a local child.
//
// Upstream pattern: apps/p2/plugins/envs/sandbox/p2-sandbox.mjs, simplified: this process
// itself holds the VM (no separate supervisor), and the VM dies with its stdin (that is also
// how a pi-env teardown, a lost client, or a SIGKILLed parent cleans up: stdin ends).
//
// Invocation (by launcher.ts, from pi-env's Connection `program [...args, "serve", "--token", t]`):
//   node launcher-vm.ts --workspace DIR --disk FILE --allow-hosts a,b --label L serve --token <hex>
// Everything after the options is forwarded verbatim to the guest daemon.
//
// Config via argv only; the guest environment is a fixed allowlist (never process.env).
// Informational progress goes to stderr only with PI_BOT_DEBUG=1; real errors always print.
//
// Until the daemon runs, a newline goes to stdout every few seconds: pi-env's 30 s silence watchdog starts at spawn and
// counts every stdout byte as life (connection.js `#onData` sets `lastSeen` before it looks for the sync line), and the
// client discards everything before the daemon's `PI-ENV <token>` line (pi-env docs/protocol.md "Sync"). So a boot
// may take up to pi-env's 60 s start timeout (START_TIMEOUT_MS) instead of 30 s. The liveness part is pi-env code, not
// its docs: test/sandbox/boot-heartbeat.test.ts pins it against the real Connection.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { ExecProcess, VM } from "@earendil-works/gondolin";
import {
	acquireDiskLock,
	CLOSE_TIMEOUT_MS,
	guestDaemonHostPath,
	launcherEndedLine,
	launcherReadyLine,
	vmOptions,
} from "./lib.ts";

// Set once the ready line is out; `sayEnded` stays silent after it.
let readyLineWritten = false;

/**
 * Tells the client this launcher ended before its VM was ready, so it hands the boot slot on now instead of after the
 * slot timeout (boot-queue.ts). Called only after the disk lock is released: a retry spawned on this line must not
 * spend its own start time waiting for our disk. `writeSync` because `process.exit` may drop an async pipe write.
 */
function sayEnded(): void {
	if (readyLineWritten) return;
	try {
		writeSync(2, launcherEndedLine(options.bootId ?? ""));
	} catch {
		// The client is gone; nobody waits for the slot through this pipe.
	}
}

function fail(message: string): never {
	process.stderr.write(`pi-bot-launcher: ${message}\n`);
	sayEnded(); // every caller runs before the disk lock is held
	process.exit(2);
}

/** Progress lines, only with PI_BOT_DEBUG=1; errors always print. */
function debugLine(text: string): void {
	if (process.env.PI_BOT_DEBUG === "1") process.stderr.write(`pi-bot-launcher: ${text}\n`);
}

/** `--key value` pairs before the daemon arguments (the first non-option starts them). */
function parseOptions(argv: string[]): { options: Record<string, string>; daemonArgs: string[] } {
	const options: Record<string, string> = {};
	const rest: string[] = [];
	for (let i = 0; i < argv.length; ) {
		const arg = argv[i];
		if (
			arg === "--workspace" ||
			arg === "--disk" ||
			arg === "--label" ||
			arg === "--egress-dir" ||
			arg === "--boot-id"
		) {
			const key = arg.slice(2);
			options[key === "egress-dir" ? "egressDir" : key === "boot-id" ? "bootId" : key] =
				argv[i + 1] ?? "";
			i += 2;
		} else if (arg === "--allow-hosts") {
			options.allowHosts = argv[i + 1] ?? "";
			i += 2;
		} else {
			rest.push(...argv.slice(i));
			break;
		}
	}
	return { options, daemonArgs: rest };
}

const { options, daemonArgs } = parseOptions(process.argv.slice(2));
if (!options.workspace) fail("--workspace DIR is required");
if (!options.disk) fail("--disk FILE is required");
if (daemonArgs[0] !== "serve") {
	fail(`expected the daemon arguments from pi-env, got: ${daemonArgs.join(" ")}`);
}

const workspace = path.resolve(options.workspace);
try {
	mkdirSync(workspace, { recursive: true });
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
const disk = path.resolve(options.disk);

// The VM dies with this process: stdin end (client gone), SIGTERM or SIGHUP (pi-env teardown,
// forwarded by launcher.ts), or the daemon exiting. SIGINT is ignored: this process is in its
// own session, so a terminal Ctrl-C never reaches it or the krun runner; the parent CLI aborts
// the in-flight tool and then tears us down (stdin EOF, then SIGTERM). Without this cleanup,
// every crashed client would leak a krun runner. These handlers are registered before the
// (possibly waiting) disk-lock acquisition below so a teardown during the wait still exits.
let releaseDiskLock: (() => void) | undefined;
let vm: VM | undefined;
// Set once the first exec proved the guest is up; teardown syncs only a booted, still-running VM.
let vmReady = false;
// Below CLOSE_TIMEOUT_MS so a wedged guest still gets a real vm.close() before the forced kill.
const SYNC_TIMEOUT_MS = 3_000;
let daemon: ExecProcess | undefined;
let closing = false;
let stdinEnded = false;
const pendingStdin: Buffer[] = [];
function closeVmAndExit(why: string, code: number): void {
	if (closing) return;
	closing = true;
	debugLine(`closing VM (${why})`);
	// Explicit exit path that releases the lock even when vm.close() hangs: a ref'd timer
	// force-exits (killing the runner we spawned) instead of relying on the event loop.
	const forceTimer = setTimeout(() => {
		debugLine(`vm.close() still running after ${CLOSE_TIMEOUT_MS} ms; forcing exit`);
		try {
			execFileSync("pkill", ["-KILL", "-P", String(process.pid)], { stdio: "ignore" });
		} catch {
			// No children, or pkill unavailable.
		}
		releaseDiskLock?.();
		sayEnded();
		process.exit(code);
	}, CLOSE_TIMEOUT_MS);
	void (async () => {
		try {
			// vm.close() only signals the runner (gondolin terminateChild: SIGTERM, then SIGKILL), so root-disk writes
			// still in the guest page cache would be lost or leave a disk that no longer boots. vm.exec auto-starts a VM
			// (core.js), so a VM that is still booting or whose runner is gone (getHostPid, core.d.ts:130) is not synced;
			// the 3 s cap leaves vm.close() time before the force timer. Test: test/sandbox/rootfs-persist.test.ts.
			if (vm && vmReady && vm.getHostPid() !== null) {
				await vm
					.exec(["/bin/sync"], { signal: AbortSignal.timeout(SYNC_TIMEOUT_MS) })
					.catch(() => {});
			}
			await vm?.close().catch(() => {});
		} catch {}
		clearTimeout(forceTimer);
		releaseDiskLock?.();
		sayEnded();
		process.exit(code);
	})();
}

// stdin flows from the start: EOF must be seen even before the daemon runs (a crashed
// client closes the pipe write end; a paused stream would never emit 'end').
process.stdin.on("data", (chunk: Buffer) => {
	if (daemon) daemon.write(chunk);
	else pendingStdin.push(chunk);
});
process.stdin.on("end", () => {
	stdinEnded = true;
	if (daemon) daemon.end();
	else closeVmAndExit("stdin end before daemon", 0);
});
process.stdin.on("error", () => closeVmAndExit("stdin error", 0));
process.on("SIGTERM", () => closeVmAndExit("SIGTERM", 143));
process.on("SIGHUP", () => closeVmAndExit("SIGHUP", 129));
process.on("SIGINT", () => {
	// Ignored: teardown is stdin EOF / SIGTERM / SIGHUP only (see above).
});
process.on("exit", () => releaseDiskLock?.());

// Before the disk-lock wait: that wait counts against pi-env's watchdog too. The same stream as the daemon's output, so
// a newline written before `clearInterval` below drains before the daemon's first byte.
const HEARTBEAT_MS = 5_000;
process.stdout.on("error", () => closeVmAndExit("stdout error", 0));
process.stdout.write("\n");
const heartbeat = setInterval(() => process.stdout.write("\n"), HEARTBEAT_MS);
heartbeat.unref();

// One launcher per VM disk; waits briefly for a previous launcher that is still closing.
try {
	releaseDiskLock = await acquireDiskLock(disk);
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
if (closing) await new Promise(() => {}); // teardown began while waiting; closeVmAndExit exits

try {
	const t0 = performance.now();
	const { VM } = await import("@earendil-works/gondolin");
	vm = await VM.create(
		await vmOptions({
			workspace,
			disk,
			allowHosts: (options.allowHosts ?? "")
				.split(",")
				.map((h) => h.trim())
				.filter(Boolean),
			label: options.label ?? "pi-bot",
			...(options.egressDir ? { egressDir: path.resolve(options.egressDir) } : {}),
		}),
	);
	// First exec completes when the guest is up (assets, boot, VFS mount ready).
	await vm.exec("true");
	vmReady = true;
	debugLine(`VM ready in ${Math.round(performance.now() - t0)} ms`);
	if (stdinEnded) {
		closeVmAndExit("stdin ended during boot", 0);
		await new Promise(() => {}); // a boot that went on could write the ready line after closing began
	}

	// Copy the daemon into the guest (writeGuestFile over virtio-serial), then chmod.
	const guestDaemon = "/opt/pi-env/pi-env";
	const t1 = performance.now();
	await vm.fs.mkdir("/opt/pi-env", { recursive: true });
	await vm.fs.writeFile(guestDaemon, readFileSync(guestDaemonHostPath()));
	const chmod = await vm.exec(["/bin/chmod", "755", guestDaemon]);
	if (chmod.exitCode !== 0) throw new Error(`chmod failed: ${chmod.stderr.trim()}`);
	debugLine(`daemon installed in ${Math.round(performance.now() - t1)} ms`);

	// Run the daemon with the launcher's stdio. Its first stdout line is `PI-ENV <token>`,
	// which pi-env's Connection waits for; only the daemon's stdout may reach ours.
	const t2 = performance.now();
	daemon = vm.exec([guestDaemon, ...daemonArgs.map(String)], {
		stdin: true,
		stdout: "pipe",
		stderr: "pipe",
		cwd: "/",
	});
	for (const chunk of pendingStdin) daemon.write(chunk);
	pendingStdin.length = 0;
	if (stdinEnded) daemon.end();
	clearInterval(heartbeat); // after the sync line a newline would be read as a frame
	daemon.stdout?.on("data", (chunk: Buffer) => process.stdout.write(chunk));
	daemon.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
	debugLine(`daemon started in ${Math.round(performance.now() - t2)} ms`);
	process.stderr.write(launcherReadyLine(options.bootId ?? ""));
	readyLineWritten = true;

	const result = await daemon.result;
	debugLine(`daemon exited with ${result.exitCode}`);
	closeVmAndExit("daemon exit", result.exitCode === 0 ? 0 : 1);
} catch (error) {
	if (!closing) {
		process.stderr.write(
			`pi-bot-launcher: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
		);
		closeVmAndExit("launcher error", 1);
	}
	// Already closing: this error is teardown noise (e.g. in-flight execs failing during
	// vm.close()); the running closeVmAndExit exits the process.
}
