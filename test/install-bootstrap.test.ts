// Integration tests for M11 one-command bootstrap installer (scripts/bootstrap.sh) and everyday launcher (scripts/pot.sh):
// offline local git clone (no network, PI_BOT_SKIP_INSTALL=1), shim installation, idempotent re-run, dirty/non-git refusal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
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
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
	const res = spawnSync(cmd, args, { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000 });
	return {
		code: res.status ?? 1,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
	};
}

test("all shell scripts pass POSIX sh syntax check (sh -n)", () => {
	const res = run("sh", [
		"-n",
		"scripts/bootstrap.sh",
		"scripts/check-node.sh",
		"scripts/pot.sh",
		"scripts/install.sh",
		"scripts/update.sh",
	]);
	assert.equal(res.code, 0, res.stderr);
});

test("bootstrap.sh --help prints Pot (pi-bot) copy, pot CLI, and PI_BOT_* env vars", () => {
	const res = run("sh", ["scripts/bootstrap.sh", "--help"]);
	assert.equal(res.code, 0, res.stderr);
	assert.match(res.stdout, /Pot \(pi-bot\) one-command installer/);
	assert.doesNotMatch(res.stdout, /stoa/i);
	assert.match(res.stdout, /pot/);
	assert.match(res.stdout, /PI_BOT_HOME/);
});

test("bootstrap.sh and check-node.sh Node version gates enforce >=24.24.0 <25 || >=26.15.1", () => {
	const extractGate = (rel: string): string => {
		const text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
		const match = /if ! node -e '\n([\s\S]*?)\n'; then/.exec(text);
		assert.ok(match?.[1], `could not extract embedded node version check from ${rel}`);
		return match[1];
	};
	const runIn = (cwd: string, ver: string, script: string) => {
		const res = spawnSync(
			process.execPath,
			[
				"-e",
				`Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(ver)}, configurable: true });\n${script}`,
			],
			{ cwd, encoding: "utf8", timeout: 60_000 },
		);
		return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
	};
	const emptyDir = mkdtempSync(path.join(os.tmpdir(), "pibot-node-gate-"));
	try {
		const gates = [
			["scripts/bootstrap.sh", REPO_ROOT, extractGate("scripts/bootstrap.sh")],
			["scripts/check-node.sh (package.json)", REPO_ROOT, extractGate("scripts/check-node.sh")],
			["scripts/check-node.sh (fallback)", emptyDir, extractGate("scripts/check-node.sh")],
		] as const;
		const rejected = ["22.24.0", "24.22.3", "24.23.9", "v24.23.9", "25.0.0", "26.3.1", "26.15.0"];
		const unparseable = [
			"24.24.0-rc.0",
			"24.24.0-rc.0+build.1",
			"26.15.1-rc.0",
			"27.0.0-alpha.0",
			"24.24.0+",
			"24.24.0+a..b",
			"24.24",
			"27abc",
			"24.24abc",
			"abc",
			"",
			"NaN.NaN.NaN",
		];
		const accepted = [
			"24.24.0",
			"v24.24.0",
			"24.25.0",
			"24.24.0+build.1",
			"26.15.1",
			"26.15.1+build.1",
			"26.16.0",
			"27.0.0",
			"  24.24.0  ",
		];
		for (const [name, cwd, script] of gates) {
			for (const ver of rejected) {
				const res = runIn(cwd, ver, script);
				assert.notEqual(res.code, 0, `${name} should reject Node ${ver}`);
				assert.match(res.stderr, /not supported/, `${name} stderr for Node ${ver}: ${res.stderr}`);
				if (ver === "v24.23.9") {
					assert.match(res.stderr, /Node\.js v24\.23\.9 /, `${name} should not print vv prefix`);
				}
			}
			for (const ver of unparseable) {
				const res = runIn(cwd, ver, script);
				assert.notEqual(res.code, 0, `${name} should reject malformed/prerelease Node ${ver}`);
				assert.match(
					res.stderr,
					/Could not parse/,
					`${name} stderr for Node ${ver}: ${res.stderr}`,
				);
			}
			for (const ver of accepted) {
				const res = runIn(cwd, ver, script);
				assert.equal(res.code, 0, `${name} should accept Node ${ver}: ${res.stderr}`);
			}
		}
	} finally {
		rmSync(emptyDir, { recursive: true, force: true });
	}
});

test("update.sh re-checks Node.js engines floor after git pull --ff-only and stops before npm ci", () => {
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-update-node-gate-"));
	try {
		const seed = path.join(temp, "origin");
		const checkout = path.join(temp, "checkout");
		const binDir = path.join(temp, "bin");
		const npmMarker = path.join(temp, "npm-was-called");
		mkdirSync(path.join(seed, "scripts"), { recursive: true });
		mkdirSync(binDir, { recursive: true });

		for (const rel of ["scripts/update.sh", "scripts/check-node.sh"]) {
			copyFileSync(path.join(REPO_ROOT, rel), path.join(seed, rel));
		}
		writeFileSync(
			path.join(seed, "package.json"),
			JSON.stringify({ name: "pi-bot-test", engines: { node: ">=24" } }),
		);
		const npmStub = path.join(binDir, "npm");
		writeFileSync(npmStub, `#!/bin/sh\necho called > "${npmMarker}"\nexit 99\n`, { mode: 0o755 });

		const gitEnv = {
			...process.env,
			GIT_AUTHOR_NAME: "test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};
		assert.equal(run("git", ["init", "-b", "main", seed], gitEnv).code, 0);
		assert.equal(
			run(
				"git",
				["-C", seed, "add", "package.json", "scripts/update.sh", "scripts/check-node.sh"],
				gitEnv,
			).code,
			0,
		);
		assert.equal(run("git", ["-C", seed, "commit", "-m", "initial"], gitEnv).code, 0);
		assert.equal(run("git", ["clone", "--quiet", `file://${seed}`, checkout], gitEnv).code, 0);

		writeFileSync(
			path.join(seed, "package.json"),
			JSON.stringify({ name: "pi-bot-test", engines: { node: ">=99.0.0" } }),
		);
		assert.equal(run("git", ["-C", seed, "add", "package.json"], gitEnv).code, 0);
		assert.equal(run("git", ["-C", seed, "commit", "-m", "raise node floor"], gitEnv).code, 0);
		const expectedHead = run("git", ["-C", seed, "rev-parse", "HEAD"], gitEnv).stdout.trim();

		const res = spawnSync("sh", [path.join(checkout, "scripts/update.sh")], {
			cwd: checkout,
			env: { ...gitEnv, PATH: `${binDir}:${process.env.PATH ?? ""}` },
			encoding: "utf8",
			timeout: 60_000,
		});
		const stdout = res.stdout ?? "";
		const stderr = res.stderr ?? "";
		assert.notEqual(res.status ?? 0, 0, `expected update.sh to fail: ${stdout}\n${stderr}`);
		assert.equal(
			run("git", ["-C", checkout, "rev-parse", "HEAD"], gitEnv).stdout.trim(),
			expectedHead,
		);
		assert.match(stderr, /not supported/);
		assert.match(stderr, />=99\.0\.0/);
		assert.match(stderr, /Upgrade Node\.js and re-run/);
		assert.doesNotMatch(stdout, /Reinstalling dependencies/);
		assert.equal(existsSync(npmMarker), false, "npm must not run when Node fails engines.node");
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("bootstrap.sh clones from local repo, installs executable pot shim, supports idempotent re-run, and refuses dirty or non-git dirs", () => {
	const temp = mkdtempSync(path.join(os.tmpdir(), "pibot-bootstrap-"));
	try {
		// Seed a local git repo from HEAD plus the working-tree launcher/service files so this test runs offline and
		// exercises uncommitted changes as well as committed ones.
		const seed = path.join(temp, "origin");
		const cloned = run("git", ["clone", "--quiet", REPO_ROOT, seed]);
		assert.equal(cloned.code, 0, cloned.stderr);
		// CI PR checkouts run on a detached HEAD (`refs/pull/N/merge`); ensure the local seed repo sits on `main`
		// so bootstrap's idempotent `git pull --ff-only` re-run behaves like a real remote.
		const branched = run("git", ["-C", seed, "checkout", "-B", "main"]);
		assert.equal(branched.code, 0, branched.stderr);
		for (const rel of [
			"scripts/pot.sh",
			"scripts/login-cli.ts",
			"scripts/service-cli.ts",
			"src/core/service-files.ts",
			"src/web/config.ts",
			"src/web/signin-store.ts",
		]) {
			mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true });
			copyFileSync(path.join(REPO_ROOT, rel), path.join(seed, rel));
		}
		if (run("git", ["-C", seed, "status", "--porcelain"]).stdout.trim() !== "") {
			const staged = run("git", [
				"-C",
				seed,
				"add",
				"scripts/pot.sh",
				"scripts/login-cli.ts",
				"scripts/service-cli.ts",
				"src/core/service-files.ts",
				"src/web/config.ts",
				"src/web/signin-store.ts",
			]);
			assert.equal(staged.code, 0, staged.stderr);
			const committed = run("git", [
				"-C",
				seed,
				"-c",
				"user.name=test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"-m",
				"seed working tree",
			]);
			assert.equal(committed.code, 0, committed.stderr);
		}

		const installHome = path.join(temp, "pot home");
		const binDir = path.join(temp, "bin");
		const dataDir = path.join(temp, "data");
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PI_BOT_REPO: `file://${seed}`,
			PI_BOT_HOME: installHome,
			PI_BOT_BIN_DIR: binDir,
			PI_BOT_DATA: dataDir,
			PI_BOT_SKIP_INSTALL: "1",
		};

		// 1. Fresh install into a path with spaces.
		const first = run("sh", ["scripts/bootstrap.sh"], env);
		assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
		assert.match(first.stdout, /Pot is ready\./);
		const shim = path.join(binDir, "pot");
		assert.equal(existsSync(shim), true);
		assert.equal(statSync(shim).mode & 0o111, 0o111, "pot shim is executable");

		// 2. Installed shim runs version, help, and service install --dry-run cleanly.
		const help = run(shim, ["help"], env);
		assert.equal(help.code, 0, help.stderr);
		assert.match(help.stdout, /pot \[start\]/);

		const version = run(shim, ["version"], env);
		assert.equal(version.code, 0, version.stderr);
		assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

		const loginHelp = run(shim, ["login", "--help"], env);
		assert.equal(loginHelp.code, 0, loginHelp.stderr);
		assert.match(loginHelp.stdout, /Usage: pot login/);

		const dryService = run(shim, ["service", "install", "--dry-run"], env);
		assert.equal(dryService.code, 0, dryService.stderr);
		assert.match(dryService.stdout, /Service file:/);
		assert.match(dryService.stdout, /server\.log/);

		// 3. Re-running bootstrap.sh on a clean checkout succeeds idempotently.
		const second = run("sh", ["scripts/bootstrap.sh"], env);
		assert.equal(second.code, 0, `${second.stdout}\n${second.stderr}`);
		assert.match(second.stdout, /Updating existing Pot checkout/);

		// 4. Dirty checkout is refused without deleting or stashing the untracked file.
		const dirtyFile = path.join(installHome, "local-note.txt");
		writeFileSync(dirtyFile, "keep me");
		const dirty = run("sh", ["scripts/bootstrap.sh"], env);
		assert.notEqual(dirty.code, 0);
		assert.match(dirty.stderr, /uncommitted or untracked changes/);
		assert.equal(readFileSync(dirtyFile, "utf8"), "keep me");

		// 5. Existing non-empty non-git directory is refused without touching its files.
		const occupied = path.join(temp, "occupied");
		mkdirSync(occupied, { recursive: true });
		writeFileSync(path.join(occupied, "important.txt"), "do not touch");
		const badDir = run("sh", ["scripts/bootstrap.sh"], { ...env, PI_BOT_HOME: occupied });
		assert.notEqual(badDir.code, 0);
		assert.match(badDir.stderr, /not an empty directory or a Pot git checkout/);
		assert.equal(readFileSync(path.join(occupied, "important.txt"), "utf8"), "do not touch");

		// 6. Relative paths are canonicalized in the shim, and runtime PI_BOT_DATA overrides the shim's default.
		const relBase = path.join(temp, "rel-base");
		const otherCwd = path.join(temp, "other-cwd");
		mkdirSync(relBase, { recursive: true });
		mkdirSync(otherCwd, { recursive: true });
		const relBoot = spawnSync("sh", [path.resolve("scripts/bootstrap.sh")], {
			cwd: relBase,
			encoding: "utf8",
			env: {
				...process.env,
				PI_BOT_REPO: `file://${seed}`,
				PI_BOT_HOME: "./pot-rel",
				PI_BOT_BIN_DIR: "./bin-rel",
				PI_BOT_DATA: "./data-rel",
				PI_BOT_SKIP_INSTALL: "1",
			},
		});
		assert.equal(relBoot.status, 0, `${relBoot.stdout}\n${relBoot.stderr}`);
		const relShim = path.join(relBase, "bin-rel", "pot");
		assert.equal(existsSync(relShim), true);
		const cleanEnv = { ...process.env };
		delete cleanEnv.PI_BOT_HOME;
		delete cleanEnv.PI_BOT_DATA;
		// Running shim from another cwd uses canonicalized absolute PI_BOT_HOME & PI_BOT_DATA.
		const fromOther = spawnSync(relShim, ["service", "install", "--dry-run"], {
			cwd: otherCwd,
			encoding: "utf8",
			env: cleanEnv,
		});
		assert.equal(fromOther.status, 0, fromOther.stderr);
		assert.ok(
			fromOther.stdout.includes(path.join(relBase, "data-rel", "state", "server.log")),
			`expected canonical PI_BOT_DATA in output:\n${fromOther.stdout}`,
		);
		// Runtime PI_BOT_DATA override wins over the shim's default.
		const overrideData = path.join(temp, "override-data");
		const overridden = spawnSync(relShim, ["service", "install", "--dry-run"], {
			cwd: otherCwd,
			encoding: "utf8",
			env: { ...cleanEnv, PI_BOT_DATA: overrideData },
		});
		assert.equal(overridden.status, 0, overridden.stderr);
		assert.ok(
			overridden.stdout.includes(path.join(overrideData, "state", "server.log")),
			`expected runtime PI_BOT_DATA override in output:\n${overridden.stdout}`,
		);

		// 7. Leading-dash relative paths are not misparsed as Node CLI flags by abs_path().
		const dashBoot = spawnSync("sh", [path.resolve("scripts/bootstrap.sh")], {
			cwd: relBase,
			encoding: "utf8",
			env: {
				...process.env,
				PI_BOT_REPO: `file://${seed}`,
				PI_BOT_HOME: "./pot-rel",
				PI_BOT_BIN_DIR: "./bin-rel",
				PI_BOT_DATA: "-dash-data",
				PI_BOT_SKIP_INSTALL: "1",
			},
		});
		assert.equal(dashBoot.status, 0, `${dashBoot.stdout}\n${dashBoot.stderr}`);
		const dashShimBody = readFileSync(relShim, "utf8");
		assert.ok(
			dashShimBody.includes(path.join(relBase, "-dash-data")),
			`expected canonical leading-dash PI_BOT_DATA in shim:\n${dashShimBody}`,
		);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
