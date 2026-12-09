// Shared sandbox host preflight checks (M11): zero external package dependencies so both `scripts/install.sh`
// (before `npm ci`) and `src/sandbox/env.ts` (at server startup) run the exact same host, VMM, glibc, KVM and QEMU rules.
import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";

/**
 * A host the sandbox runs on: its packaged krun runner (absent where gondolin ships none), the QEMU binary for its
 * arch and the matching guest daemon build.
 */
export type SandboxHost = {
	runnerPackage?: string;
	qemuBinary: string;
	guestDaemon: string;
};

/** The VM backend a sandbox boots with. */
export type SandboxVmm = "krun" | "qemu";

/** Linux package-manager family used only to format install commands in preflight hints. */
export type LinuxDistroFamily = "debian" | "fedora" | "other";

/** Which preflight check failed, used to pair the exact `Error` with its remediation command. */
export type PreflightFailureKind = "platform" | "vmm" | "runner" | "glibc" | "kvm" | "qemu";

/** Host facts read from the machine or injected in unit tests for preflight evaluation. */
export type HostFacts = {
	platform: string;
	arch: string;
	/** Value of `PI_BOT_SANDBOX` (`"off"` skips sandbox checks with a warning). */
	sandboxEnv?: string;
	/** Value of `PI_BOT_SANDBOX_VMM` (`"krun"` or `"qemu"`). */
	vmmEnv?: string;
	/** Test/server seam for krun runner executability check (runs after krun is chosen, before the glibc check). */
	krunRunnerCheck?: () => void;
	/** Runtime glibc version on Linux (e.g. `"2.36"`), or undefined when absent (e.g. musl). */
	glibcVersion?: string;
	/** Test seam for KVM access on Linux/krun; defaults to probing `/dev/kvm`. */
	kvmCheck?: () => void;
	/** Test seam for QEMU usability/version; defaults to running `<qemuBinary> --version`. */
	qemuCheck?: (binary: string) => void;
	/** Linux distribution family for apt/dnf command suggestions (only read on failure when building a fix hint). */
	linuxFamily?: LinuxDistroFamily;
};

/** Outcome of `evaluatePreflight`: either ready (`on`/`off`) or failed with a plain error and fix command. */
export type PreflightResult =
	| { ok: true; sandbox: "off"; message: string }
	| { ok: true; sandbox: "on"; vmm: SandboxVmm; platform: string; arch: string; message: string }
	| { ok: false; kind: PreflightFailureKind; error: string; fix: string };

/** Failure thrown by host preflight checks; preserves the exact `Error` messages callers and tests expect. */
export class PreflightError extends Error {
	readonly kind: PreflightFailureKind;
	constructor(kind: PreflightFailureKind, message: string) {
		super(message);
		this.name = "PreflightError";
		this.kind = kind;
	}
}

// gondolin 0.14.0 ships krun runners for the two hosts that name one (package.json optionalDependencies), and boots a
// guest image of the host's own arch (dist/src/images.js), so the pi-env daemon copied in must match the host arch
// too. Linux arm64 has no runner: it boots through gondolin's qemu backend (sandbox/server-options.d.ts, `vmm`).
const SANDBOX_HOSTS: Record<string, SandboxHost> = {
	"darwin-arm64": {
		runnerPackage: "@earendil-works/gondolin-krun-runner-darwin-arm64",
		qemuBinary: "qemu-system-aarch64",
		guestDaemon: "pi-env-linux-arm64",
	},
	"linux-x64": {
		runnerPackage: "@earendil-works/gondolin-krun-runner-linux-x64",
		qemuBinary: "qemu-system-x86_64",
		guestDaemon: "pi-env-linux-x64",
	},
	"linux-arm64": {
		qemuBinary: "qemu-system-aarch64",
		guestDaemon: "pi-env-linux-arm64",
	},
};

/** The sandbox host entry for `platform`/`arch`, or undefined when the sandbox does not support it. */
export function sandboxHost(
	platform: string = process.platform,
	arch: string = process.arch,
): SandboxHost | undefined {
	return SANDBOX_HOSTS[`${platform}-${arch}`];
}

/** The `platform-arch` pairs the sandbox supports, for error messages. */
export const SANDBOX_HOST_NAMES = Object.keys(SANDBOX_HOSTS);

/**
 * The backend for `host`: `requested` (`PI_BOT_SANDBOX_VMM`) when set, else krun where a runner exists and qemu where
 * it does not or where `kvmUsable` (given on Linux, where krun needs KVM) says no. Throws on an unknown value, or on
 * krun for a host with no runner.
 */
export function chooseVmm(
	host: SandboxHost,
	requested: string | undefined,
	hostName = `${process.platform}/${process.arch}`,
	kvmUsable?: () => boolean,
): SandboxVmm {
	const want = requested?.trim().toLowerCase() || undefined;
	if (want !== undefined && want !== "krun" && want !== "qemu") {
		throw new PreflightError(
			"vmm",
			`pi-bot sandbox: PI_BOT_SANDBOX_VMM must be "krun" or "qemu", got ${JSON.stringify(want)}`,
		);
	}
	if (want === "krun" && !host.runnerPackage) {
		throw new PreflightError(
			"vmm",
			`pi-bot sandbox: gondolin ships no krun runner for ${hostName}; use PI_BOT_SANDBOX_VMM=qemu`,
		);
	}
	if (want !== undefined) return want;
	return host.runnerPackage && (kvmUsable?.() ?? true) ? "krun" : "qemu";
}

/** Whether `device` is read-write for this user, the KVM access the Linux krun runner needs. */
export function kvmUsable(device: string = KVM_DEVICE): boolean {
	try {
		accessSync(device, constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/** Shared opt-out hint appended to preflight error messages. */
export const OFF_HINT = "; set PI_BOT_SANDBOX=off to run the tools unsandboxed on the host";

// The packaged gondolin 0.14.0 Linux runner links against GLIBC_2.36 symbols; on Ubuntu 22.04 (glibc 2.35) it fails
// to load (Devin QA of PR #103, 2026-11-25).
const MIN_GLIBC: readonly [number, number] = [2, 36];

/** Device path required read-write by the Linux krun runner. */
export const KVM_DEVICE = "/dev/kvm";

// gondolin's qemu backend connects the guest network with `-netdev stream` over a unix socket, which QEMU supports
// from 7.2 (QEMU 7.2 release notes). Gondolin itself names no minimum.
const MIN_QEMU: readonly [number, number] = [7, 2];

// getReport() builds a full diagnostic report (~10 ms, synchronous) and createSandboxEnv runs per bot env, so read
// the glibc version once; it cannot change while the process runs.
let glibcVersionCache: { version: string | undefined } | undefined;

/** The host's runtime glibc version on Linux, or undefined without glibc (e.g. musl). */
export function linuxGlibcVersion(): string | undefined {
	if (!glibcVersionCache) {
		// @types/node types the report as a bare object; Node documents header.glibcVersionRuntime (absent without glibc).
		const report = process.report?.getReport() as
			| { header?: { glibcVersionRuntime?: string } }
			| undefined;
		glibcVersionCache = { version: report?.header?.glibcVersionRuntime };
	}
	return glibcVersionCache.version;
}

/**
 * Refuse a Linux host whose C library cannot load the packaged runner: glibc older than 2.36, or no glibc at all
 * (`undefined`, e.g. musl on Alpine).
 */
export function assertGlibcSupported(version: string | undefined): void {
	const match = /^(\d+)\.(\d+)(?:\.\d+)*$/.exec(version ?? "");
	const [minMajor, minMinor] = MIN_GLIBC;
	const major = Number(match?.[1]);
	const minor = Number(match?.[2]);
	const supported =
		match !== null && (major > minMajor || (major === minMajor && minor >= minMinor));
	if (!supported) {
		const shown = version?.trim();
		throw new PreflightError(
			"glibc",
			`pi-bot sandbox: the Linux krun runner needs glibc ${MIN_GLIBC.join(".")} or newer, this host has ` +
				`${shown ? `glibc ${shown}` : "no glibc"} — use e.g. Debian 12 or Ubuntu 24.04, or set PI_BOT_SANDBOX_VMM=qemu (needs QEMU 7.2 or newer)` +
				OFF_HINT,
		);
	}
}

/** The QEMU version in `qemu-system-* --version` output, or undefined when its first line has none. */
export function parseQemuVersion(output: string): [number, number] | undefined {
	const match = /QEMU emulator version (\d+)\.(\d+)/.exec(output);
	return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/** Refuse a QEMU older than 7.2, or output that is not a QEMU version, with a plain hint. */
export function assertQemuVersion(binary: string, output: string): void {
	const version = parseQemuVersion(output);
	const [minMajor, minMinor] = MIN_QEMU;
	const ok =
		version && (version[0] > minMajor || (version[0] === minMajor && version[1] >= minMinor));
	if (!ok) {
		throw new PreflightError(
			"qemu",
			`pi-bot sandbox: ${binary} must be QEMU ${MIN_QEMU.join(".")} or newer, this host has ` +
				`${version ? `QEMU ${version.join(".")}` : "no readable QEMU version"}` +
				OFF_HINT,
		);
	}
}

/** Fail up front when the QEMU binary is missing or too old, instead of deep in the first tool call. */
export function assertQemuUsable(binary: string): void {
	let output: string;
	try {
		output = execFileSync(binary, ["--version"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		throw new PreflightError(
			"qemu",
			`pi-bot sandbox: ${binary} is not installed or does not run — install QEMU ${MIN_QEMU.join(".")} or newer` +
				OFF_HINT,
		);
	}
	assertQemuVersion(binary, output);
}

/**
 * On Linux krun needs read-write access to KVM; without it the first tool call would fail deep in the runner, so say
 * it plainly up front.
 */
export function assertKvmUsable(device: string): void {
	try {
		accessSync(device, constants.R_OK | constants.W_OK);
	} catch {
		throw new PreflightError(
			"kvm",
			`pi-bot sandbox: ${device} is missing or not read-write for this user — enable KVM (nested virtualization ` +
				"on a cloud VM) and add the user to the kvm group, or set PI_BOT_SANDBOX_VMM=qemu to boot without KVM (slower)" +
				OFF_HINT,
		);
	}
}

/** Classifies `/etc/os-release` text into a Linux package-manager family for fix-command hints. */
export function parseLinuxFamily(osRelease: string): LinuxDistroFamily {
	const text = osRelease.toLowerCase();
	if (/\b(ubuntu|debian)\b/.test(text)) return "debian";
	if (/\b(fedora|rhel|centos|rocky|almalinux)\b/.test(text)) return "fedora";
	return "other";
}

/** Reads `/etc/os-release` on Linux to classify the distro family, or `"other"` when unavailable. */
export function detectLinuxFamily(): LinuxDistroFamily {
	try {
		return parseLinuxFamily(readFileSync("/etc/os-release", "utf8"));
	} catch {
		return "other";
	}
}

/** Collects the real host's lightweight environment facts without reading glibc or `/etc/os-release`. */
export function currentHostFacts(): HostFacts {
	return {
		platform: process.platform,
		arch: process.arch,
		sandboxEnv: process.env.PI_BOT_SANDBOX,
		vmmEnv: process.env.PI_BOT_SANDBOX_VMM,
	};
}

/**
 * Asserts that `facts` satisfy all host/VMM/runner/glibc/KVM/QEMU requirements in the exact server preflight order:
 * platform -> VMM (on Linux without PI_BOT_SANDBOX_VMM this probes KVM: none means qemu) -> krun runner (when
 * provided) -> Linux glibc -> Linux KVM (or QEMU for the qemu backend).
 */
export function assertHostSupported(facts: HostFacts = currentHostFacts()): {
	host: SandboxHost;
	vmm: SandboxVmm;
} {
	const host = sandboxHost(facts.platform, facts.arch);
	if (!host) {
		throw new PreflightError(
			"platform",
			`pi-bot sandbox: unsupported platform ${facts.platform}/${facts.arch} — the sandbox runs on ` +
				`${SANDBOX_HOST_NAMES.join(", ")} only` +
				OFF_HINT,
		);
	}
	const vmm = chooseVmm(
		host,
		facts.vmmEnv,
		`${facts.platform}/${facts.arch}`,
		facts.platform === "linux" ? () => probeKvm(facts) : undefined,
	);
	if (vmm === "krun") {
		facts.krunRunnerCheck?.();
		if (facts.platform === "linux") {
			const glibc = "glibcVersion" in facts ? facts.glibcVersion : linuxGlibcVersion();
			assertGlibcSupported(glibc);
			if (facts.kvmCheck) facts.kvmCheck();
			else assertKvmUsable(KVM_DEVICE);
		}
	} else if (facts.qemuCheck) {
		facts.qemuCheck(host.qemuBinary);
	} else {
		assertQemuUsable(host.qemuBinary);
	}
	return { host, vmm };
}

function probeKvm(facts: HostFacts): boolean {
	if (!facts.kvmCheck) return kvmUsable(KVM_DEVICE);
	try {
		facts.kvmCheck();
		return true;
	} catch (error) {
		if (error instanceof PreflightError) return false;
		throw error;
	}
}

function qemuInstallCommands(
	platform: string,
	qemuBinary: string,
	linuxFamily: LinuxDistroFamily | undefined,
): string {
	if (platform === "darwin") return "brew install qemu";
	const aptPkg = qemuBinary === "qemu-system-aarch64" ? "qemu-system-arm" : "qemu-system-x86";
	const dnfPkg = qemuBinary === "qemu-system-aarch64" ? "qemu-system-aarch64" : "qemu-system-x86";
	if (linuxFamily === "debian") {
		return `sudo apt-get update && sudo apt-get install -y ${aptPkg}`;
	}
	if (linuxFamily === "fedora") {
		return `sudo dnf install -y ${dnfPkg}`;
	}
	return (
		`Debian/Ubuntu: sudo apt-get update && sudo apt-get install -y ${aptPkg}\n` +
		`  Fedora/RHEL:   sudo dnf install -y ${dnfPkg}`
	);
}

function fixHintFor(
	kind: PreflightFailureKind,
	facts: HostFacts,
	host: SandboxHost | undefined,
): string {
	const hostName = `${facts.platform}/${facts.arch}`;
	const linuxFamily =
		facts.platform === "linux" ? (facts.linuxFamily ?? detectLinuxFamily()) : undefined;
	switch (kind) {
		case "platform":
			return (
				`Run on one of the supported hosts (${SANDBOX_HOST_NAMES.join(", ")}), ` +
				"or opt out of the VM sandbox:\n  PI_BOT_SANDBOX=off sh scripts/install.sh"
			);
		case "vmm":
			if (host && !host.runnerPackage) {
				return (
					`Use the QEMU backend on ${hostName}:\n` +
					"  PI_BOT_SANDBOX_VMM=qemu sh scripts/install.sh\n" +
					"(or unset PI_BOT_SANDBOX_VMM)"
				);
			}
			return `Set PI_BOT_SANDBOX_VMM to "krun" or "qemu", or unset it to use the default for ${hostName}.`;
		case "runner":
			return (
				"Reinstall dependencies with optional packages (do not pass --omit=optional):\n" +
				"  npm ci --ignore-scripts\n" +
				"Or use the QEMU backend:\n  PI_BOT_SANDBOX_VMM=qemu sh scripts/install.sh"
			);
		case "glibc": {
			const qemuCmd = qemuInstallCommands(
				facts.platform,
				host?.qemuBinary ?? "qemu-system-x86_64",
				linuxFamily,
			);
			return (
				"Upgrade to a Linux distribution with glibc >= 2.36 (for example Debian 12+ or Ubuntu 24.04+), " +
				`or install QEMU >= 7.2 and use the qemu backend:\n  ${qemuCmd}\n` +
				"  PI_BOT_SANDBOX_VMM=qemu sh scripts/install.sh"
			);
		}
		case "kvm": {
			const qemuCmd = qemuInstallCommands(
				facts.platform,
				host?.qemuBinary ?? "qemu-system-x86_64",
				linuxFamily,
			);
			return (
				"Enable KVM (or nested virtualization on a cloud VM) and grant your user read-write access to /dev/kvm:\n" +
				'  sudo usermod -aG kvm "$USER"\n' +
				"Then start a new login shell (or run: newgrp kvm) and re-run this script.\n" +
				`Or run without KVM using QEMU >= 7.2 (slower):\n  ${qemuCmd}\n` +
				"  PI_BOT_SANDBOX_VMM=qemu sh scripts/install.sh  (or unset PI_BOT_SANDBOX_VMM)"
			);
		}
		case "qemu": {
			const qemuCmd = qemuInstallCommands(
				facts.platform,
				host?.qemuBinary ?? "qemu-system-aarch64",
				linuxFamily,
			);
			const note =
				facts.platform === "linux"
					? "\n(Ubuntu 22.04 ships QEMU 6.2, which is too old; Ubuntu 24.04+ and Debian 12+ ship QEMU 7.2+.)"
					: "";
			const kvmNote =
				facts.platform === "linux" && host?.runnerPackage && !facts.vmmEnv?.trim()
					? "\nQEMU was picked because /dev/kvm is not read-write for this user. If this machine has KVM, the faster " +
						'backend works after:\n  sudo usermod -aG kvm "$USER"\nthen a new login shell.'
					: "";
			return `Install QEMU 7.2 or newer:\n  ${qemuCmd}${note}${kvmNote}`;
		}
	}
}

/**
 * Evaluates host preflight checks for `facts` (defaulting to the current machine) and returns a structured result
 * with plain-English remediation commands on failure.
 */
export function evaluatePreflight(facts: HostFacts = currentHostFacts()): PreflightResult {
	if (facts.sandboxEnv === "off") {
		return {
			ok: true,
			sandbox: "off",
			message:
				"Sandbox preflight skipped (PI_BOT_SANDBOX=off: tools will run unsandboxed on this host).",
		};
	}
	const host = sandboxHost(facts.platform, facts.arch);
	try {
		const { vmm } = assertHostSupported(facts);
		return {
			ok: true,
			sandbox: "on",
			vmm,
			platform: facts.platform,
			arch: facts.arch,
			message: `Preflight OK: ${facts.platform}/${facts.arch} (sandbox backend: ${vmm})`,
		};
	} catch (error) {
		if (error instanceof PreflightError) {
			return {
				ok: false,
				kind: error.kind,
				error: error.message,
				fix: fixHintFor(error.kind, facts, host),
			};
		}
		throw error;
	}
}
