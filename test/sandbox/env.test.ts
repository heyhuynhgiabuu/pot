// M0.5 sandbox checks at the ExecutionEnv level (port of spikes/s1-gondolin/env-check.mjs):
// pi-env RemoteExecutionEnv -> launcher -> Gondolin VM. Skipped unless PI_BOT_VM_TESTS=1
// (each run boots a Linux micro-VM and needs real network for the allowlist checks).
//
// Usage: PI_BOT_VM_TESTS=1 npm run test:vm
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { ShellExecOptions } from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createSandboxEnv } from "../../src/sandbox/env.ts";
import {
	prepareRunFolder,
	runDirectory,
	runStorage,
	sealRunFolder,
} from "../../src/sandbox/run-folders.ts";

const VM_TESTS = process.env.PI_BOT_VM_TESTS === "1";
const SKIP = VM_TESTS ? false : "set PI_BOT_VM_TESTS=1";

// The probe must be in this process's env: if anything inherited the host env into the guest, it would show up.
process.env.PI_BOT_SECRET_PROBE = "leaked-secret";

type RunResult = { code: number | "ERR"; out: string };

/** Run one shell command in the guest; `code` is "ERR" when the exec itself failed. */
function makeRunner(env: RemoteExecutionEnv) {
	return async (
		cmd: string,
		opts: ShellExecOptions = { inheritEnv: false, env: { PATH: "/usr/bin:/bin" } },
	): Promise<RunResult> => {
		let out = "";
		const r = await env.exec(cmd, { ...opts, onOutput: (text) => (out += text) }, ctx);
		if (!r.ok) return { code: "ERR", out: JSON.stringify(r.error) };
		return { code: r.value.exitCode, out: out.trim() };
	};
}

/** `<http_code>` and curl's exit code, so a refusal is asserted explicitly (403 or rc != 0). */
async function curlCode(
	run: (cmd: string) => Promise<RunResult>,
	url: string,
	maxTime: number,
): Promise<{ code: string; rc: number }> {
	const r = await run(
		`curl -sS -o /dev/null -w '%{http_code}\\n' --max-time ${maxTime} ${url}; echo "rc=$?"`,
	);
	const m = /^(\d{3})\nrc=(\d+)$/.exec(r.out);
	return m ? { code: m[1], rc: Number(m[2]) } : { code: "ERR", rc: -1 };
}

test("sandbox env: guest exec, host-visible files, isolation, egress allowlist", {
	timeout: 300_000,
	skip: SKIP,
}, async (t) => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-env-"));
	const workspace = path.join(dataDir, "workspace");
	const sandbox = createSandboxEnv({
		botId: "env-test",
		dataDir,
		workspace,
		allowHosts: ["example.com"],
	});
	try {
		const { env } = sandbox;
		const run = makeRunner(env);

		// 1. The VM boots lazily, on this first exec.
		const t0 = performance.now();
		const u = await run("uname -sm");
		assert.equal(typeof u.code, "number", `exec must run: ${u.out}`);
		t.diagnostic(
			`first exec (lazy VM boot + daemon install + connect) took ${Math.round(performance.now() - t0)} ms`,
		);
		// gondolin boots a guest of the host's arch (dist/src/images.js): aarch64 on macOS arm64, x86_64 on Linux x64.
		const guestArch = process.arch === "arm64" ? "aarch64" : "x86_64";
		assert.match(
			u.out,
			new RegExp(`^Linux ${guestArch}$`),
			`bash runs in the Linux guest: ${u.out}`,
		);

		// 2. Files written through the env land in the host workspace, and read back.
		const w = await env.writeFile("/workspace/from-env.txt", "hello-from-remote-env\n", ctx);
		if (!w.ok) throw new Error(`writeFile failed: ${JSON.stringify(w.error)}`);
		const hostPath = path.join(workspace, "from-env.txt");
		assert.ok(existsSync(hostPath), "writeFile is visible on the host");
		assert.equal(readFileSync(hostPath, "utf8"), "hello-from-remote-env\n");
		const r = await env.readTextFile("/workspace/from-env.txt", ctx);
		assert.ok(r.ok && r.value === "hello-from-remote-env\n", "readTextFile round-trips");

		await t.test(
			"a routine can write in its run directory and read its sealed predecessor",
			async () => {
				const storage = runStorage(path.join(dataDir, "state", "vm", "env-test.raw"));
				const first = runDirectory(storage, "r1", "j1", true);
				const second = runDirectory(storage, "r1", "j2", true);
				const runFrom = (cwd: string) =>
					makeRunner(new RemoteExecutionEnv({ connection: env.connection, id: env.id, cwd }));
				prepareRunFolder(storage, "r1", "j1");
				assert.deepEqual(await runFrom(first)("pwd && printf 'previous' > report.txt"), {
					code: 0,
					out: first,
				});
				sealRunFolder(storage, "r1", "j1");
				assert.equal(prepareRunFolder(storage, "r1", "j2"), "j1");
				assert.deepEqual(await runFrom(second)(`pwd && cat ${first}/report.txt`), {
					code: 0,
					out: `${second}\nprevious`,
				});
				const denied = await runFrom(second)(`printf 'overwrite' > ${first}/report.txt`);
				assert.ok(typeof denied.code === "number" && denied.code !== 0, denied.out);
				assert.match(denied.out, /read-only file system/i);
				assert.deepEqual(await runFrom(second)(`cat ${first}/report.txt`), {
					code: 0,
					out: "previous",
				});
			},
		);

		// 3. The guest cannot reach host secrets or files: each command must actually run and
		//    exit non-zero explicitly (not fail to exec, not silently succeed).
		const auth = await run(`cat ${os.homedir()}/.pi/agent/auth.json >/dev/null 2>&1; echo rc=$?`);
		assert.equal(typeof auth.code, "number", `exec must run: ${auth.out}`);
		assert.match(auth.out, /^rc=\d+$/, `expected an explicit rc: ${auth.out}`);
		assert.notEqual(auth.out, "rc=0", "host auth.json must be unreachable from the guest");
		const users = await run("ls /Users >/dev/null 2>&1; echo rc=$?");
		assert.equal(typeof users.code, "number", `exec must run: ${users.out}`);
		assert.match(users.out, /^rc=\d+$/, `expected an explicit rc: ${users.out}`);
		assert.notEqual(users.out, "rc=0", "/Users must not be visible from the guest");
		// A host file outside the workspace that surely exists on any host OS (unlike /Users or auth.json).
		const sentinel = path.join(dataDir, "host-only.txt");
		writeFileSync(sentinel, "host-only\n");
		const hostFile = await run(`cat ${sentinel} >/dev/null 2>&1; echo rc=$?`);
		assert.equal(typeof hostFile.code, "number", `exec must run: ${hostFile.out}`);
		assert.match(hostFile.out, /^rc=\d+$/, `expected an explicit rc: ${hostFile.out}`);
		assert.notEqual(
			hostFile.out,
			"rc=0",
			"a host file outside the workspace must be unreachable from the guest",
		);
		const probe = await run("env | grep -c PI_BOT_SECRET_PROBE");
		assert.equal(probe.out, "0", "host env var absent (inheritEnv false)");
		const probeInherit = await run("env | grep -c PI_BOT_SECRET_PROBE", {});
		assert.equal(probeInherit.out, "0", "host env var absent (default inheritEnv)");

		// 4. HTTP(S) egress: the allowlisted host passes; anything else is refused explicitly
		//    (HTTP 403 from the policy, or a non-zero curl exit when connect-level blocked).
		const ok = await curlCode(run, "https://example.com", 20);
		assert.equal(
			ok.code,
			"200",
			`allowlisted https://example.com must return 200: ${JSON.stringify(ok)}`,
		);
		assert.equal(
			ok.rc,
			0,
			`allowlisted https://example.com: curl must succeed: ${JSON.stringify(ok)}`,
		);
		const deny = await curlCode(run, "https://api.github.com", 20);
		assert.ok(
			deny.code === "403" || deny.rc !== 0,
			`non-allowlisted host must be refused (403 or curl error): ${JSON.stringify(deny)}`,
		);
		const local = await curlCode(run, "http://192.168.1.1", 5);
		assert.ok(
			local.code === "403" || local.rc !== 0,
			`LAN address must be refused: ${JSON.stringify(local)}`,
		);
	} finally {
		await sandbox.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("sandbox with an empty allowlist refuses egress entirely", {
	timeout: 300_000,
	skip: SKIP,
}, async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vm-noegress-"));
	const sandbox = createSandboxEnv({
		botId: "no-egress",
		dataDir,
		workspace: path.join(dataDir, "workspace"),
		allowHosts: [],
	});
	try {
		let out = "";
		const r = await sandbox.env.exec(
			"curl -sS -o /dev/null -w '%{http_code}\\n' --max-time 20 https://example.com; echo \"rc=$?\"",
			{ inheritEnv: false, env: { PATH: "/usr/bin:/bin" }, onOutput: (text) => (out += text) },
			ctx,
		);
		if (!r.ok) throw new Error(`exec must run: ${JSON.stringify(r.error)}`);
		const m = /^(\d{3})\nrc=(\d+)$/.exec(out.trim());
		assert.ok(
			m !== null && (m[1] === "403" || Number(m[2]) !== 0),
			`example.com must be refused with an empty allowlist: ${JSON.stringify(out)}`,
		);
	} finally {
		await sandbox.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
