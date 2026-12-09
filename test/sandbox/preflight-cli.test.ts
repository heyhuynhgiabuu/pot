// Unit tests for the sandbox preflight CLI decision logic (M11): injects fake host facts, never boots a VM.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
	assertHostSupported,
	assertKvmUsable,
	assertQemuUsable,
	assertQemuVersion,
	evaluatePreflight,
	PreflightError,
	parseLinuxFamily,
} from "../../src/sandbox/preflight.ts";
import { runPreflightCli } from "../../src/sandbox/preflight-cli.ts";

test("parseLinuxFamily: classifies Debian/Ubuntu, Fedora/RHEL, and unknown distros", () => {
	assert.equal(parseLinuxFamily('ID=ubuntu\nID_LIKE=debian\nNAME="Ubuntu"'), "debian");
	assert.equal(parseLinuxFamily('ID=debian\nPRETTY_NAME="Debian GNU/Linux 12"'), "debian");
	assert.equal(parseLinuxFamily("ID=fedora\nVERSION_ID=41"), "fedora");
	assert.equal(parseLinuxFamily('ID=rocky\nID_LIKE="rhel centos fedora"'), "fedora");
	assert.equal(parseLinuxFamily("ID=alpine\nVERSION_ID=3.20"), "other");
});

test("evaluatePreflight: darwin-arm64 defaults to krun and succeeds", () => {
	const result = evaluatePreflight({ platform: "darwin", arch: "arm64" });
	assert.deepEqual(result, {
		ok: true,
		sandbox: "on",
		vmm: "krun",
		platform: "darwin",
		arch: "arm64",
		message: "Preflight OK: darwin/arm64 (sandbox backend: krun)",
	});
});

test("evaluatePreflight: darwin-arm64 with PI_BOT_SANDBOX_VMM=qemu checks QEMU and prints brew fix on failure", () => {
	const ok = evaluatePreflight({
		platform: "darwin",
		arch: "arm64",
		vmmEnv: "qemu",
		qemuCheck: (binary) => {
			assert.equal(binary, "qemu-system-aarch64");
			assertQemuVersion(binary, "QEMU emulator version 9.0.0");
		},
	});
	assert.equal(ok.ok, true);
	if (ok.ok && ok.sandbox === "on") assert.equal(ok.vmm, "qemu");

	const fail = evaluatePreflight({
		platform: "darwin",
		arch: "arm64",
		vmmEnv: "qemu",
		qemuCheck: (binary) => assertQemuVersion(binary, `${binary}: not found`),
	});
	assert.equal(fail.ok, false);
	if (!fail.ok) {
		assert.equal(fail.kind, "qemu");
		assert.match(fail.error, /qemu-system-aarch64 must be QEMU 7\.2 or newer/);
		assert.match(fail.fix, /brew install qemu/);
	}
});

test("evaluatePreflight: linux-x64 with krun passes when glibc >= 2.36 and KVM is rw", () => {
	const result = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		glibcVersion: "2.39",
		kvmCheck: () => {},
		linuxFamily: "debian",
	});
	assert.equal(result.ok, true);
	if (result.ok && result.sandbox === "on") assert.equal(result.vmm, "krun");
});

test("evaluatePreflight: linux-x64 with krun fails cleanly on glibc < 2.36 or musl", () => {
	const oldGlibc = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		glibcVersion: "2.35",
		kvmCheck: () => {},
		linuxFamily: "debian",
	});
	assert.equal(oldGlibc.ok, false);
	if (!oldGlibc.ok) {
		assert.equal(oldGlibc.kind, "glibc");
		assert.match(oldGlibc.error, /glibc 2\.36 or newer, this host has glibc 2\.35/);
		assert.match(oldGlibc.fix, /sudo apt-get update && sudo apt-get install -y qemu-system-x86/);
		assert.match(oldGlibc.fix, /PI_BOT_SANDBOX_VMM=qemu/);
		assert.doesNotMatch(oldGlibc.fix, /unset PI_BOT_SANDBOX_VMM/, "unset keeps krun on a KVM host");
	}

	const musl = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		glibcVersion: undefined,
		kvmCheck: () => {},
		linuxFamily: "other",
	});
	assert.equal(musl.ok, false);
	if (!musl.ok) {
		assert.equal(musl.kind, "glibc");
		assert.match(musl.error, /this host has no glibc/);
	}
});

test("evaluatePreflight: linux-x64 with krun rethrows unexpected non-PreflightError from kvmCheck", () => {
	assert.throws(
		() =>
			evaluatePreflight({
				platform: "linux",
				arch: "x64",
				glibcVersion: "2.36",
				kvmCheck: () => {
					throw new Error("not rw");
				},
			}),
		/not rw/,
	);
});

test("evaluatePreflight: linux-x64 without KVM picks qemu by itself and checks QEMU instead", () => {
	const checked: string[] = [];
	const result = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		glibcVersion: "2.35",
		krunRunnerCheck: () => assert.fail("no krun runner check once qemu is picked"),
		kvmCheck: () => assertKvmUsable("/nonexistent/pibot-kvm-device"),
		qemuCheck: (binary) => checked.push(binary),
	});
	assert.equal(result.ok, true, "old glibc and a missing runner do not matter for qemu");
	if (result.ok && result.sandbox === "on") assert.equal(result.vmm, "qemu");
	assert.deepEqual(checked, ["qemu-system-x86_64"]);

	const noQemu = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		kvmCheck: () => assertKvmUsable("/nonexistent/pibot-kvm-device"),
		qemuCheck: (binary) => assertQemuUsable(`${binary}-pibot-missing`),
		linuxFamily: "debian",
	});
	assert.equal(noQemu.ok, false);
	if (!noQemu.ok) {
		assert.equal(noQemu.kind, "qemu");
		assert.match(noQemu.fix, /apt-get install -y qemu-system-x86/);
		assert.match(noQemu.fix, /QEMU was picked because \/dev\/kvm is not read-write/);
		assert.match(noQemu.fix, /usermod -aG kvm/);
	}
});

test("evaluatePreflight: PI_BOT_SANDBOX_VMM=krun without KVM gives usermod + qemu fix", () => {
	const result = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		vmmEnv: "krun",
		glibcVersion: "2.36",
		kvmCheck: () => assertKvmUsable("/nonexistent/pibot-kvm-device"),
		linuxFamily: "fedora",
	});
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.kind, "kvm");
		assert.match(result.error, /missing or not read-write/);
		assert.match(result.fix, /sudo usermod -aG kvm "\$USER"/);
		assert.match(result.fix, /sudo dnf install -y qemu-system-x86/);
		assert.match(result.fix, /unset PI_BOT_SANDBOX_VMM/);
		assert.match(result.fix, /PI_BOT_SANDBOX_VMM=qemu/);
	}
});

test("assertHostSupported: on linux krun, missing runner fails before glibc and the KVM assertion", () => {
	let glibcRead = false;
	let kvmCalled = false;
	const factsWithThrowingRunner = {
		platform: "linux",
		arch: "x64",
		get glibcVersion() {
			glibcRead = true;
			return "2.35";
		},
		krunRunnerCheck: () => {
			throw new PreflightError(
				"runner",
				"pi-bot sandbox: krun runner for linux/x64 is missing or not executable",
			);
		},
		vmmEnv: "krun",
		kvmCheck: () => {
			kvmCalled = true;
		},
	};
	assert.throws(
		() => assertHostSupported(factsWithThrowingRunner),
		/krun runner for linux\/x64 is missing/,
	);
	assert.equal(glibcRead, false, "glibc must not be read when krun runner check fails");
	assert.equal(kvmCalled, false, "KVM check must not run when krun runner check fails");

	const evaluated = evaluatePreflight({
		platform: "linux",
		arch: "x64",
		vmmEnv: "krun",
		glibcVersion: "2.35",
		krunRunnerCheck: () => {
			throw new PreflightError(
				"runner",
				"pi-bot sandbox: krun runner for linux/x64 is missing or not executable",
			);
		},
		kvmCheck: () => {
			kvmCalled = true;
		},
	});
	assert.equal(evaluated.ok, false);
	if (!evaluated.ok) {
		assert.equal(evaluated.kind, "runner");
		assert.match(evaluated.error, /krun runner for linux\/x64 is missing/);
		assert.match(evaluated.fix, /npm ci --ignore-scripts/);
	}
});

test("evaluatePreflight: linux-arm64 defaults to qemu, rejects krun, and checks QEMU >= 7.2", () => {
	const ok = evaluatePreflight({
		platform: "linux",
		arch: "arm64",
		qemuCheck: (binary) => {
			assert.equal(binary, "qemu-system-aarch64");
			assertQemuVersion(binary, "QEMU emulator version 8.2.2");
		},
		linuxFamily: "debian",
	});
	assert.equal(ok.ok, true);
	if (ok.ok && ok.sandbox === "on") assert.equal(ok.vmm, "qemu");

	const oldQemu = evaluatePreflight({
		platform: "linux",
		arch: "arm64",
		qemuCheck: (binary) => assertQemuVersion(binary, "QEMU emulator version 6.2.0"),
		linuxFamily: "debian",
	});
	assert.equal(oldQemu.ok, false);
	if (!oldQemu.ok) {
		assert.equal(oldQemu.kind, "qemu");
		assert.match(oldQemu.error, /QEMU 7\.2 or newer, this host has QEMU 6\.2/);
		assert.match(oldQemu.fix, /sudo apt-get update && sudo apt-get install -y qemu-system-arm/);
	}

	const krunDenied = evaluatePreflight({
		platform: "linux",
		arch: "arm64",
		vmmEnv: "krun",
	});
	assert.equal(krunDenied.ok, false);
	if (!krunDenied.ok) {
		assert.equal(krunDenied.kind, "vmm");
		assert.match(krunDenied.error, /no krun runner for linux\/arm64/);
		assert.match(krunDenied.fix, /PI_BOT_SANDBOX_VMM=qemu/);
	}
});

test("evaluatePreflight: unsupported platform and bogus PI_BOT_SANDBOX_VMM fail with clear fixes", () => {
	const darwinX64 = evaluatePreflight({ platform: "darwin", arch: "x64" });
	assert.equal(darwinX64.ok, false);
	if (!darwinX64.ok) {
		assert.equal(darwinX64.kind, "platform");
		assert.match(darwinX64.error, /unsupported platform darwin\/x64/);
		assert.match(darwinX64.fix, /PI_BOT_SANDBOX=off/);
	}

	const win = evaluatePreflight({ platform: "win32", arch: "x64" });
	assert.equal(win.ok, false);
	if (!win.ok) assert.equal(win.kind, "platform");

	const badVmm = evaluatePreflight({ platform: "linux", arch: "x64", vmmEnv: "docker" });
	assert.equal(badVmm.ok, false);
	if (!badVmm.ok) {
		assert.equal(badVmm.kind, "vmm");
		assert.match(badVmm.error, /must be "krun" or "qemu"/);
	}
});

test("evaluatePreflight: only exact PI_BOT_SANDBOX=off skips sandbox checks", () => {
	const result = evaluatePreflight({
		platform: "win32",
		arch: "x64",
		sandboxEnv: "off",
	});
	assert.equal(result.ok, true);
	if (result.ok) {
		assert.equal(result.sandbox, "off");
		assert.match(result.message, /PI_BOT_SANDBOX=off/);
	}

	for (const nonExact of ["OFF", " off ", "false"]) {
		const checked = evaluatePreflight({
			platform: "win32",
			arch: "x64",
			sandboxEnv: nonExact,
		});
		assert.equal(checked.ok, false, JSON.stringify(nonExact));
	}
});

test("runPreflightCli: writes status on success and Error + To fix on failure", () => {
	const out: string[] = [];
	const err: string[] = [];
	const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };

	assert.equal(runPreflightCli({ platform: "darwin", arch: "arm64" }, io), 0);
	assert.match(out[0] ?? "", /Preflight OK: darwin\/arm64 \(sandbox backend: krun\)/);
	assert.equal(err.length, 0);

	out.length = 0;
	err.length = 0;
	assert.equal(runPreflightCli({ platform: "darwin", arch: "x64" }, io), 1);
	assert.equal(out.length, 0);
	assert.match(err.join("\n"), /^Error: pi-bot sandbox: unsupported platform/m);
	assert.match(err.join("\n"), /^To fix:/m);
});

test("preflight-cli subprocess handles PI_BOT_SANDBOX=off and invalid PI_BOT_SANDBOX_VMM", () => {
	const cliPath = new URL("../../src/sandbox/preflight-cli.ts", import.meta.url).pathname;
	const off = spawnSync(process.execPath, [cliPath], {
		env: { ...process.env, PI_BOT_SANDBOX: "off" },
		encoding: "utf8",
	});
	assert.equal(off.status, 0);
	assert.match(off.stderr, /Warning:.*PI_BOT_SANDBOX=off/);

	const bad = spawnSync(process.execPath, [cliPath], {
		env: { ...process.env, PI_BOT_SANDBOX: "", PI_BOT_SANDBOX_VMM: "bogus" },
		encoding: "utf8",
	});
	assert.equal(bad.status, 1);
	assert.match(bad.stderr, /Error:/);
	assert.match(bad.stderr, /To fix:/);
});
