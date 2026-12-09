// Unit tests for the running version helper (M11): package.json version + short git commit formatting.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatVersion, gitShortCommit, packageVersion } from "../src/core/version.ts";

test("formatVersion appends short commit only when available", () => {
	assert.equal(formatVersion("1.2.3", "abc1234"), "1.2.3 (abc1234)");
	assert.equal(formatVersion("1.2.3", undefined), "1.2.3");
	assert.equal(formatVersion("1.2.3", ""), "1.2.3");
});

test("packageVersion and gitShortCommit read from the checkout and degrade outside git", () => {
	assert.match(packageVersion(), /^\d+\.\d+\.\d+/);
	const commit = gitShortCommit();
	assert.match(commit ?? "", /^[0-9a-f]{7,}$/);

	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-version-"));
	try {
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "9.8.7" }));
		assert.equal(packageVersion(dir), "9.8.7");
		assert.equal(gitShortCommit(dir), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gitShortCommit sets GIT_CEILING_DIRECTORIES so a non-checkout inside a parent repo returns undefined", () => {
	const parent = mkdtempSync(path.join(os.tmpdir(), "pibot-version-parent-"));
	try {
		execFileSync("git", ["init"], { cwd: parent, stdio: "ignore" });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--allow-empty",
				"-m",
				"init",
			],
			{ cwd: parent, stdio: "ignore" },
		);
		const nested = path.join(parent, "extracted");
		mkdirSync(nested);
		writeFileSync(path.join(nested, "package.json"), JSON.stringify({ version: "1.0.0" }));
		assert.match(gitShortCommit(parent) ?? "", /^[0-9a-f]{7,}$/);
		assert.equal(gitShortCommit(nested), undefined);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});
