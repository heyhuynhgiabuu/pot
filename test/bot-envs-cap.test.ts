// BotEnvs VM cap & idle VM stopping (P2-3): caps concurrently running VMs (LRU eviction of idle VMs) and stops
// idle VMs after `idleTimeoutMs`, tested with a fake sandbox factory.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	BotEnvs,
	type BotEnvsOptions,
	DEFAULT_IDLE_TIMEOUT_MS,
	DEFAULT_MAX_RUNNING_VMS,
} from "../src/core/bot-envs.ts";
import type { CreateSandboxEnvOptions, SandboxEnv } from "../src/sandbox/env.ts";

type Execer = {
	exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
};

function fakeSandboxes(closeDelayMs = 0) {
	const events: string[] = [];
	const vms = new Map<string, { running: boolean }>();
	const create = (options: CreateSandboxEnvOptions): SandboxEnv => {
		events.push(`create:${options.botId}`);
		const vm = { running: false, closing: false };
		vms.set(options.botId, vm);
		return {
			env: {
				cwd: options.workspace,
				exec: async (cmd: string) => {
					if (vm.closing) events.push(`exec-on-closing:${options.botId}`);
					if (!vm.running) events.push(`boot:${options.botId}`);
					if (cmd === "hang") await new Promise((r) => setTimeout(r, 300));
					vm.running = true;
					events.push(`exec:${options.botId}:${cmd}`);
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			} as unknown as SandboxEnv["env"],
			get running() {
				return vm.running;
			},
			close: async () => {
				vm.closing = true;
				if (closeDelayMs > 0) await new Promise((r) => setTimeout(r, closeDelayMs));
				vm.running = false;
				events.push(`close:${options.botId}`);
			},
		};
	};
	return { create, events, vms };
}

async function withEnvs(
	opts: Partial<BotEnvsOptions>,
	run: (envs: BotEnvs, fake: ReturnType<typeof fakeSandboxes>) => Promise<void>,
	closeDelayMs = 0,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-vmcap-"));
	const fake = fakeSandboxes(closeDelayMs);
	const envs = new BotEnvs({
		dataDir,
		sandbox: true,
		allowHosts: [],
		createSandbox: fake.create,
		...opts,
	});
	try {
		await run(envs, fake);
	} finally {
		await envs.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
}

test("BotEnvs has sane defaults and validates maxRunningVms / idleTimeoutMs", () => {
	assert.ok(DEFAULT_MAX_RUNNING_VMS >= 1 && DEFAULT_MAX_RUNNING_VMS <= 16);
	assert.ok(DEFAULT_IDLE_TIMEOUT_MS >= 60_000);
	assert.throws(
		() => new BotEnvs({ dataDir: "/tmp", sandbox: true, allowHosts: [], maxRunningVms: 0 }),
		/positive integer/,
	);
	assert.throws(
		() => new BotEnvs({ dataDir: "/tmp", sandbox: true, allowHosts: [], idleTimeoutMs: -1 }),
		/non-negative/,
	);
});

test("BotEnvs caps concurrently running VMs and evicts the least-recently-used idle VM", async () => {
	let now = 1_000_000;
	const origNow = Date.now;
	Date.now = () => now;
	try {
		await withEnvs({ maxRunningVms: 2, idleTimeoutMs: 0 }, async (envs, fake) => {
			const a = envs.forSlug("bot-a") as unknown as Execer;
			const b = envs.forSlug("bot-b") as unknown as Execer;
			const c = envs.forSlug("bot-c") as unknown as Execer;

			await a.exec("1");
			now += 1_000;
			await b.exec("1");
			assert.equal(envs.runningCount(), 2);
			assert.equal(envs.status("bot-a"), "awake");
			assert.equal(envs.status("bot-b"), "awake");

			// Touch bot-a so bot-b becomes the least-recently-used VM.
			now += 1_000;
			await a.exec("2");
			assert.equal(envs.runningCount(), 2);

			// Booting bot-c must evict bot-b (LRU), keeping bot-a alive.
			now += 1_000;
			await c.exec("1");
			assert.equal(envs.runningCount(), 2);
			assert.equal(envs.status("bot-a"), "awake");
			assert.equal(envs.status("bot-b"), "asleep");
			assert.equal(envs.status("bot-c"), "awake");
			assert.ok(fake.events.includes("close:bot-b"));
		});
	} finally {
		Date.now = origNow;
	}
});

test("BotEnvs stops idle VMs after idleTimeoutMs, and resets the timer on activity", async () => {
	await withEnvs({ maxRunningVms: 4, idleTimeoutMs: 40 }, async (envs, fake) => {
		const a = envs.forSlug("bot-a") as unknown as Execer;
		await a.exec("1");
		assert.equal(envs.status("bot-a"), "awake");
		assert.equal(envs.runningCount(), 1);

		// Activity at 20 ms keeps it alive past the original 40 ms deadline.
		await new Promise((r) => setTimeout(r, 20));
		await a.exec("2");
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(envs.status("bot-a"), "awake", "reset idle timer keeps VM alive");

		// After 60 ms of inactivity, the idle VM is stopped.
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(envs.status("bot-a"), "asleep");
		assert.equal(envs.runningCount(), 0);
		assert.ok(fake.events.includes("close:bot-a"));
	});
});

test("an env used again after eviction or an idle stop runs on a fresh VM and respects the cap", async () => {
	await withEnvs({ maxRunningVms: 1, idleTimeoutMs: 0 }, async (envs, fake) => {
		const a = envs.forSlug("bot-a") as unknown as Execer;
		const b = envs.forSlug("bot-b") as unknown as Execer;
		await a.exec("1");
		await b.exec("1"); // evicts a
		assert.equal(envs.status("bot-a"), "asleep");
		await a.exec("2"); // the captured proxy of the evicted env still works, on a fresh VM; evicts b
		assert.equal(envs.status("bot-a"), "awake");
		assert.equal(envs.status("bot-b"), "asleep");
		assert.equal(envs.runningCount(), 1);
		assert.equal(fake.events.filter((e) => e === "create:bot-a").length, 2, "fresh VM for bot-a");
	});
	await withEnvs({ maxRunningVms: 2, idleTimeoutMs: 30 }, async (envs, fake) => {
		const a = envs.forSlug("bot-a") as unknown as Execer;
		await a.exec("1");
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(envs.status("bot-a"), "asleep");
		await a.exec("2"); // after the idle stop
		assert.equal(envs.status("bot-a"), "awake");
		assert.equal(envs.runningCount(), 1);
		assert.equal(
			fake.events.filter((e) => e === "create:bot-a").length,
			2,
			"fresh VM after idle stop",
		);
		assert.ok(!fake.events.some((e) => e.startsWith("exec-on-closing")));
	});
});

test("a call racing an eviction never runs on the closing VM", async () => {
	await withEnvs(
		{ maxRunningVms: 1, idleTimeoutMs: 0 },
		async (envs, fake) => {
			const a = envs.forSlug("bot-a") as unknown as Execer;
			const b = envs.forSlug("bot-b") as unknown as Execer;
			await a.exec("1");
			const evicting = b.exec("1"); // evicts a: its teardown is slow
			await new Promise((r) => setTimeout(r, 10)); // a is now closing
			assert.ok(fake.events.includes("create:bot-b"));
			const racing = a.exec("race"); // arrives while a's VM is closing
			await Promise.all([evicting, racing]);
			assert.ok(
				!fake.events.some((e) => e.startsWith("exec-on-closing")),
				`a call ran on the closing VM: ${fake.events.join(", ")}`,
			);
			assert.ok(
				fake.events.includes("exec:bot-a:race"),
				"the racing call still ran (on a fresh VM)",
			);
			assert.equal(envs.runningCount(), 1);
		},
		60,
	);
});

test("a stale proxy rebuilds with the bot's CURRENT allowlist, not the one it was built with", async () => {
	const created: Array<readonly string[]> = [];
	let hosts: string[] | null = ["old.example"];
	const read = {
		snapshot: async (_doc: unknown, key: unknown) =>
			typeof key === "number"
				? { slug: "bot-a" }
				: { conversationId: 1, slug: "bot-a", allowHosts: hosts },
	};
	const fake = fakeSandboxes();
	await withEnvs(
		{
			maxRunningVms: 1,
			idleTimeoutMs: 0,
			allowHosts: ["global.example"],
			createSandbox: (o) => {
				created.push(o.allowHosts ?? []);
				return fake.create(o);
			},
		},
		async (envs) => {
			const target = { read, conversationId: 1 } as unknown as Parameters<BotEnvs["resolve"]>[0];
			const a = (await envs.resolve(target)) as unknown as Execer;
			await a.exec("1");
			await (envs.forSlug("bot-b") as unknown as Execer).exec("x"); // evicts bot-a (cap 1)
			hosts = ["new.example"];
			await a.exec("2"); // the captured proxy rebuilds
			assert.deepEqual(created.at(0), ["old.example"]);
			assert.deepEqual(created.filter((_, i) => i > 0).at(-1), ["new.example"]);
			hosts = null; // cleared: inherits the global list
			await (envs.forSlug("bot-b") as unknown as Execer).exec("y");
			await a.exec("3");
			assert.deepEqual(created.at(-1), ["global.example"]);
		},
	);
});

test("a call that cannot get a VM slot within acquireTimeoutMs fails with a clear error", async () => {
	await withEnvs({ maxRunningVms: 1, idleTimeoutMs: 0, acquireTimeoutMs: 50 }, async (envs) => {
		const a = envs.forSlug("bot-a") as unknown as Execer;
		const b = envs.forSlug("bot-b") as unknown as Execer;
		const busy = a.exec("hang"); // bot-a's VM is mid-command: it cannot be evicted
		await new Promise((r) => setTimeout(r, 10));
		await assert.rejects(b.exec("1"), /busy with a command; waited 50 ms for a free slot/);
		await busy;
	});
});
