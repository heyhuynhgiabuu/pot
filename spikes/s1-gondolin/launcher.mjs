// S1 launcher: the pi-env Connection command. Boots one Gondolin VM (krun backend, no
// QEMU), mounts /workspace from a host directory, copies the pi-env Linux daemon into
// the guest, then runs it with this process's stdin/stdout/stderr piped through — so
// pi-env's Connection talks to the daemon in the VM as if it were a local child.
//
// Upstream pattern: apps/p2/plugins/envs/sandbox/p2-sandbox.mjs (fetched to /tmp/s1-ref),
// simplified for one spike process: the launcher itself holds the VM (no separate
// supervisor), and the VM dies with the launcher's stdin (that is also how a pi-env
// teardown, a lost client, or a SIGKILLed parent cleans up: stdin ends).
//
// Invocation by pi-env's Connection (dist/connection.js spawns
// `program [...args, "serve", "--token", token]`):
//   node launcher.mjs --workspace DIR --disk FILE --allow-hosts a,b --label L serve --token <hex>
// Everything after the options is forwarded verbatim to the guest daemon.
//
// Config via argv only; the guest environment is a fixed allowlist (never process.env).
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { guestDaemonHostPath, vmOptions } from "./sandbox-lib.mjs";

function fail(message) {
	process.stderr.write(`s1-launcher: ${message}\n`);
	process.exit(2);
}

/** `--key value` pairs before the daemon arguments (the first non-option starts them). */
function parseOptions(argv) {
	const options = {};
	const rest = [];
	for (let i = 0; i < argv.length; ) {
		const arg = argv[i];
		if (arg === "--workspace" || arg === "--disk" || arg === "--label" || arg === "--memory" || arg === "--cpus") {
			options[arg.slice(2)] = argv[i + 1];
			i += 2;
		} else if (arg === "--allow-hosts") {
			options.allowHosts = (argv[i + 1] ?? "")
				.split(",")
				.map((h) => h.trim())
				.filter(Boolean);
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
mkdirSync(workspace, { recursive: true });

// The VM dies with this process: stdin end (client gone), SIGTERM (pi-env teardown),
// or the daemon exiting. Without this, every crashed client would leak a krun runner.
let vm;
let daemon;
let closing = false;
let stdinEnded = false;
const pendingStdin = [];
function closeVmAndExit(why, code) {
	if (closing) return;
	closing = true;
	process.stderr.write(`s1-launcher: closing VM (${why})\n`);
	void (async () => {
		try {
			daemon?.kill();
		} catch {}
		try {
			await vm?.close();
		} catch {}
		process.exit(code);
	})();
}

// stdin flows from the start: EOF must be seen even before the daemon runs (a crashed
// client closes the pipe write end; a paused stream would never emit 'end').
process.stdin.on("data", (chunk) => {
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
process.on("SIGINT", () => closeVmAndExit("SIGINT", 130));
process.on("SIGHUP", () => closeVmAndExit("SIGHUP", 129));

try {
	const t0 = performance.now();
	const { VM } = await import("@earendil-works/gondolin");
	vm = await VM.create(
		await vmOptions({
			workspace,
			disk: path.resolve(options.disk),
			allowHosts: options.allowHosts ?? [],
			memory: options.memory ?? "1G",
			cpus: options.cpus ? Number(options.cpus) : undefined,
			label: options.label ?? "s1",
		}),
	);
	// First exec completes when the guest is up (assets, boot, VFS mount ready).
	await vm.exec("true");
	process.stderr.write(`s1-launcher: VM ready in ${Math.round(performance.now() - t0)} ms\n`);
	if (stdinEnded) closeVmAndExit("stdin ended during boot", 0);

	// Copy the daemon into the guest (writeGuestFile over virtio-serial), then chmod.
	const guestDaemon = "/opt/pi-env/pi-env";
	const t1 = performance.now();
	await vm.fs.mkdir("/opt/pi-env", { recursive: true });
	await vm.fs.writeFile(guestDaemon, readFileSync(guestDaemonHostPath()));
	const chmod = await vm.exec(["/bin/chmod", "755", guestDaemon]);
	if (chmod.exitCode !== 0) throw new Error(`chmod failed: ${chmod.stderr.trim()}`);
	process.stderr.write(`s1-launcher: daemon installed in ${Math.round(performance.now() - t1)} ms\n`);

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
	daemon.stdout.on("data", (chunk) => process.stdout.write(chunk));
	daemon.stderr.on("data", (chunk) => process.stderr.write(chunk));
	process.stderr.write(`s1-launcher: daemon started in ${Math.round(performance.now() - t2)} ms\n`);

	const result = await daemon.result;
	process.stderr.write(`s1-launcher: daemon exited with ${result.exitCode}\n`);
	closeVmAndExit("daemon exit", result.exitCode === 0 ? 0 : 1);
} catch (error) {
	process.stderr.write(
		`s1-launcher: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
	);
	closeVmAndExit("launcher error", 1);
}
