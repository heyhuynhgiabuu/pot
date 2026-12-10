// Unit tests for user-level background service definitions (M11, src/core/service-files.ts):
// macOS LaunchAgent plist XML escaping, Linux systemd --user quoting, 0600 log / 0700 state permissions, and removal.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	installServiceFiles,
	LAUNCHD_LABEL,
	removeServiceFile,
	renderLaunchdPlist,
	renderSystemdUnit,
	SYSTEMD_UNIT,
	serviceFilePath,
	serviceLogPath,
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
