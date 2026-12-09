// S1 shared library: gondolin 0.14.0 VM options for the krun backend, the pi-env daemon
// path, and the launcher command that pi-env's Connection spawns.
//
// Ground truth for the APIs used (0.14.0, not GitHub HEAD):
// - node_modules/@earendil-works/gondolin/dist/src/vm/types.d.ts       (VMOptions)
// - node_modules/@earendil-works/gondolin/dist/src/sandbox/server-options.d.ts (SandboxServerOptions: vmm, krunRunnerPath, rootDiskPath/Format)
// - node_modules/@earendil-works/gondolin/dist/src/vm/core.d.ts        (VM.create/start/exec/close/fs)
// - node_modules/@earendil-works/gondolin/dist/src/http/hooks.d.ts     (createHttpHooks)
// - node_modules/@earendil-works/gondolin/dist/src/vfs/node/index.d.ts (RealFSProvider)
// - node_modules/@earendil-works/pi-env/dist/connection.d.ts           (Connection: command + appended `serve --token <hex>`)
// - node_modules/@earendil-works/pi-env/dist/remote-env.d.ts           (RemoteExecutionEnv)
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export const SPIKE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const VM_CACHE_DIR = path.join(SPIKE_DIR, "vm-cache");

/** The pi-env daemon binary for the guest (Linux arm64, matches the krun guest arch). */
export function guestDaemonHostPath() {
	const pkg = path.resolve(path.dirname(require.resolve("@earendil-works/pi-env")), "..");
	return path.join(pkg, "bin", "pi-env-linux-arm64", "pi-env");
}

/** The krun runner installed next to gondolin (signed with com.apple.security.hypervisor). */
export function krunRunnerPath() {
	const pkg = path.dirname(
		require.resolve("@earendil-works/gondolin-krun-runner-darwin-arm64/package.json"),
	);
	return path.join(pkg, "bin", "gondolin-krun-runner");
}

/**
 * Fixed guest environment. Deliberately NOT derived from process.env: host variables
 * (secrets, PI_BOT_*) must never reach the guest (S1 point 3).
 */
export function guestEnv() {
	return {
		HOME: "/root",
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		LANG: "C.UTF-8",
	};
}

/**
 * VM options for one sandbox: krun backend (no QEMU on this machine), a writable raw
 * root disk copied from the base image (the default "cow" rootfs mode shells out to
 * qemu-img, which is not installed), and /workspace mounted from a host directory.
 */
export async function vmOptions({
	workspace,
	disk,
	allowHosts = [],
	memory = "1G",
	cpus = 2,
	label = "s1",
}) {
	mkdirSync(path.dirname(disk), { recursive: true, mode: 0o700 });
	if (!existsSync(disk)) copyFileSync((await (await import("@earendil-works/gondolin")).ensureGuestAssets()).rootfsPath, disk);

	// Host-side HTTP(S) policy: only allowlisted hosts get through. The request policy runs
	// before the host resolves any guest DNS name (no name leakage), as upstream p2 does.
	const { createHttpHooks, RealFSProvider } = await import("@earendil-works/gondolin");
	const { httpHooks, env } = createHttpHooks({
		allowedHosts: allowHosts,
		isRequestAllowed: (request) => {
			const hostname = new URL(request.url).hostname;
			return allowHosts.some((raw) => {
				const pattern = raw.trim().toLowerCase();
				if (pattern === "*") return true;
				const escaped = pattern
					.split("*")
					.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
					.join(".*");
				return pattern !== "" && new RegExp(`^${escaped}$`, "i").test(hostname);
			});
		},
	});

	return {
		httpHooks,
		env: { ...guestEnv(), ...env },
		vfs: { mounts: { "/workspace": new RealFSProvider(workspace) } },
		sandbox: {
			vmm: "krun",
			krunRunnerPath: krunRunnerPath(),
			rootDiskPath: disk,
			rootDiskFormat: "raw",
		},
		memory,
		cpus,
		sessionLabel: label,
	};
}

/**
 * The Connection command: spawns the launcher; pi-env appends `serve --token <hex>`,
 * which the launcher forwards verbatim to the guest daemon.
 */
export function launcherCommand({ workspace, disk, allowHosts = [], label = "s1" }) {
	return [
		process.execPath,
		path.join(SPIKE_DIR, "launcher.mjs"),
		"--workspace",
		workspace,
		"--disk",
		disk,
		"--allow-hosts",
		allowHosts.join(","),
		"--label",
		label,
	];
}
