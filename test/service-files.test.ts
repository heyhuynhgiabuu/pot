// Unit tests for user-level background service definitions (M11, src/core/service-files.ts):
// macOS LaunchAgent plist XML escaping, Linux systemd --user quoting, 0600 log / 0700 state permissions, and removal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	installServiceFiles,
	LAUNCHD_LABEL,
	parseServiceLogsArgs,
	parseServiceWorkingDir,
	readLastLogLines,
	removeServiceFile,
	renderLaunchdPlist,
	renderSystemdUnit,
	SYSTEMD_UNIT,
	serviceFilePath,
	serviceLogPath,
	serviceMatchesRepo,
} from "../src/core/service-files.ts";

test("serviceFilePath returns user-level LaunchAgents plist on macOS and systemd user unit on Linux", () => {
	assert.equal(
		serviceFilePath("darwin", "/Users/alice"),
		`/Users/alice/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`,
	);
	assert.equal(
		serviceFilePath("linux", "/home/alice"),
		`/home/alice/.config/systemd/user/${SYSTEMD_UNIT}`,
	);
});

test("renderLaunchdPlist escapes XML special characters and sets RunAtLoad, KeepAlive, and state/server.log", () => {
	const plist = renderLaunchdPlist({
		repoRoot: `/Users/a&b/pot <"test">'s`,
		dataDir: "/Users/a&b/data",
		nodePath: "/opt/homebrew/bin/node",
		pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
		host: "127.0.0.1",
		port: 8787,
	});
	assert.match(plist, /<string>com\.pot\.pibot<\/string>/);
	assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
	assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
	assert.ok(plist.includes("/Users/a&amp;b/pot &lt;&quot;test&quot;&gt;&apos;s"));
	assert.ok(plist.includes("/Users/a&amp;b/data/state/server.log"));
	assert.match(plist, /<key>PI_BOT_HOST<\/key>\s*<string>127\.0\.0\.1<\/string>/);
	assert.match(plist, /<key>PI_BOT_PORT<\/key>\s*<string>8787<\/string>/);
});

test("renderSystemdUnit keeps WorkingDirectory unquoted (% escaped), quotes ExecStart/Environment, supports extraEnv, and rejects newlines", () => {
	const unit = renderSystemdUnit({
		repoRoot: `/home/alice/my "pot" 100%`,
		dataDir: "/home/alice/pot data%1",
		nodePath: "/usr/local/bin/node",
		pathEnv: "/usr/local/bin:/usr/bin:/bin",
		extraEnv: {
			PI_BOT_ALLOW_REMOTE: "1",
			PI_BOT_PUBLIC_URL: "https://pot.example.com",
		},
	});
	assert.match(unit, /^\[Unit\]/m);
	assert.match(unit, /^\[Service\]/m);
	assert.match(unit, /^\[Install\]\nWantedBy=default\.target/m);
	assert.ok(unit.includes('WorkingDirectory=/home/alice/my "pot" 100%%'));
	assert.ok(!unit.includes('WorkingDirectory="'), "WorkingDirectory must not have outer quotes");
	assert.ok(
		unit.includes('ExecStart="/usr/local/bin/node" "/home/alice/my \\"pot\\" 100%%/src/server.ts"'),
	);
	assert.ok(unit.includes('Environment="PI_BOT_DATA=/home/alice/pot data%%1"'));
	assert.ok(unit.includes('Environment="PI_BOT_ALLOW_REMOTE=1"'));
	assert.ok(unit.includes('Environment="PI_BOT_PUBLIC_URL=https://pot.example.com"'));
	assert.ok(unit.includes("StandardOutput=append:/home/alice/pot data%%1/state/server.log"));
	assert.ok(unit.includes("Restart=on-failure"));

	// Launchd plist also renders extraEnv
	const plist = renderLaunchdPlist({
		repoRoot: "/Users/alice/pot",
		dataDir: "/Users/alice/data",
		nodePath: "/opt/homebrew/bin/node",
		pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
		extraEnv: { PI_BOT_ALLOW_REMOTE: "1" },
	});
	assert.match(plist, /<key>PI_BOT_ALLOW_REMOTE<\/key>\s*<string>1<\/string>/);

	// Control characters / newlines are rejected so unit directives cannot be split
	assert.throws(
		() =>
			renderSystemdUnit({
				repoRoot: "/home/alice/pot\nExecStartPre=/bin/evil",
				dataDir: "/home/alice/data",
				nodePath: "/usr/bin/node",
				pathEnv: "/usr/bin:/bin",
			}),
		/Invalid control character/,
	);
});

test("installServiceFiles respects dryRun, writes 0700 state dir + 0600 server.log + 0644 unit file, and removeServiceFile cleans up", () => {
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-service-"));
	try {
		const homeDir = path.join(temp, "home");
		const dataDir = path.join(temp, "data");
		const spec = {
			repoRoot: path.join(temp, "repo"),
			dataDir,
			nodePath: "/usr/bin/node",
			pathEnv: "/usr/bin:/bin",
		};
		const dry = installServiceFiles({ platform: "darwin", homeDir, spec, dryRun: true });
		assert.equal(existsSync(dry.filePath), false, "dryRun writes no unit file");
		assert.equal(existsSync(dry.logPath), false, "dryRun writes no log file");

		const installed = installServiceFiles({ platform: "darwin", homeDir, spec });
		assert.equal(existsSync(installed.filePath), true);
		assert.equal(existsSync(installed.logPath), true);
		assert.equal(installed.logPath, serviceLogPath(dataDir));
		assert.equal(readFileSync(installed.filePath, "utf8"), installed.content);
		assert.equal(statSync(path.dirname(installed.logPath)).mode & 0o777, 0o700);
		assert.equal(statSync(installed.logPath).mode & 0o777, 0o600);
		assert.equal(statSync(installed.filePath).mode & 0o777, 0o644);

		const removed = removeServiceFile("darwin", homeDir);
		assert.equal(removed.removed, true);
		assert.equal(existsSync(installed.filePath), false);
		assert.equal(
			removeServiceFile("darwin", homeDir).removed,
			false,
			"second removal is idempotent",
		);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("parseServiceWorkingDir and serviceMatchesRepo round-trip XML and systemd % escaping", () => {
	const macRepo = `/Users/a&b/pot <"test">'s`;
	const plist = renderLaunchdPlist({
		repoRoot: macRepo,
		dataDir: "/Users/a&b/data",
		nodePath: "/usr/bin/node",
		pathEnv: "/usr/bin:/bin",
	});
	assert.equal(parseServiceWorkingDir("darwin", plist), macRepo);
	assert.equal(serviceMatchesRepo("darwin", plist, macRepo), true);
	assert.equal(serviceMatchesRepo("darwin", plist, "/Users/a&b/other"), false);

	const linuxRepo = `/home/alice/my "pot" 100%`;
	const unit = renderSystemdUnit({
		repoRoot: linuxRepo,
		dataDir: "/home/alice/data",
		nodePath: "/usr/bin/node",
		pathEnv: "/usr/bin:/bin",
	});
	assert.equal(parseServiceWorkingDir("linux", unit), linuxRepo);
	assert.equal(serviceMatchesRepo("linux", unit, linuxRepo), true);
	assert.equal(serviceMatchesRepo("linux", unit, "/home/alice/other"), false);
});

test("parseServiceLogsArgs and readLastLogLines handle flags, invalid input, and byte-capped tailing", () => {
	assert.deepEqual(parseServiceLogsArgs([]), { ok: true, follow: false, lines: 100 });
	assert.deepEqual(parseServiceLogsArgs(["-f", "-n", "25"]), {
		ok: true,
		follow: true,
		lines: 25,
	});
	assert.deepEqual(parseServiceLogsArgs(["--follow", "--lines=500"]), {
		ok: true,
		follow: true,
		lines: 500,
	});
	assert.equal(parseServiceLogsArgs(["-n"]).ok, false);
	assert.equal(parseServiceLogsArgs(["-n", "0"]).ok, false);
	assert.equal(parseServiceLogsArgs(["-n", "abc"]).ok, false);
	assert.equal(parseServiceLogsArgs(["--lines=99999"]).ok, false);
	assert.equal(parseServiceLogsArgs(["--bogus"]).ok, false);

	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-service-logs-"));
	try {
		const empty = path.join(temp, "empty.log");
		writeFileSync(empty, "");
		assert.equal(readLastLogLines(empty, 10), "");

		const logFile = path.join(temp, "server.log");
		writeFileSync(logFile, "line1\nline2\nline3\nline4\n");
		assert.equal(readLastLogLines(logFile, 2), "line3\nline4\n");
		assert.equal(readLastLogLines(logFile, 10), "line1\nline2\nline3\nline4\n");
		// When capped to fewer bytes than total size, the partial first line is dropped cleanly.
		assert.equal(readLastLogLines(logFile, 10, 14), "line3\nline4\n");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("service-cli.ts restart, restart --if-running, and logs work end-to-end with stubbed service manager", () => {
	if (process.platform !== "darwin" && process.platform !== "linux") return;
	const platform = process.platform;
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-service-cli-"));
	try {
		const homeDir = path.join(temp, "home");
		const dataDir = path.join(temp, "data");
		const binDir = path.join(temp, "bin");
		const callLog = path.join(temp, "calls.log");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(binDir, { recursive: true });

		// Create a fake launchctl (macOS) or systemctl (Linux) that logs calls and honors FAKE_ACTIVE=1.
		const toolName = platform === "darwin" ? "launchctl" : "systemctl";
		const stubPath = path.join(binDir, toolName);
		writeFileSync(
			stubPath,
			`#!/bin/sh
echo "$0 $*" >> ${JSON.stringify(callLog)}
if [ "$1" = "list" ] || [ "$2" = "is-active" ]; then
	if [ "\${FAKE_ACTIVE:-0}" = "1" ]; then
		echo "active"
		exit 0
	fi
	exit 3
fi
exit 0
`,
		);
		chmodSync(stubPath, 0o755);

		const repoRoot = path.resolve(".");
		const runCli = (cliArgs: string[], extraEnv: Record<string, string> = {}) =>
			spawnSync(process.execPath, [path.join(repoRoot, "scripts", "service-cli.ts"), ...cliArgs], {
				encoding: "utf8",
				env: {
					...process.env,
					HOME: homeDir,
					PI_BOT_DATA: dataDir,
					PATH: `${binDir}:${process.env.PATH ?? ""}`,
					...extraEnv,
				},
			});

		// 1. Not installed: restart fails (1), restart --if-running skips (2), logs fails (1).
		const notInstalledRestart = runCli(["restart"]);
		assert.equal(notInstalledRestart.status, 1);
		assert.match(notInstalledRestart.stderr, /not installed/i);
		assert.equal(runCli(["restart", "--if-running"]).status, 2);
		assert.equal(runCli(["logs"]).status, 1);
		assert.equal(runCli(["logs", "-n", "nope"]).status, 1);

		// 2. Installed for a DIFFERENT repo: restart --if-running skips (2) even when active.
		installServiceFiles({
			platform,
			homeDir,
			spec: {
				repoRoot: path.join(temp, "other-checkout"),
				dataDir,
				nodePath: process.execPath,
				pathEnv: process.env.PATH ?? "/usr/bin:/bin",
			},
		});
		assert.equal(runCli(["restart", "--if-running"], { FAKE_ACTIVE: "1" }).status, 2);

		// 3. Installed for THIS repo: logs -n 2 returns last 2 lines; --if-running skips when inactive, restarts when active.
		const installed = installServiceFiles({
			platform,
			homeDir,
			spec: {
				repoRoot,
				dataDir,
				nodePath: process.execPath,
				pathEnv: process.env.PATH ?? "/usr/bin:/bin",
			},
		});
		writeFileSync(installed.logPath, "alpha\nbeta\ngamma\n");
		const logsRes = runCli(["logs", "-n", "2"]);
		assert.equal(logsRes.status, 0, logsRes.stderr);
		assert.equal(logsRes.stdout, "beta\ngamma\n");

		assert.equal(runCli(["restart", "--if-running"], { FAKE_ACTIVE: "0" }).status, 2);

		const autoRestart = runCli(["restart", "--if-running"], { FAKE_ACTIVE: "1" });
		assert.equal(autoRestart.status, 0, autoRestart.stderr);
		assert.match(autoRestart.stdout, /Restarted Pot background service/);

		const explicitRestart = runCli(["restart"], { FAKE_ACTIVE: "1" });
		assert.equal(explicitRestart.status, 0, explicitRestart.stderr);
		const recorded = readFileSync(callLog, "utf8");
		if (platform === "darwin") {
			assert.match(recorded, /kickstart -k gui\/\d+\/com\.pot\.pibot/);
		} else {
			assert.match(recorded, /--user daemon-reload/);
			assert.match(recorded, /--user restart pot\.service/);
		}

		// 4. Flag validation on restart/start/stop: --help exits 0, unknown flag exits 1 without touching daemon.
		const beforeFlagsLen = readFileSync(callLog, "utf8").length;
		assert.equal(runCli(["restart", "--help"]).status, 0);
		assert.equal(runCli(["restart", "--bogus"]).status, 1);
		assert.equal(runCli(["start", "--help"]).status, 0);
		assert.equal(runCli(["start", "--bogus"]).status, 1);
		assert.equal(runCli(["stop", "--help"]).status, 0);
		assert.equal(runCli(["stop", "--bogus"]).status, 1);
		assert.equal(readFileSync(callLog, "utf8").length, beforeFlagsLen);

		// 5. stop keeps service file on disk and is idempotent when already stopped; start preserves existing service file.
		const customMarker = `${installed.content}\n# custom-marker\n`;
		writeFileSync(installed.filePath, customMarker);
		const stopActive = runCli(["stop"], { FAKE_ACTIVE: "1" });
		assert.equal(stopActive.status, 0, stopActive.stderr);
		assert.match(stopActive.stdout, /Stopped Pot background service/);
		assert.equal(existsSync(installed.filePath), true, "stop must keep service file on disk");

		const stopAlready = runCli(["stop"], { FAKE_ACTIVE: "0" });
		assert.equal(stopAlready.status, 0, stopAlready.stderr);

		const startExisting = runCli(["start"], { FAKE_ACTIVE: "0" });
		assert.equal(startExisting.status, 0, startExisting.stderr);
		assert.equal(
			readFileSync(installed.filePath, "utf8"),
			customMarker,
			"start must preserve existing service file instead of overwriting it",
		);

		// 6. start auto-installs and starts when no service file exists yet.
		removeServiceFile(platform, homeDir);
		assert.equal(existsSync(installed.filePath), false);
		const startFresh = runCli(["start"], { FAKE_ACTIVE: "0" });
		assert.equal(startFresh.status, 0, startFresh.stderr);
		assert.equal(existsSync(installed.filePath), true, "start must auto-install when missing");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("service-cli.ts install --dry-run forwards validated push/notify env vars and rejects invalid values", () => {
	if (process.platform !== "darwin" && process.platform !== "linux") return;
	const repoRoot = path.resolve(".");
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-service-env-"));
	try {
		const runInstall = (extraEnv: Record<string, string>) =>
			spawnSync(
				process.execPath,
				[path.join(repoRoot, "scripts", "service-cli.ts"), "install", "--dry-run"],
				{
					encoding: "utf8",
					env: {
						...process.env,
						HOME: path.join(temp, "home"),
						PI_BOT_DATA: path.join(temp, "data"),
						...extraEnv,
					},
				},
			);

		const ok = runInstall({
			PI_BOT_PUSH_SUBJECT: "mailto:owner@example.org",
			PI_BOT_PUSH_HOSTS: "push.example.org, *.relay.example.org",
			PI_BOT_NOTIFY_DELAY_MS: "0",
			PI_BOT_APPROVAL_NOTIFY_DELAY_MS: "5000",
		});
		assert.equal(ok.status, 0, ok.stderr);
		const assertEnvEntry = (key: string, value: string) => {
			const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const pattern =
				process.platform === "darwin"
					? new RegExp(`<key>${key}</key>\\s*<string>${escaped}</string>`)
					: new RegExp(`Environment="${key}=${escaped}"`);
			assert.match(ok.stdout, pattern);
		};
		assertEnvEntry("PI_BOT_PUSH_SUBJECT", "mailto:owner@example.org");
		assertEnvEntry("PI_BOT_PUSH_HOSTS", "push.example.org,*.relay.example.org");
		assertEnvEntry("PI_BOT_NOTIFY_DELAY_MS", "0");
		assertEnvEntry("PI_BOT_APPROVAL_NOTIFY_DELAY_MS", "5000");

		const badEnvs: Record<string, string>[] = [
			{ PI_BOT_PUSH_SUBJECT: "http://not-https.example.org" },
			{ PI_BOT_PUSH_SUBJECT: "https://example.org/a b" },
			{ PI_BOT_PUSH_SUBJECT: "https://example.org\nExecStart=/bin/evil" },
			{ PI_BOT_PUSH_HOSTS: "127.0.0.1" },
			{ PI_BOT_NOTIFY_DELAY_MS: "-1" },
			{ PI_BOT_APPROVAL_NOTIFY_DELAY_MS: "not-a-number" },
		];
		for (const badEnv of badEnvs) {
			const bad = runInstall(badEnv);
			assert.equal(bad.status, 1, `expected failure for ${JSON.stringify(badEnv)}`);
			assert.match(bad.stderr, /Error:/);
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
