// User-level background service definitions for Pot / pi-bot (M11): renders macOS LaunchAgent plist and Linux
// systemd --user unit files without sudo, storing logs at 0600 inside `<dataDir>/state/server.log`.
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

/** macOS LaunchAgent label for Pot. */
export const LAUNCHD_LABEL = "com.pot.pibot";
/** Linux systemd --user unit filename for Pot. */
export const SYSTEMD_UNIT = "pot.service";

/** Supported host platforms for user-level background services. */
export type ServicePlatform = "darwin" | "linux";

/** Parameters needed to render a user-level background service definition. */
export type ServiceSpec = {
	repoRoot: string;
	dataDir: string;
	nodePath: string;
	pathEnv: string;
	host?: string;
	port?: number;
	/** Optional non-secret environment variables (e.g. `PI_BOT_ALLOW_REMOTE`, `PI_BOT_PUBLIC_URL`) to persist in the 0644 unit. */
	extraEnv?: Record<string, string>;
};

/** Path where the user-level service definition lives for `platform` under `homeDir`. */
export function serviceFilePath(platform: ServicePlatform, homeDir: string): string {
	if (platform === "darwin") {
		return path.join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
	}
	return path.join(homeDir, ".config", "systemd", "user", SYSTEMD_UNIT);
}

/** Path of the 0600 server log file inside `dataDir/state/`. */
export function serviceLogPath(dataDir: string): string {
	return path.join(dataDir, "state", "server.log");
}

/** Render a macOS LaunchAgent XML plist for Pot with XML-escaped values. */
export function renderLaunchdPlist(spec: ServiceSpec): string {
	assertSafeSpec(spec);
	const serverScript = path.join(spec.repoRoot, "src", "server.ts");
	const logPath = serviceLogPath(spec.dataDir);
	const envEntries = buildEnvEntries(spec);
	const envXml = envEntries
		.map(([k, v]) => `\t\t<key>${escapeXml(k)}</key>\n\t\t<string>${escapeXml(v)}</string>`)
		.join("\n");
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${escapeXml(LAUNCHD_LABEL)}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		`\t\t<string>${escapeXml(spec.nodePath)}</string>`,
		`\t\t<string>${escapeXml(serverScript)}</string>`,
		"\t</array>",
		"\t<key>WorkingDirectory</key>",
		`\t<string>${escapeXml(spec.repoRoot)}</string>`,
		"\t<key>RunAtLoad</key>",
		"\t<true/>",
		"\t<key>KeepAlive</key>",
		"\t<dict>",
		"\t\t<key>SuccessfulExit</key>",
		"\t\t<false/>",
		"\t</dict>",
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		envXml,
		"\t</dict>",
		"\t<key>StandardOutPath</key>",
		`\t<string>${escapeXml(logPath)}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${escapeXml(logPath)}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

/** Render a Linux `systemd --user` unit file for Pot with safely quoted values. */
export function renderSystemdUnit(spec: ServiceSpec): string {
	assertSafeSpec(spec);
	const serverScript = path.join(spec.repoRoot, "src", "server.ts");
	const logPath = serviceLogPath(spec.dataDir);
	const envLines = buildEnvEntries(spec).map(
		([k, v]) => `Environment=${quoteSystemd(`${k}=${v}`)}`,
	);
	return [
		"[Unit]",
		"Description=Pot (pi-bot) local web server",
		"After=network-online.target",
		"",
		"[Service]",
		"Type=simple",
		`WorkingDirectory=${escapeSystemdPercent(spec.repoRoot)}`,
		`ExecStart=${quoteSystemd(spec.nodePath)} ${quoteSystemd(serverScript)}`,
		"Restart=on-failure",
		"RestartSec=5",
		...envLines,
		`StandardOutput=${escapeSystemdPercent(`append:${logPath}`)}`,
		`StandardError=${escapeSystemdPercent(`append:${logPath}`)}`,
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n");
}

/** Write (or preview when `dryRun` is true) the user-level service file and 0600 log file. */
export function installServiceFiles(options: {
	platform: ServicePlatform;
	homeDir: string;
	spec: ServiceSpec;
	dryRun?: boolean;
}): { filePath: string; content: string; logPath: string } {
	const filePath = serviceFilePath(options.platform, options.homeDir);
	const logPath = serviceLogPath(options.spec.dataDir);
	const content =
		options.platform === "darwin"
			? renderLaunchdPlist(options.spec)
			: renderSystemdUnit(options.spec);
	if (!options.dryRun) {
		const stateDir = path.dirname(logPath);
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		chmodSync(stateDir, 0o700);
		const fd = openSync(logPath, "a", 0o600);
		closeSync(fd);
		chmodSync(logPath, 0o600);
		mkdirSync(path.dirname(filePath), { recursive: true });
		writeFileSync(filePath, content, { mode: 0o644 });
	}
	return { filePath, content, logPath };
}

/** Remove the installed user-level service file if present. */
export function removeServiceFile(
	platform: ServicePlatform,
	homeDir: string,
): { filePath: string; removed: boolean } {
	const filePath = serviceFilePath(platform, homeDir);
	if (!existsSync(filePath)) return { filePath, removed: false };
	unlinkSync(filePath);
	return { filePath, removed: true };
}

const BASE_ENV_KEYS = new Set(["PATH", "PI_BOT_DATA", "PI_BOT_HOST", "PI_BOT_PORT"]);

function assertNoControl(value: string, label: string): void {
	if (/[\r\n\0]/.test(value)) {
		throw new Error(`Invalid control character in service ${label}`);
	}
}

function assertSafeSpec(spec: ServiceSpec): void {
	assertNoControl(spec.repoRoot, "repoRoot");
	assertNoControl(spec.dataDir, "dataDir");
	assertNoControl(spec.nodePath, "nodePath");
	assertNoControl(spec.pathEnv, "pathEnv");
	if (spec.host !== undefined) assertNoControl(spec.host, "host");
	if (spec.extraEnv) {
		for (const [k, v] of Object.entries(spec.extraEnv)) {
			assertNoControl(k, "extraEnv key");
			assertNoControl(v, `extraEnv.${k}`);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
				throw new Error(`Invalid environment variable name: ${k}`);
			}
		}
	}
}

function buildEnvEntries(spec: ServiceSpec): [string, string][] {
	const entries: [string, string][] = [
		["PATH", spec.pathEnv],
		["PI_BOT_DATA", spec.dataDir],
	];
	if (spec.host !== undefined) entries.push(["PI_BOT_HOST", spec.host]);
	if (spec.port !== undefined) entries.push(["PI_BOT_PORT", String(spec.port)]);
	if (spec.extraEnv) {
		for (const key of Object.keys(spec.extraEnv).sort()) {
			if (BASE_ENV_KEYS.has(key)) continue;
			const value = spec.extraEnv[key];
			if (value !== undefined && value !== "") entries.push([key, value]);
		}
	}
	return entries;
}

function escapeXml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function escapeSystemdPercent(value: string): string {
	return value.replaceAll("%", "%%");
}

function quoteSystemd(value: string): string {
	const escaped = escapeSystemdPercent(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
	return `"${escaped}"`;
}
