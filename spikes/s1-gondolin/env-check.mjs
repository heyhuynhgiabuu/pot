// S1 points 2-4 at the ExecutionEnv level: pi-env RemoteExecutionEnv -> launcher -> Gondolin VM.
// Usage: PI_BOT_SECRET_PROBE=leak node env-check.mjs
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { launcherCommand, SPIKE_DIR, VM_CACHE_DIR } from "./sandbox-lib.mjs";

const workspace = path.join(SPIKE_DIR, "workspace");
mkdirSync(workspace, { recursive: true });
const t0 = performance.now();
const connection = new Connection({
	command: launcherCommand({
		workspace,
		disk: path.join(VM_CACHE_DIR, "env-check.raw"),
		allowHosts: ["example.com"],
		label: "s1-env-check",
	}),
	onLog: (t) => process.stderr.write(`[log] ${t}`),
});
const env = new RemoteExecutionEnv({ connection, id: "pi-env:s1", cwd: "/workspace" });
const run = async (cmd, opts = { inheritEnv: false, env: { PATH: "/usr/bin:/bin" } }) => {
	let out = "";
	const r = await env.exec(cmd, { ...opts, onOutput: (t) => { out += t; } }, ctx);
	if (!r.ok) return { code: "ERR", out: JSON.stringify(r.error) };
	return { code: r.value.exitCode, out: out.trim() };
};
const report = (name, ok, detail) => (detail?.includes?.("ExecutionError") ? console.log(`FAIL ${name} — ${detail}`) : console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`));

try {
	const u = await run("uname -sm");
	console.log(`first exec after ${Math.round(performance.now() - t0)} ms (VM boot + daemon install + connect)`);
	report("2a bash runs in Linux guest", /Linux aarch64/.test(u.out), u.out);

	const w = await env.writeFile("/workspace/from-env.txt", "hello-from-remote-env\n", ctx);
	const hostSees = existsSync(path.join(workspace, "from-env.txt"))
		? readFileSync(path.join(workspace, "from-env.txt"), "utf8")
		: "";
	report("2b writeFile lands in host workspace", w.ok && hostSees === "hello-from-remote-env\n");
	const r = await env.readTextFile("/workspace/from-env.txt", ctx);
	report("2c readTextFile", r.ok && r.value === "hello-from-remote-env\n");

	const auth = await run("cat /Users/alice/.pi/agent/auth.json >/dev/null 2>&1; echo rc=$?");
	report("3a host auth.json unreachable", auth.out.trim() !== "rc=0", auth.out);
	const users = await run("ls /Users >/dev/null 2>&1; echo rc=$?");
	report("3b /Users not visible", users.out.trim() !== "rc=0", users.out);
	const probe = await run("env | grep -c PI_BOT_SECRET_PROBE");
	report("3c host env var not in guest (inheritEnv false)", probe.out.trim() === "0", probe.out);
	const probeInherit = await run("env | grep -c PI_BOT_SECRET_PROBE", {});
	report("3d host env var not in guest (default inheritEnv)", probeInherit.out === "0", probeInherit.out);

	const ok = await run("curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://example.com");
	report("4a allowlisted https://example.com", ok.out.endsWith("200"), ok.out);
	const deny = await run("curl -sS -o /dev/null -w '%{http_code}' --max-time 20 https://api.github.com");
	report("4b https://api.github.com refused", !deny.out.endsWith("200"), deny.out);
	const local = await run("curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://192.168.1.1");
	report("4c LAN address refused", !local.out.endsWith("200"), local.out);
} finally {
	connection.close();
}
