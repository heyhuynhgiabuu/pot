// Non-VM unit tests for the sandbox plumbing: allowlist matching, PI_BOT_ALLOW_HOSTS parsing,
// the per-disk launcher lock, PI_BOT_SANDBOX=off selection, host support (runner, guest daemon, KVM), and the
// sandbox hard-fail path.
// None of these boot a VM or touch the network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { fileCredentialStore } from "../../src/core/credentials.ts";
import { openBotHarness } from "../../src/core/harness.ts";
import { createBotModels } from "../../src/core/models.ts";
import {
	assertGlibcSupported,
	assertKvmUsable,
	assertQemuUsable,
	assertQemuVersion,
	assertSandboxSupported,
	createSandboxEnv,
	linuxGlibcVersion,
	parseAllowHosts,
	parseQemuVersion,
} from "../../src/sandbox/env.ts";
import {
	acquireDiskLock,
	chooseVmm,
	diskLockHeld,
	GUEST_CA_BUNDLE,
	GUEST_MITM_CA,
	guestEnv,
	hostMatches,
	kvmUsable,
	processStartTime,
	sandboxHost,
	takeOverStale,
	vmOptions,
} from "../../src/sandbox/lib.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "../helpers/faux-bot.ts";

test("hostMatches: exact, wildcard, case, trailing dot, empty", () => {
	assert.equal(hostMatches("example.com", "example.com"), true, "exact match");
	assert.equal(hostMatches("example.com", "sub.example.com"), false, "no subdomain match");
	assert.equal(hostMatches("example.com", "evilexample.com"), false, "no suffix match");
	assert.equal(hostMatches("*.example.com", "sub.example.com"), true, "star matches subdomains");
	assert.equal(hostMatches("*.example.com", "a.b.example.com"), true, "star matches label chains");
	assert.equal(
		hostMatches("*.example.com", "example.com"),
		false,
		"star does not match the bare domain",
	);
	assert.equal(hostMatches("*", "anything.example.com"), true, "star allows every host");
	assert.equal(hostMatches("EXAMPLE.com", "example.COM"), true, "case-insensitive");
	assert.equal(
		hostMatches("example.com", "example.com."),
		true,
		"hostname trailing dot normalized",
	);
	assert.equal(hostMatches("example.com.", "example.com"), true, "pattern trailing dot normalized");
	assert.equal(hostMatches("", "example.com"), false, "empty pattern matches nothing");
});

test("guestEnv: the guest's CA bundle reaches every client (a venv's requests would otherwise fail TLS before the egress gate)", () => {
	const env = guestEnv();
	assert.equal(env.SSL_CERT_FILE, "/run/gondolin/ca-certificates.crt");
	assert.equal(env.CURL_CA_BUNDLE, GUEST_CA_BUNDLE);
	assert.equal(env.REQUESTS_CA_BUNDLE, GUEST_CA_BUNDLE);
	assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/gondolin/mitm/ca.crt");
	assert.equal(GUEST_MITM_CA, "/etc/gondolin/mitm/ca.crt");
	// Still fixed and host-independent: nothing from the host leaks in.
	assert.deepEqual(Object.keys(env).sort(), [
		"CURL_CA_BUNDLE",
		"HOME",
		"LANG",
		"NODE_EXTRA_CA_CERTS",
		"PATH",
		"REQUESTS_CA_BUNDLE",
		"SSL_CERT_FILE",
	]);
});

test("parseAllowHosts: comma list, whitespace, empties", () => {
	assert.deepEqual(parseAllowHosts(undefined), []);
	assert.deepEqual(parseAllowHosts(""), []);
	assert.deepEqual(parseAllowHosts(" example.com , b.org ,, * "), ["example.com", "b.org", "*"]);
});

const FAST = { waitMs: 0, pollMs: 10 };

function withLockDir<T>(fn: (disk: string, lockPath: string) => Promise<T> | T): Promise<T> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-lock-"));
	const disk = path.join(dir, "root.raw");
	return Promise.resolve(disk)
		.then((lockDisk) => fn(lockDisk, `${lockDisk}.lock`))
		.finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("acquireDiskLock: exclusive, records {pid,startedAt}, releases, takes over dead-pid locks", () =>
	withLockDir(async (disk, lockPath) => {
		const release = await acquireDiskLock(disk);
		const info = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; startedAt: string };
		assert.equal(info.pid, process.pid, "lock holds our pid");
		assert.equal(info.startedAt, processStartTime(process.pid), "and our process start time");
		assert.ok(info.startedAt, "start time is known on this platform");
		assert.equal(
			readdirSync(path.dirname(disk)).some((name) => name.includes(".tmp-")),
			false,
			"no tmp file is left behind",
		);
		await assert.rejects(() => acquireDiskLock(disk, FAST), /live pid/, "live holder = hard error");
		release();
		assert.equal(existsSync(lockPath), false, "release removes the lock file");
		release(); // idempotent
		writeFileSync(lockPath, `${JSON.stringify({ pid: 999999999, startedAt: "x" })}\n`);
		const release2 = await acquireDiskLock(disk, FAST);
		assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, process.pid, "stale taken over");
		release2();
	}));

test("acquireDiskLock: an empty/partial lock is not stale while its writer may be mid-write", () =>
	withLockDir(async (disk, lockPath) => {
		for (const partial of ["", '{"pid":12']) {
			writeFileSync(lockPath, partial); // fresh mtime = a writer that has not finished
			await assert.rejects(
				() => acquireDiskLock(disk, FAST),
				/has not finished/,
				`partial lock ${JSON.stringify(partial)} must not be taken over`,
			);
			assert.equal(readFileSync(lockPath, "utf8"), partial, "the partial lock is untouched");
			// Once old enough it can only be debris from a crashed writer.
			const old = new Date(Date.now() - 60_000);
			utimesSync(lockPath, old, old);
			const release = await acquireDiskLock(disk, FAST);
			release();
		}
	}));

test("acquireDiskLock: pid reuse (live pid, different start time) is a stale lock", () =>
	withLockDir(async (disk, lockPath) => {
		// Our own pid is certainly alive; a different recorded start time means the pid was reused.
		const reused = { pid: process.pid, startedAt: "Thu Jan  1 00:00:00 1970" };
		writeFileSync(lockPath, `${JSON.stringify(reused)}\n`);
		const release = await acquireDiskLock(disk, FAST);
		assert.equal(
			JSON.parse(readFileSync(lockPath, "utf8")).startedAt,
			processStartTime(process.pid),
			"taken over with our real start time",
		);
		release();
	}));

test("diskLockHeld: true only while a live launcher holds the lock (none, held, released, dead pid, reused pid)", () =>
	withLockDir(async (disk, lockPath) => {
		assert.equal(diskLockHeld(disk), false, "no lock file: no launcher");
		const release = await acquireDiskLock(disk);
		assert.equal(diskLockHeld(disk), true, "held by a live process");
		release();
		assert.equal(diskLockHeld(disk), false, "released");
		writeFileSync(lockPath, `${JSON.stringify({ pid: 999999999, startedAt: "x" })}\n`);
		assert.equal(diskLockHeld(disk), false, "a crashed launcher's leftover lock is not running");
		writeFileSync(
			lockPath,
			`${JSON.stringify({ pid: process.pid, startedAt: "Thu Jan  1 00:00:00 1970" })}\n`,
		);
		assert.equal(diskLockHeld(disk), false, "a reused pid is not the launcher");
		writeFileSync(lockPath, '{"pid":12');
		assert.equal(diskLockHeld(disk), false, "garbage is not a running launcher");
		assert.equal(readFileSync(lockPath, "utf8"), '{"pid":12', "reading never edits the lock");
	}));

test("SandboxEnv.running follows the launcher's disk lock and boots nothing", (t) =>
	withLockDir(async (scratchDisk) => {
		try {
			assertSandboxSupported();
		} catch {
			t.skip("sandbox is not supported on this machine");
			return;
		}
		const dataDir = path.dirname(scratchDisk);
		const sandbox = createSandboxEnv({ botId: "running-probe", dataDir, workspace: dataDir });
		const disk = path.join(dataDir, "state", "vm", "running-probe.raw");
		try {
			assert.equal(sandbox.running, false, "false before the first tool call");
			const release = await acquireDiskLock(disk); // what a launcher does when it starts
			assert.equal(sandbox.running, true, "true while the launcher lives");
			release(); // what it does when it exits
			assert.equal(sandbox.running, false, "false once it is gone");
		} finally {
			rmSync(path.join(dataDir, "state"), { recursive: true, force: true });
		}
	}));

test("acquireDiskLock: waits for a live holder that releases, then acquires", () =>
	withLockDir(async (disk) => {
		const releaseFirst = await acquireDiskLock(disk);
		setTimeout(releaseFirst, 300);
		const started = Date.now();
		const release = await acquireDiskLock(disk, { waitMs: 5_000, pollMs: 20 });
		assert.ok(Date.now() - started >= 250, "it waited for the release");
		assert.ok(Date.now() - started < 4_000, "and did not wait out the whole timeout");
		release();
	}));

// The race test below rarely hits this interleaving, so it is pinned here: another taker already replaced the stale
// lock between our read and our guard.
test("takeOverStale: removes only the stale lock it saw, never a lock that replaced it", () =>
	withLockDir((_disk, lockPath) => {
		const guardPath = `${lockPath}.takeover`;
		const stale = `${JSON.stringify({ pid: 999999999, startedAt: "x" })}\n`;
		const fresh = `${JSON.stringify({ pid: process.pid, startedAt: "y" })}\n`;
		writeFileSync(lockPath, fresh);
		takeOverStale(lockPath, guardPath, stale);
		assert.equal(readFileSync(lockPath, "utf8"), fresh, "the replacing lock is kept");
		assert.equal(existsSync(guardPath), false, "the guard is released");
		writeFileSync(lockPath, stale);
		takeOverStale(lockPath, guardPath, stale);
		assert.equal(existsSync(lockPath), false, "the stale lock it saw is removed");
		assert.equal(existsSync(guardPath), false, "the guard is released");
	}));

test("takeOverStale: a busy guard is left to its taker, a crashed taker's guard is cleared", () =>
	withLockDir((_disk, lockPath) => {
		const guardPath = `${lockPath}.takeover`;
		const stale = `${JSON.stringify({ pid: 999999999, startedAt: "x" })}\n`;
		writeFileSync(lockPath, stale);
		mkdirSync(guardPath);
		// takeOverStale reads the wall clock; a future mtime keeps the guard fresh however slow this run is.
		const ahead = (Date.now() + 60_000) / 1000;
		utimesSync(guardPath, ahead, ahead);
		takeOverStale(lockPath, guardPath, stale);
		assert.equal(existsSync(guardPath), true, "a fresh guard belongs to a taker at work");
		assert.equal(readFileSync(lockPath, "utf8"), stale, "only the guard holder removes the lock");
		const old = (Date.now() - 6_000) / 1000;
		utimesSync(guardPath, old, old);
		takeOverStale(lockPath, guardPath, stale);
		assert.equal(existsSync(guardPath), false, "a guard older than 5 s is a crashed taker's");
		assert.equal(
			readFileSync(lockPath, "utf8"),
			stale,
			"the caller retries before taking the lock",
		);
		takeOverStale(lockPath, guardPath, stale);
		assert.equal(existsSync(lockPath), false, "the retry takes over");
	}));

test("processStartTime is stable across TZ changes and acquireDiskLock does not spin forever on a held takeover guard", () =>
	withLockDir(async (disk, lockPath) => {
		const prevTz = process.env.TZ;
		try {
			process.env.TZ = "America/Los_Angeles";
			const t1 = processStartTime(process.pid);
			process.env.TZ = "Asia/Ho_Chi_Minh";
			const t2 = processStartTime(process.pid);
			assert.ok(t1, "expected UTC start time for current process");
			assert.equal(t1, t2, "processStartTime must be invariant across host TZ changes");
		} finally {
			if (prevTz === undefined) delete process.env.TZ;
			else process.env.TZ = prevTz;
		}

		// Stale lock + fresh takeover guard held by another taker: acquireDiskLock must bound wait (no infinite CPU spin).
		const guardPath = `${lockPath}.takeover`;
		writeFileSync(lockPath, `${JSON.stringify({ pid: 999999999, startedAt: "x", tz: "UTC" })}\n`);
		mkdirSync(guardPath);
		try {
			const started = Date.now();
			await assert.rejects(
				() => acquireDiskLock(disk, { waitMs: 0, pollMs: 20 }),
				/stale lock from pid 999999999/,
			);
			assert.ok(Date.now() - started < 3_000, "takeover busy wait must be bounded");
		} finally {
			rmSync(guardPath, { recursive: true, force: true });
		}
	}));

test(
	"acquireDiskLock: concurrent takeover of a stale lock has exactly one winner",
	{ timeout: 30_000 },
	({ signal }) =>
		withLockDir(async (disk, lockPath) => {
			writeFileSync(lockPath, `${JSON.stringify({ pid: 999999999, startedAt: "x" })}\n`);
			const lib = new URL("../../src/sandbox/lib.ts", import.meta.url).href;
			const script = `
import { once } from "node:events";
import { acquireDiskLock } from ${JSON.stringify(lib)};
let release;
try {
  release = await acquireDiskLock(${JSON.stringify(disk)}, { waitMs: 0, pollMs: 5 });
} catch (error) {
  if (!/held by live pid/.test(error.message)) throw error;
}
const disconnected = once(process, "disconnect");
process.send(release ? "WON" : "LOST");
await disconnected;
release?.();`;
			const contenders = Array.from({ length: 8 }, () => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
					signal,
					stdio: ["ignore", "ignore", "inherit", "ipc"],
				});
				const exited = new Promise<void>((resolve) => {
					if (child.pid === undefined) resolve();
					else child.once("exit", () => resolve());
				});
				const result = new Promise<string>((resolve, reject) => {
					child.once("message", (message) => resolve(String(message)));
					child.once("error", reject);
					child.once("exit", (code) =>
						reject(new Error(`lock contender exited before reporting: ${code}`)),
					);
				});
				return { child, exited, result };
			});
			try {
				const results = await Promise.all(contenders.map(({ result }) => result));
				assert.equal(results.filter((r) => r === "WON").length, 1, `winners: ${results.join(",")}`);
				assert.equal(results.filter((r) => r === "LOST").length, 7, `losers: ${results.join(",")}`);
			} finally {
				// Keep the lock held until every contender has attempted to acquire it.
				for (const { child } of contenders) if (child.connected) child.disconnect();
				await Promise.all(contenders.map(({ exited }) => exited));
			}
		}),
);

test("PI_BOT_SANDBOX=off selects the host environment and warns once on stderr", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-off-"));
	const previous = process.env.PI_BOT_SANDBOX;
	process.env.PI_BOT_SANDBOX = "off";
	const writes: string[] = [];
	const originalWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		writes.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const bot = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		});
		assert.equal(bot.sandboxed, false, "the env var must select the host environment");
		await bot.close();
	} finally {
		process.stderr.write = originalWrite;
		if (previous === undefined) delete process.env.PI_BOT_SANDBOX;
		else process.env.PI_BOT_SANDBOX = previous;
		rmSync(dataDir, { recursive: true, force: true });
	}
	assert.ok(
		writes.join("").includes("PI_BOT_SANDBOX=off"),
		`expected the off warning on stderr, got: ${JSON.stringify(writes)}`,
	);
});

test("sandbox preflight hard-fails when the guest image is missing", () => {
	const previous = process.env.GONDOLIN_GUEST_DIR;
	process.env.GONDOLIN_GUEST_DIR = "/nonexistent-gondolin-guest-dir";
	try {
		assert.throws(() => assertSandboxSupported(), /pi-bot sandbox:/);
	} finally {
		if (previous === undefined) delete process.env.GONDOLIN_GUEST_DIR;
		else process.env.GONDOLIN_GUEST_DIR = previous;
	}
});

test("openBotHarness refuses to start (no silent fallback) when the sandbox cannot be created", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-hardfail-"));
	const previous = process.env.GONDOLIN_GUEST_DIR;
	process.env.GONDOLIN_GUEST_DIR = "/nonexistent-gondolin-guest-dir";
	try {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		await assert.rejects(
			() =>
				openBotHarness({
					models,
					dataDir,
					model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
					sandbox: true,
				}),
			/pi-bot sandbox:/,
			"opening must fail hard, never fall back to unsandboxed tools",
		);
	} finally {
		if (previous === undefined) delete process.env.GONDOLIN_GUEST_DIR;
		else process.env.GONDOLIN_GUEST_DIR = previous;
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("sandboxHost: each supported host gets a guest daemon of its arch; only macOS arm64 and Linux x64 have a krun runner", () => {
	assert.deepEqual(sandboxHost("darwin", "arm64"), {
		runnerPackage: "@earendil-works/gondolin-krun-runner-darwin-arm64",
		qemuBinary: "qemu-system-aarch64",
		guestDaemon: "pi-env-linux-arm64",
	});
	assert.deepEqual(sandboxHost("linux", "x64"), {
		runnerPackage: "@earendil-works/gondolin-krun-runner-linux-x64",
		qemuBinary: "qemu-system-x86_64",
		guestDaemon: "pi-env-linux-x64",
	});
	assert.deepEqual(sandboxHost("linux", "arm64"), {
		qemuBinary: "qemu-system-aarch64",
		guestDaemon: "pi-env-linux-arm64",
	});
	assert.equal(sandboxHost("darwin", "x64"), undefined, "no packaged runner for Intel macOS");
	assert.equal(sandboxHost("win32", "x64"), undefined);
});

test("chooseVmm: krun where a runner exists, qemu where none does, PI_BOT_SANDBOX_VMM overrides, bad values fail", () => {
	const withRunner = sandboxHost("linux", "x64");
	const noRunner = sandboxHost("linux", "arm64");
	assert.ok(withRunner && noRunner);
	assert.equal(chooseVmm(withRunner, undefined), "krun");
	assert.equal(chooseVmm(withRunner, ""), "krun");
	assert.equal(chooseVmm(noRunner, undefined), "qemu");
	assert.equal(
		chooseVmm(withRunner, " QEMU "),
		"qemu",
		"qemu can replace krun (no KVM, old glibc)",
	);
	assert.equal(chooseVmm(noRunner, "qemu"), "qemu");
	assert.throws(
		() => chooseVmm(noRunner, "krun", "linux/arm64"),
		/no krun runner for linux\/arm64.*PI_BOT_SANDBOX_VMM=qemu/,
	);
	assert.throws(() => chooseVmm(withRunner, "kvm"), /must be "krun" or "qemu"/);
});

test("chooseVmm: without KVM a krun host picks qemu, unless PI_BOT_SANDBOX_VMM asks for krun", () => {
	const withRunner = sandboxHost("linux", "x64");
	const noRunner = sandboxHost("linux", "arm64");
	assert.ok(withRunner && noRunner);
	const noKvm = () => false;
	assert.equal(chooseVmm(withRunner, undefined, "linux/x64", noKvm), "qemu");
	assert.equal(
		chooseVmm(withRunner, undefined, "linux/x64", () => true),
		"krun",
	);
	assert.equal(
		chooseVmm(withRunner, "krun", "linux/x64", noKvm),
		"krun",
		"an explicit choice is kept",
	);
	let probed = false;
	assert.equal(
		chooseVmm(noRunner, undefined, "linux/arm64", () => {
			probed = true;
			return true;
		}),
		"qemu",
	);
	assert.equal(probed, false, "no KVM probe where krun cannot run anyway");
});

test("vmOptions: without an override a krun host keeps krun, or takes qemu on Linux without KVM", async (t) => {
	if (!sandboxHost()?.runnerPackage) return t.skip("no krun runner on this host");
	const krun = process.platform !== "linux" || kvmUsable();
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-vmopts-krun-"));
	const previous = process.env.PI_BOT_SANDBOX_VMM;
	delete process.env.PI_BOT_SANDBOX_VMM;
	try {
		const disk = path.join(dir, "vm", "b.raw");
		mkdirSync(path.dirname(disk));
		writeFileSync(disk, "");
		const sandbox = (await vmOptions({ workspace: dir, disk })).sandbox;
		if (krun) {
			assert.equal(sandbox?.vmm, "krun");
			assert.match(sandbox?.krunRunnerPath ?? "", /gondolin-krun-runner$/);
			assert.equal(sandbox?.qemuPath, undefined);
		} else {
			assert.equal(sandbox?.vmm, "qemu");
			assert.equal(sandbox?.qemuPath, sandboxHost()?.qemuBinary);
			assert.equal(sandbox?.krunRunnerPath, undefined);
		}
	} finally {
		if (previous !== undefined) process.env.PI_BOT_SANDBOX_VMM = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("vmOptions: the qemu backend names the host's QEMU binary and the raw disk, and takes no krun runner", async (t) => {
	if (!sandboxHost()) return t.skip("sandbox is not supported on this host");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-vmopts-"));
	const previous = process.env.PI_BOT_SANDBOX_VMM;
	process.env.PI_BOT_SANDBOX_VMM = "qemu";
	try {
		const disk = path.join(dir, "vm", "b.raw");
		mkdirSync(path.dirname(disk));
		writeFileSync(disk, "");
		const options = await vmOptions({ workspace: dir, disk });
		const sandbox = options.sandbox;
		assert.ok(sandbox);
		assert.equal(sandbox.vmm, "qemu");
		assert.equal(sandbox.qemuPath, sandboxHost()?.qemuBinary);
		assert.equal(sandbox.rootDiskPath, disk);
		assert.equal(sandbox.rootDiskFormat, "raw");
		assert.equal(typeof sandbox.imagePath, "string");
		assert.ok((sandbox.imagePath as string).length > 0);
		assert.equal("krunRunnerPath" in sandbox, false);
	} finally {
		if (previous === undefined) delete process.env.PI_BOT_SANDBOX_VMM;
		else process.env.PI_BOT_SANDBOX_VMM = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assertSandboxSupported: an unknown PI_BOT_SANDBOX_VMM refuses to start, never falls back", (t) => {
	if (!sandboxHost()) return t.skip("sandbox is not supported on this host");
	const previous = process.env.PI_BOT_SANDBOX_VMM;
	process.env.PI_BOT_SANDBOX_VMM = "bogus";
	try {
		assert.throws(() => assertSandboxSupported(), /PI_BOT_SANDBOX_VMM must be "krun" or "qemu"/);
	} finally {
		if (previous === undefined) delete process.env.PI_BOT_SANDBOX_VMM;
		else process.env.PI_BOT_SANDBOX_VMM = previous;
	}
});

test("assertQemuUsable: reads the version a real executable prints", {
	skip: process.platform === "win32",
}, () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-qemu-bin-"));
	try {
		const fake = (name: string, body: string) => {
			const file = path.join(dir, name);
			writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
			return file;
		};
		assert.doesNotThrow(() => assertQemuUsable(fake("new", "echo 'QEMU emulator version 8.2.2'")));
		assert.throws(
			() => assertQemuUsable(fake("old", "echo 'QEMU emulator version 6.2.0'")),
			/QEMU 6\.2/,
		);
		assert.throws(
			() => assertQemuUsable(fake("broken", "exit 1")),
			/is not installed or does not run/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseQemuVersion and assertQemuVersion: 7.2 and newer pass; older or unreadable output fails with a plain hint", () => {
	const banner = (v: string) =>
		`QEMU emulator version ${v}\nCopyright (c) 2003-2023 Fabrice Bellard`;
	assert.deepEqual(parseQemuVersion(banner("8.2.2 (Debian 1:8.2.2+ds-0ubuntu1)")), [8, 2]);
	for (const v of ["7.2.0", "7.2.15", "8.0.0", "10.1.0"]) {
		assert.doesNotThrow(() => assertQemuVersion("qemu-system-aarch64", banner(v)), v);
	}
	assert.throws(
		() => assertQemuVersion("qemu-system-aarch64", banner("6.2.0")),
		/must be QEMU 7\.2 or newer, this host has QEMU 6\.2.*PI_BOT_SANDBOX=off/,
	);
	assert.throws(() => assertQemuVersion("qemu-system-aarch64", banner("7.1.0")), /QEMU 7\.1/);
	assert.throws(
		() => assertQemuVersion("qemu-system-aarch64", "not qemu"),
		/no readable QEMU version/,
	);
});

test("assertQemuUsable: a binary that is not installed fails with a plain hint", () => {
	assert.throws(
		() => assertQemuUsable("qemu-system-pibot-missing"),
		/pi-bot sandbox: qemu-system-pibot-missing is not installed.*PI_BOT_SANDBOX=off/,
	);
});

test("assertKvmUsable: a missing KVM device fails with a plain hint, a read-write one passes", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-kvm-"));
	try {
		assert.throws(
			() => assertKvmUsable(path.join(dir, "kvm")),
			/pi-bot sandbox: .*kvm is missing or not read-write.*PI_BOT_SANDBOX=off/,
		);
		assert.equal(kvmUsable(path.join(dir, "kvm")), false);
		const device = path.join(dir, "kvm-rw");
		writeFileSync(device, "");
		assert.doesNotThrow(() => assertKvmUsable(device));
		assert.equal(kvmUsable(device), true);
		// Read-only is not enough: krun opens KVM read-write. Root bypasses file write checks, so only as a normal user.
		if (process.getuid?.() !== 0) {
			const readOnly = path.join(dir, "kvm-ro");
			writeFileSync(readOnly, "", { mode: 0o444 });
			assert.throws(() => assertKvmUsable(readOnly), /not read-write/);
			assert.equal(kvmUsable(readOnly), false);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assertGlibcSupported: glibc 2.36 and newer pass; older, missing or garbled versions fail with a plain hint", () => {
	for (const version of ["2.36", "2.39", "2.40.1", "3.0"]) {
		assert.doesNotThrow(() => assertGlibcSupported(version), version);
	}
	assert.throws(
		() => assertGlibcSupported("2.35"),
		/needs glibc 2\.36 or newer, this host has glibc 2\.35.*PI_BOT_SANDBOX=off/,
	);
	assert.throws(() => assertGlibcSupported("1.99"), /glibc 1\.99/);
	assert.throws(() => assertGlibcSupported(undefined), /this host has no glibc/);
	assert.throws(() => assertGlibcSupported("2"), /needs glibc/);
	for (const garbled of [
		"weird",
		"",
		"   ",
		"3.",
		"3.foo",
		"2.36.foo",
		"Infinity.0",
		"0x3.0",
		"2.36e0",
	]) {
		assert.throws(() => assertGlibcSupported(garbled), /needs glibc/, JSON.stringify(garbled));
	}
});

test("linuxGlibcVersion: on a glibc Linux host (CI) the real lookup returns a version the preflight accepts", {
	skip: process.platform !== "linux" ? "Linux only" : false,
}, () => {
	const version = linuxGlibcVersion();
	assert.match(version ?? "", /^\d+\.\d+/, "CI runs on glibc Linux");
	assert.doesNotThrow(() => assertGlibcSupported(version));
});
