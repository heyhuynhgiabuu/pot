// CLI entry for `pot service start|stop|restart|status|logs|install|uninstall` (M11): manages user-level macOS LaunchAgent / Linux systemd --user.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseApprovalNotifyDelayMs, parseNotifyDelayMs } from "../src/core/notify-policy.ts";
import { parsePushHosts, parsePushSubject } from "../src/core/push.ts";
import {
	installServiceFiles,
	LAUNCHD_LABEL,
	parseServiceLogsArgs,
	readLastLogLines,
	removeServiceFile,
	type ServicePlatform,
	SYSTEMD_UNIT,
	serviceFilePath,
	serviceLogPath,
	serviceMatchesRepo,
} from "../src/core/service-files.ts";
import { externalBaseUrl, publicBaseUrl } from "../src/web/config.ts";

const FORWARDED_NON_SECRET_ENV = [
	"PI_BOT_ALLOW_REMOTE",
	"PI_BOT_ALLOWED_HOSTS",
	"PI_BOT_PUBLIC_HOST",
	"PI_BOT_PUBLIC_PORT",
	"PI_BOT_PUBLIC_TRUST_PROXY",
	"PI_BOT_TRUST_PROXY",
	"PI_BOT_TRUST_CF_CONNECTING_IP",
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
	console.log(
		"Usage: pot service <start | stop | restart | status | logs [-f] [-n <lines>] | install [--dry-run] | uninstall>",
	);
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

function installAndStartService(isDryRun: boolean): never {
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
	if (process.env.PI_BOT_EXTERNAL_URL?.trim()) {
		try {
			const cleanExternal = externalBaseUrl(process.env);
			if (cleanExternal) extraEnv.PI_BOT_EXTERNAL_URL = cleanExternal;
		} catch (error) {
			console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		}
	}
	const validatedEnv: readonly [string, (raw: string) => string | undefined][] = [
		["PI_BOT_PUSH_SUBJECT", (raw) => parsePushSubject(raw)],
		[
			"PI_BOT_PUSH_HOSTS",
			(raw) => {
				const parsed = parsePushHosts(raw);
				return parsed.length > 0 ? parsed.join(",") : undefined;
			},
		],
		["PI_BOT_NOTIFY_DELAY_MS", (raw) => String(parseNotifyDelayMs(raw))],
		["PI_BOT_APPROVAL_NOTIFY_DELAY_MS", (raw) => String(parseApprovalNotifyDelayMs(raw))],
	];
	for (const [key, parse] of validatedEnv) {
		const raw = process.env[key]?.trim();
		if (!raw) continue;
		try {
			const value = parse(raw);
			if (value !== undefined) extraEnv[key] = value;
		} catch (error) {
			console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
			process.exit(1);
		}
	}
	const result = installServiceFiles({
		platform: activePlatform,
		homeDir,
		dryRun: isDryRun,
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
	if (isDryRun) {
		console.log(`# Service file: ${result.filePath}`);
		console.log(`# Log file (0600): ${result.logPath}`);
		console.log(result.content);
		process.exit(0);
	}
	console.log(`Wrote service file: ${result.filePath}`);
	console.log(`Server log (0600): ${result.logPath}`);
	if (activePlatform === "darwin") {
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

const activePlatform: ServicePlatform = platform;

if (sub === "install") {
	installAndStartService(dryRun);
}

if (sub === "start") {
	for (const arg of args.slice(1)) {
		if (arg === "--help" || arg === "-h") {
			console.log("Usage: pot service start");
			process.exit(0);
		}
		console.error(`Unknown option for 'pot service start': ${arg}`);
		console.error("Usage: pot service start");
		process.exit(1);
	}
	const filePath = serviceFilePath(activePlatform, homeDir);
	if (!existsSync(filePath)) {
		installAndStartService(false);
	}
	if (activePlatform === "darwin") {
		const uid = process.getuid?.();
		let lastErr = "";
		if (uid !== undefined) {
			if (runCommand("launchctl", ["list", LAUNCHD_LABEL]).ok) {
				const kicked = runCommand("launchctl", ["kickstart", `gui/${uid}/${LAUNCHD_LABEL}`]);
				if (kicked.ok) {
					console.log("Pot background service is running (launchd).");
					process.exit(0);
				}
				lastErr = kicked.stderr;
			} else {
				const boot = runCommand("launchctl", ["bootstrap", `gui/${uid}`, filePath]);
				if (boot.ok) {
					console.log("Started Pot background service (launchd).");
					process.exit(0);
				}
				lastErr = boot.stderr;
			}
		}
		const loaded = runCommand("launchctl", ["load", "-w", filePath]);
		if (loaded.ok) {
			console.log("Started Pot background service (launchd).");
			process.exit(0);
		}
		if (loaded.stderr) lastErr = loaded.stderr;
		if (lastErr) console.error(lastErr);
		console.error("Could not start LaunchAgent automatically. Run manually:");
		console.error(`  launchctl bootstrap gui/$(id -u) ${JSON.stringify(filePath)}`);
		process.exit(1);
	}
	const reloaded = runCommand("systemctl", ["--user", "daemon-reload"]);
	const started = reloaded.ok
		? runCommand("systemctl", ["--user", "start", SYSTEMD_UNIT])
		: reloaded;
	if (started.ok) {
		console.log("Started Pot background service (systemd --user).");
		process.exit(0);
	}
	if (started.stderr) console.error(started.stderr);
	console.error("Could not start systemd --user service automatically. Run manually:");
	console.error(`  systemctl --user daemon-reload && systemctl --user start ${SYSTEMD_UNIT}`);
	process.exit(1);
}

if (sub === "stop") {
	for (const arg of args.slice(1)) {
		if (arg === "--help" || arg === "-h") {
			console.log("Usage: pot service stop");
			process.exit(0);
		}
		console.error(`Unknown option for 'pot service stop': ${arg}`);
		console.error("Usage: pot service stop");
		process.exit(1);
	}
	const filePath = serviceFilePath(activePlatform, homeDir);
	if (!existsSync(filePath)) {
		console.log(`Pot background service is not installed (${filePath}).`);
		process.exit(0);
	}
	if (activePlatform === "darwin") {
		if (!runCommand("launchctl", ["list", LAUNCHD_LABEL]).ok) {
			console.log("Pot background service is already stopped.");
			process.exit(0);
		}
		const uid = process.getuid?.();
		let lastErr = "";
		if (uid !== undefined) {
			const out = runCommand("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
			if (out.ok) {
				console.log(`Stopped Pot background service (launchd). Service file kept at ${filePath}.`);
				process.exit(0);
			}
			lastErr = out.stderr;
		}
		// Unload without `-w` so the user can start it again later without re-enabling.
		const unloaded = runCommand("launchctl", ["unload", filePath]);
		if (unloaded.ok) {
			console.log(`Stopped Pot background service (launchd). Service file kept at ${filePath}.`);
			process.exit(0);
		}
		if (unloaded.stderr) lastErr = unloaded.stderr;
		if (lastErr) console.error(lastErr);
		console.error("Could not stop LaunchAgent automatically. Run manually:");
		console.error(`  launchctl bootout gui/$(id -u)/${LAUNCHD_LABEL}`);
		process.exit(1);
	}
	const stopped = runCommand("systemctl", ["--user", "stop", SYSTEMD_UNIT]);
	if (stopped.ok) {
		console.log(
			`Stopped Pot background service (systemd --user). Service file kept at ${filePath}.`,
		);
		process.exit(0);
	}
	if (stopped.stderr) console.error(stopped.stderr);
	console.error("Could not stop systemd --user service automatically. Run manually:");
	console.error(`  systemctl --user stop ${SYSTEMD_UNIT}`);
	process.exit(1);
}

if (sub === "restart") {
	let ifRunning = false;
	for (const arg of args.slice(1)) {
		if (arg === "--help" || arg === "-h") {
			console.log("Usage: pot service restart");
			process.exit(0);
		}
		if (arg === "--if-running") {
			ifRunning = true;
			continue;
		}
		console.error(`Unknown option for 'pot service restart': ${arg}`);
		console.error("Usage: pot service restart");
		process.exit(1);
	}
	const filePath = serviceFilePath(platform, homeDir);
	if (!existsSync(filePath)) {
		if (ifRunning) process.exit(2);
		console.error(
			`Pot background service is not installed (${filePath}). Run 'pot service install' first.`,
		);
		process.exit(1);
	}
	if (ifRunning) {
		const content = readFileSync(filePath, "utf8");
		if (!serviceMatchesRepo(platform, content, REPO_ROOT)) {
			process.exit(2);
		}
		const running =
			platform === "darwin"
				? runCommand("launchctl", ["list", LAUNCHD_LABEL]).ok
				: runCommand("systemctl", ["--user", "is-active", SYSTEMD_UNIT]).ok;
		if (!running) process.exit(2);
	}
	if (platform === "darwin") {
		const uid = process.getuid?.();
		let lastErr = "";
		if (uid !== undefined) {
			const kicked = runCommand("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
			if (kicked.ok) {
				console.log("Restarted Pot background service (launchd).");
				process.exit(0);
			}
			lastErr = kicked.stderr;
			if (!ifRunning) {
				const boot = runCommand("launchctl", ["bootstrap", `gui/${uid}`, filePath]);
				if (boot.ok) {
					console.log("Started Pot background service (launchd).");
					process.exit(0);
				}
				if (boot.stderr) lastErr = boot.stderr;
			}
		}
		if (!ifRunning) {
			const loaded = runCommand("launchctl", ["load", "-w", filePath]);
			if (loaded.ok) {
				console.log("Started Pot background service (launchd).");
				process.exit(0);
			}
			if (loaded.stderr) lastErr = loaded.stderr;
		}
		if (lastErr) console.error(lastErr);
		console.error("Could not restart LaunchAgent automatically. Run manually:");
		console.error(`  launchctl kickstart -k gui/$(id -u)/${LAUNCHD_LABEL}`);
		process.exit(1);
	}
	const reloaded = runCommand("systemctl", ["--user", "daemon-reload"]);
	const restarted = reloaded.ok
		? runCommand("systemctl", ["--user", "restart", SYSTEMD_UNIT])
		: reloaded;
	if (restarted.ok) {
		console.log("Restarted Pot background service (systemd --user).");
		process.exit(0);
	}
	if (restarted.stderr) console.error(restarted.stderr);
	console.error("Could not restart systemd --user service automatically. Run manually:");
	console.error(`  systemctl --user daemon-reload && systemctl --user restart ${SYSTEMD_UNIT}`);
	process.exit(1);
}

if (sub === "logs") {
	if (args.includes("--help") || args.includes("-h")) {
		console.log("Usage: pot service logs [-f] [-n <lines>]");
		process.exit(0);
	}
	const parsed = parseServiceLogsArgs(args.slice(1));
	if (!parsed.ok) {
		console.error(parsed.error);
		console.error("Usage: pot service logs [-f] [-n <lines>]");
		process.exit(1);
	}
	const logPath = serviceLogPath(dataDir);
	if (!existsSync(logPath)) {
		console.error(
			`No server log found at ${logPath}. Start the background service with 'pot service install'.`,
		);
		process.exit(1);
	}
	if (parsed.follow) {
		const res = spawnSync("tail", ["-n", String(parsed.lines), "-f", "--", logPath], {
			stdio: "inherit",
		});
		if (res.signal === "SIGINT" || res.signal === "SIGTERM") process.exit(0);
		process.exit(res.status ?? 1);
	}
	process.stdout.write(readLastLogLines(logPath, parsed.lines));
	process.exit(0);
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
