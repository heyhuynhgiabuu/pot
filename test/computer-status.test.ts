// BotEnvs.status (info pane slice 3): "asleep" before the VM runs, "awake" while it runs, "asleep" after close or
// invalidate, "none" with the sandbox off — and asking never creates or boots an environment (fake sandbox seam).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BotEnvs } from "../src/core/bot-envs.ts";
import type { CreateSandboxEnvOptions, SandboxEnv } from "../src/sandbox/env.ts";

/** Fake sandboxes: the VM "boots" (running = true) only when the env runs a command, like the real lazy launcher. */
function fakeSandboxes() {
	const created: string[] = [];
	const vms = new Map<string, { running: boolean }>();
	const create = (options: CreateSandboxEnvOptions): SandboxEnv => {
		created.push(options.botId);
		const vm = { running: false };
		vms.set(options.botId, vm);
		return {
			env: {
				cwd: options.workspace,
				exec: async () => {
					vm.running = true; // first tool call boots the VM
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			} as unknown as SandboxEnv["env"],
			get running() {
				return vm.running;
			},
			close: async () => {
				vm.running = false; // the launcher is gone when close resolves
			},
		};
	};
	return { create, created, vms };
}

async function withEnvs(
	sandbox: boolean,
	run: (envs: BotEnvs, fake: ReturnType<typeof fakeSandboxes>) => Promise<void>,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-computer-"));
	const fake = fakeSandboxes();
	const envs = new BotEnvs({ dataDir, sandbox, allowHosts: [], createSandbox: fake.create });
	try {
		await run(envs, fake);
	} finally {
		await envs.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
}

type Execer = { exec(command: string): Promise<unknown> };

test("BotEnvs.status: asleep before first use, awake after a command, asleep after close/invalidate", async () => {
	await withEnvs(true, async (envs, fake) => {
		assert.equal(envs.status("pi"), "asleep", "never used");
		assert.deepEqual(fake.created, [], "asking built nothing");

		const env = envs.forSlug("pi") as unknown as Execer;
		assert.equal(envs.status("pi"), "asleep", "the env exists but its VM has not booted");

		await env.exec("true");
		assert.equal(envs.status("pi"), "awake", "the first tool call booted it");
		assert.equal(envs.status("other"), "asleep", "another bot is unaffected");
		assert.deepEqual(fake.created, ["pi"], "status of other bots built nothing either");

		await envs.invalidate("pi");
		assert.equal(envs.status("pi"), "asleep", "invalidated: the VM is gone");
		assert.equal(fake.created.length, 1, "and asking did not rebuild it");

		await (envs.forSlug("pi") as unknown as Execer).exec("true");
		assert.equal(envs.status("pi"), "awake", "a fresh env boots on its first command");
		await envs.close();
		assert.equal(envs.status("pi"), "asleep", "closed");
	});
});

test("BotEnvs.status: a VM that exits by itself shows asleep once the 5 s awake cache runs out", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	await withEnvs(true, async (envs, fake) => {
		await (envs.forSlug("pi") as unknown as Execer).exec("true");
		assert.equal(envs.status("pi"), "awake");
		const vm = fake.vms.get("pi");
		assert.ok(vm);
		vm.running = false; // the launcher died on its own
		t.mock.timers.tick(4_000);
		assert.equal(
			envs.status("pi"),
			"awake",
			"within 5 s the cached answer stands (no ps per poll)",
		);
		t.mock.timers.tick(1_001);
		assert.equal(envs.status("pi"), "asleep", "after it, the launcher is asked again");
	});
});

test("BotEnvs.status: none with the sandbox off (the bot runs on this computer), before and after the env exists", async () => {
	await withEnvs(false, async (envs, fake) => {
		assert.equal(envs.status("pi"), "none");
		envs.forSlug("pi");
		assert.equal(envs.status("pi"), "none");
		assert.deepEqual(fake.created, [], "no sandbox was built");
	});
});
