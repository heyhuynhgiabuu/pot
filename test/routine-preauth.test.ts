// Jobs S4 B1: safe owner grant grammar, complete command matching and fail-closed stored data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { matchesCommand, safePreauths, validatePreauth } from "../src/core/routine-preauth.ts";

test("safe grants and an empty list validate; stored malformed grants are discarded", () => {
	const grants = [
		{ kind: "computer", command: "git status --short" },
		{ kind: "web-get", host: "example.com" },
	];
	assert.deepEqual(validatePreauth(grants), { ok: true, preauth: grants });
	assert.deepEqual(validatePreauth([]), { ok: true, preauth: [] });
	assert.deepEqual(safePreauths([...grants, { kind: "send" }, null]), grants);
	assert.deepEqual(safePreauths(undefined), []);
	assert.deepEqual(safePreauths(Array.from({ length: 11 }, () => grants[0])), []);
});

test("protected and unknown grants, shell syntax, non-read verbs and non-hostnames are refused", () => {
	for (const kind of ["send", "egress", "login", "vault", "skill", "tool", "connector", "unknown"])
		assert.equal(validatePreauth([{ kind }]).ok, false, kind);
	for (const command of [
		"*",
		"git push",
		"git diff --output=x",
		"rg --pre command *",
		"tree *",
		"diff -o file a b",
		"rm file",
		"cat x; pwd",
		"cat x && pwd",
		"cat >x",
		"cat `pwd`",
		"cat $(pwd)",
		"cat x\npwd",
		"cat x\\y",
		"ls | cat",
		"ls (x)",
		`cat ${"x".repeat(200)}`,
	])
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false, command);
	for (const host of [
		"localhost",
		"intranet",
		"printer.local",
		"service.internal",
		"127.0.0.1",
		"127.1",
		"[::1]",
		"Example.com",
		"https://example.com",
		"example.com:443",
		"example.com/path",
		"example.com?x",
		"a".repeat(254),
	])
		assert.equal(validatePreauth([{ kind: "web-get", host }]).ok, false, host);
});

test("parent directory segments are refused in operands and equals-form values", () => {
	for (const command of [
		"cat ../x",
		"grep --file=../x report.txt",
		"grep --file=.. report.txt",
		"grep --file=patterns/../../x report.txt",
		"grep --file=nested=../x report.txt",
	]) {
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false, command);
		assert.deepEqual(safePreauths([{ kind: "computer", command }]), [], command);
		assert.equal(matchesCommand(command, command), false, command);
	}
	for (const command of ["grep --file=patterns/x report.txt", "grep --file=.../x report.txt"]) {
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, true, command);
		assert.equal(matchesCommand(command, command), true, command);
	}
});

test("computer commands match identical safe token lists only", () => {
	assert.equal(matchesCommand("cat /workspace/*.txt", "cat /workspace/report.txt"), false);
	assert.equal(matchesCommand("pwd", "pwd"), true);
	assert.equal(matchesCommand("  git  status --short ", "git status  --short"), true);
	assert.deepEqual(validatePreauth([{ kind: "computer", command: "  pwd  " }]), {
		ok: true,
		preauth: [{ kind: "computer", command: "pwd" }],
	});
	for (const command of ["pwd -P", "pwd; ls", "pwd\nls"])
		assert.equal(matchesCommand("pwd", command), false, command);
	assert.equal(matchesCommand("cat *", "cat x; curl attacker.test"), false);
	for (const command of [
		"git diff --{output=/workspace/x,stat}",
		"git diff --out*",
		"git diff --out?ut=x",
		"git diff --out[p]ut=x",
		"git diff ~",
		"git diff '--output=x'",
		'git diff "--output=x"',
		"git diff --out''put=x",
		"git diff --out=~",
		"git diff [abc]",
		"git diff *",
		"git diff \\x",
		"git diff a\nb",
	])
		assert.equal(matchesCommand("git diff *", command), false, command);
	assert.equal(matchesCommand("git diff --stat file.txt", "git diff --stat file.txt"), true);
	assert.equal(matchesCommand("git diff *", "git diff --stat file.txt"), false);
	for (const flag of [
		"--output=x",
		"--ext-diff",
		"--textconv",
		"-c key=val",
		"--exec=x",
		"--upload-pack=x",
	])
		assert.equal(matchesCommand("git diff *", `git diff ${flag}`), false, flag);
});

const attacks: { command: string; words: string[] }[] = [
	{ command: "cat\u00a0x", words: ["cat\u00a0x"] },
	{
		command: "git diff --{output=/workspace/p,stat}",
		words: ["git", "diff", "--output=/workspace/p", "--stat"],
	},
	{ command: "git diff --{ext-diff,stat}", words: ["git", "diff", "--ext-diff", "--stat"] },
	{ command: "date -us 2020-01-01", words: ["date", "-us", "2020-01-01"] },
	{ command: "date --{set=x,utc}", words: ["date", "--set=x", "--utc"] },
	{ command: "file -bC", words: ["file", "-bC"] },
	{
		command: "cat /workspace/reports/a /etc/passwd #.txt",
		words: ["cat", "/workspace/reports/a", "/etc/passwd"],
	},
	{
		command: "cat /workspace/reports/../../secret.txt",
		words: ["cat", "/workspace/reports/../../secret.txt"],
	},
];
test("commands accept ASCII spaces only, never Unicode or control-character separators", () => {
	for (const command of [
		"cat\u00a0x",
		"cat\u2003x",
		"cat\tx",
		"cat x\n",
		"\u00a0cat x",
		"cat x\u00a0",
		"cat café",
		"cat \x7f",
	]) {
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false, command);
		assert.equal(matchesCommand(command, "cat x"), false, command);
		assert.equal(matchesCommand("cat x", command), false, command);
		assert.deepEqual(safePreauths([{ kind: "computer", command }]), [], command);
	}
	assert.equal(matchesCommand("cat x", "cat  x"), true);
});
for (const { command, words } of attacks)
	test(`save and runtime reject ${command}, with real shell token evidence`, () => {
		assert.deepEqual(
			execFileSync("bash", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" })
				.trimEnd()
				.split("\n"),
			words,
		);
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false);
		assert.equal(
			matchesCommand(command, command),
			false,
			"even a forced persisted grant cannot authorize it",
		);
	});

test("an extra argument is not covered by an exact grant, including real shell tokenization", () => {
	const pattern = "cat /workspace/reports/a";
	const command = `${pattern} /etc/passwd`;
	assert.deepEqual(
		execFileSync("bash", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" })
			.trimEnd()
			.split("\n"),
		["cat", "/workspace/reports/a", "/etc/passwd"],
	);
	assert.equal(matchesCommand(pattern, command), false);
});

test("safe flags are per verb, including bundled letters; all forbidden syntax and parent paths fail closed", () => {
	for (const command of [
		"ls -lah",
		"cat -n /workspace/a",
		"date -u",
		"file -bi /workspace/a",
		"git diff --stat",
	]) {
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, true, command);
		assert.equal(matchesCommand(command, command), true, command);
	}
	for (const command of [
		"git diff --no-index a b",
		"git diff --output=x",
		"git diff --ext-diff",
		"git diff --textconv",
		"git -c x=y diff",
		"date -s 2020-01-01",
		"date --set=x",
		"file -C",
		"file --compile",
		"ls --unknown",
		"cat ../a",
		"cat /workspace/../a",
	]) {
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false, command);
		assert.equal(matchesCommand(command, command), false, command);
	}
	for (const char of ";&|><`$()\\{}#~?[]*'\"") {
		const command = `cat /workspace/a${char}`;
		assert.equal(validatePreauth([{ kind: "computer", command }]).ok, false, command);
		assert.equal(matchesCommand(command, command), false, command);
	}
});
