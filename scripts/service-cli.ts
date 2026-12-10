// CLI entry for `pot service install|uninstall|status` (M11): manages user-level macOS LaunchAgent / Linux systemd --user.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	installServiceFiles,
	LAUNCHD_LABEL,
	removeServiceFile,
	type ServicePlatform,
	SYSTEMD_UNIT,
	serviceFilePath,
	serviceLogPath,
} from "../src/core/service-files.ts";
import { publicBaseUrl } from "../src/web/config.ts";

const FORWARDED_NON_SECRET_ENV = [
	"PI_BOT_ALLOW_REMOTE",
	"PI_BOT_ALLOWED_HOSTS",
	"PI_BOT_PUBLIC_HOST",
	"PI_BOT_PUBLIC_PORT",
	"PI_BOT_PUBLIC_TRUST_PROXY",
	"PI_BOT_TAILSCALE_PATH",
	"PI_BOT_SANDBOX",
	"PI_BOT_SANDBOX_VMM",
	"PI_BOT_ALLOW_HOSTS",
] as const;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function detectPlatform(): ServicePlatform | undefined {
	if (process.platform === "darwin" || process.platform === "linux") return process.platform;
	return undefined;
}

function runCommand(cmd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync(cmd, args, { encoding: "utf8" });
	return {
		ok: !res.error && res.status === 0,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
	};
}

function usage(): void {
	console.log("Usage: pot service <install [--dry-run] | uninstall | status>");
}

const args = process.argv.slice(2);
const sub = args[0];
const dryRun = args.includes("--dry-run");
const platform = detectPlatform();
if (!platform) {
	console.error(
		`Background service management is supported on macOS and Linux (not ${process.platform}).`,
	);
	process.exit(1);
}

const homeDir = os.homedir();
const dataDir = path.resolve(process.env.PI_BOT_DATA || path.join(REPO_ROOT, "data"));

if (sub === "install") {
	const portRaw = process.env.PI_BOT_PORT;
	const parsedPort = portRaw !== undefined && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined;
	const extraEnv: Record<string, string> = {};
	for (const key of FORWARDED_NON_SECRET_ENV) {
		const raw = process.env[key]?.trim();
		if (raw) extraEnv[key] = raw;
	}
	if (process.env.PI_BOT_PUBLIC_URL?.trim()) {
		const cleanPublic = publicBaseUrl(process.env);
		if (!cleanPublic) {
			console.error(
				"Error: PI_BOT_PUBLIC_URL must be an absolute http(s) URL without query or fragment.",
			);
			process.exit(1);
		}
		extraEnv.PI_BOT_PUBLIC_URL = cleanPublic;
	}
	const result = installServiceFiles({
		platform,
		homeDir,
		dryRun,
		spec: {
			repoRoot: REPO_ROOT,
			dataDir,
			nodePath: process.execPath,
			pathEnv: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			...(process.env.PI_BOT_HOST ? { host: process.env.PI_BOT_HOST } : {}),
			...(parsedPort !== undefined ? { port: parsedPort } : {}),
			...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
		},
	});
	if (dryRun) {
		console.log(`# Service file: ${result.filePath}`);
		console.log(`# Log file (0600): ${result.logPath}`);
		console.log(result.content);
		process.exit(0);
	}
	console.log(`Wrote service file: ${result.filePath}`);
	console.log(`Server log (0600): ${result.logPath}`);
	if (platform === "darwin") {
		const uid = process.getuid?.();
		const target = uid !== undefined ? `gui/${uid}` : undefined;
		if (target) {
			runCommand("launchctl", ["bootout", `${target}/${LAUNCHD_LABEL}`]);
			const boot = runCommand("launchctl", ["bootstrap", target, result.filePath]);
			if (boot.ok) {
				console.log("Started Pot background service (launchd).");
				process.exit(0);
			}
		}
		const loaded = runCommand("launchctl", ["load", "-w", result.filePath]);
		if (loaded.ok) {
			console.log("Started Pot background service (launchd).");
			process.exit(0);
		}
		if (loaded.stderr) console.error(loaded.stderr);
		console.error("Could not load LaunchAgent automatically. Load it manually with:");
		console.error(`  launchctl load -w ${JSON.stringify(result.filePath)}`);
		process.exit(1);
	}
	const reloaded = runCommand("systemctl", ["--user", "daemon-reload"]);
	const enabled = reloaded.ok
		? runCommand("systemctl", ["--user", "enable", SYSTEMD_UNIT])
		: reloaded;
	const restarted = enabled.ok
		? runCommand("systemctl", ["--user", "restart", SYSTEMD_UNIT])
		: enabled;
	if (restarted.ok) {
		console.log("Started Pot background service (systemd --user).");
		process.exit(0);
	}
	if (restarted.stderr) console.error(restarted.stderr);
	console.error("Could not enable/restart systemd --user service automatically. Run manually:");
	console.error(
		`  systemctl --user daemon-reload && systemctl --user enable ${SYSTEMD_UNIT} && systemctl --user restart ${SYSTEMD_UNIT}`,
	);
	process.exit(1);
}

if (sub === "uninstall") {
	const filePath = serviceFilePath(platform, homeDir);
	if (platform === "darwin") {
		const uid = process.getuid?.();
		if (uid !== undefined) {
			runCommand("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
		}
		runCommand("launchctl", ["unload", "-w", filePath]);
	} else {
		runCommand("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
	}
	const { removed } = removeServiceFile(platform, homeDir);
	if (platform === "linux") runCommand("systemctl", ["--user", "daemon-reload"]);
	console.log(
		removed ? `Removed service file: ${filePath}` : `No service file found at ${filePath}`,
	);
	process.exit(0);
}

if (sub === "status") {
	const filePath = serviceFilePath(platform, homeDir);
	const logPath = serviceLogPath(dataDir);
	const installed = existsSync(filePath);
	console.log(`Service file: ${installed ? filePath : `not installed (${filePath})`}`);
	console.log(`Server log:   ${logPath}`);
	if (!installed) process.exit(0);
	if (platform === "darwin") {
		const check = runCommand("launchctl", ["list", LAUNCHD_LABEL]);
		console.log(`Status:       ${check.ok ? "loaded (launchd)" : "not loaded"}`);
	} else {
		const check = runCommand("systemctl", ["--user", "is-active", SYSTEMD_UNIT]);
		console.log(`Status:       ${check.stdout || (check.ok ? "active" : "inactive")}`);
	}
	process.exit(0);
}

usage();
process.exit(sub === undefined || sub === "help" || sub === "--help" || sub === "-h" ? 0 : 1);
