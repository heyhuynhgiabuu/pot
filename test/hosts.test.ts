// M2.1 per-bot egress allowlist (sandbox off / fake sandbox factory: no VM): validation, resolution (own list vs the
// global one), registry migration v1 → v2, busy refusal, env invalidation order, the CLI command, team roster privacy.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	defineDoc,
	defineDocFamily,
	Harness,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BotEnvs } from "../src/core/bot-envs.ts";
import {
	BotBusyError,
	botBySlug,
	createBot,
	effectiveAllowHosts,
	setBotAllowHosts,
} from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import type { CreateSandboxEnvOptions, SandboxEnv } from "../src/sandbox/env.ts";
import { MAX_ALLOW_HOSTS, validateAllowHosts } from "../src/sandbox/env.ts";
import { hostMatches } from "../src/sandbox/lib.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-hosts-"));
	try {
		await run(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

test("validateAllowHosts: normalizes, dedupes, accepts patterns and an explicit *; rejects junk", () => {
	assert.deepEqual(validateAllowHosts([]), []);
	assert.deepEqual(
		validateAllowHosts([
			" Example.COM ",
			"*.github.com",
			"example.com",
			"api-1.test",
			"10.0.0.1",
			"a*b.org",
		]),
		["example.com", "*.github.com", "api-1.test", "10.0.0.1", "a*b.org"],
	);
	assert.deepEqual(validateAllowHosts(["*"]), ["*"], "* is allowed only as an explicit entry");
	for (const junk of [
		"",
		"  ",
		"https://example.com",
		"example.com/path",
		"example.com:443",
		"exa mple.com",
		"example.com.",
		".example.com",
		"-example.com",
		"a..b",
		"**",
		"*.*",
		"*.",
		"a*b*c*d*e*f.com",
		"exämple.com",
		"x".repeat(254),
		"a,b",
		"<script>",
	]) {
		assert.throws(
			() => validateAllowHosts([junk]),
			/invalid host/,
			`must reject ${JSON.stringify(junk)}`,
		);
	}
	assert.throws(() => validateAllowHosts([5 as unknown as string]), /must be a string/);
	assert.throws(
		() => validateAllowHosts(Array.from({ length: MAX_ALLOW_HOSTS + 1 }, (_, i) => `h${i}.test`)),
		/too many hosts/,
	);
	assert.equal(
		validateAllowHosts(Array.from({ length: MAX_ALLOW_HOSTS }, (_, i) => `h${i}.test`)).length,
		MAX_ALLOW_HOSTS,
	);
});

test("effective hosts: a bot without its own list inherits the global one; its own list (even empty) wins; clearing inherits again", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { allowHosts: ["global.example"] });
		await createBot(bot.harness, { slug: "scout", role: "Scout." });
		const scout = async () => {
			const record = await botBySlug(bot.harness, "scout");
			assert.ok(record);
			return record;
		};

		assert.equal((await scout()).allowHosts, undefined);
		assert.deepEqual(effectiveAllowHosts(await scout(), bot.allowHosts), {
			hosts: ["global.example"],
			source: "global",
		});

		assert.deepEqual(await setBotAllowHosts(bot, "scout", [" Own.Example ", "*.docs.test"]), [
			"own.example",
			"*.docs.test",
		]);
		assert.deepEqual(effectiveAllowHosts(await scout(), bot.allowHosts), {
			hosts: ["own.example", "*.docs.test"],
			source: "bot",
		});
		assert.equal(
			(await botBySlug(bot.harness, "pi"))?.allowHosts,
			undefined,
			"other bots are untouched",
		);

		await setBotAllowHosts(bot, "scout", []);
		assert.deepEqual(effectiveAllowHosts(await scout(), bot.allowHosts), {
			hosts: [],
			source: "bot",
		});

		await setBotAllowHosts(bot, "scout", undefined);
		assert.equal((await scout()).allowHosts, undefined);
		assert.equal(effectiveAllowHosts(await scout(), bot.allowHosts).source, "global");

		await setBotAllowHosts(bot, "scout", ["kept.example"]);
		await bot.close();
		const again = await openFauxBot(dataDir, { allowHosts: ["global.example"] });
		assert.deepEqual(
			(await botBySlug(again.harness, "scout"))?.allowHosts,
			["kept.example"],
			"persisted",
		);
		await again.close();
	});
});

test("setBotAllowHosts: junk and unknown bots are rejected without touching the registry or the env", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const closed: string[] = [];
		const spy = { ...bot, invalidateEnv: async (slug: string) => void closed.push(slug) };
		await assert.rejects(setBotAllowHosts(spy, "pi", ["https://evil.example"]), /invalid host/);
		await assert.rejects(setBotAllowHosts(spy, "pi", ["**"]), /invalid host/);
		await assert.rejects(setBotAllowHosts(spy, "ghost", ["a.test"]), /unknown bot/);
		assert.equal((await botBySlug(bot.harness, "pi"))?.allowHosts, undefined);
		assert.deepEqual(closed, []);
		await setBotAllowHosts(spy, "pi", ["a.test"]);
		assert.deepEqual(closed, ["pi"], "a successful change closes that bot's env");
		await bot.close();
	});
});

test("registry v1 → v2 migration: a stored v1 bot has no own list (inherits) and can be changed afterwards", async () => {
	await withDataDir(async (dataDir) => {
		// A state written by the previous release: `pibot.bot` version 1 without `allowHosts`.
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const harness = await Harness.open(
			await openNodeSqliteStorage(path.join(dataDir, "state", "pibot.sqlite")),
			{ models, registry: createRegistry() },
			ctx,
		);
		const BotV1 = defineDocFamily<
			{ slug: string; name: string; role: string; conversationId: number; createdAt: number },
			string
		>({
			kind: "pibot.bot",
			version: 1,
			scope: "session",
			family: true,
			initial: (slug) => ({ slug, name: "", role: "", conversationId: 0, createdAt: 0 }),
			checkpointWhen: () => false,
		});
		const IndexV1 = defineDoc<{ slugs: string[] }>({
			kind: "pibot.bots",
			version: 1,
			scope: "session",
			initial: () => ({ slugs: [] }),
			checkpointWhen: () => false,
		});
		const BindingV1 = defineDoc<{ slug: string }>({
			kind: "pibot.binding",
			version: 1,
			scope: "conversation",
			history: "latest",
			fork: "current",
			initial: () => ({ slug: "" }),
			checkpointWhen: () => false,
		});
		const root = await harness.root(ctx);
		await harness.commit(async (tx) => {
			const entry = await tx.doc(BotV1, "pi", "pi");
			entry.name = "Pi";
			entry.role = "Old role.";
			entry.conversationId = root.id;
			entry.createdAt = 1;
			(await tx.doc(IndexV1)).slugs.push("pi");
			(await tx.doc(BindingV1, root.id)).slug = "pi";
		}, ctx);
		await harness.close(ctx);

		const bot = await openFauxBot(dataDir, { allowHosts: ["global.example"] });
		const pi = await botBySlug(bot.harness, "pi");
		assert.equal(pi?.role, "Old role.", "the v1 member is read through the migration");
		assert.equal(pi?.conversationId, bot.root.id);
		assert.equal(pi?.allowHosts, undefined, "v1 = inherit");
		assert.deepEqual(effectiveAllowHosts(pi ?? { allowHosts: undefined }, bot.allowHosts).hosts, [
			"global.example",
		]);
		await setBotAllowHosts(bot, "pi", ["after.example"]);
		await bot.close();

		const again = await openFauxBot(dataDir);
		const migrated = await botBySlug(again.harness, "pi");
		assert.deepEqual(migrated?.allowHosts, ["after.example"]);
		assert.equal(migrated?.role, "Old role.");
		await again.close();
	});
});

test("setBotAllowHosts refuses while the bot is busy (no change, env kept); works once idle", {
	timeout: 20000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { slowToolMs: 600 });
		const before = await bot.envFor(bot.root.id);
		const submission = await bot.root.submit(
			{ type: "input", content: "work", requestId: "hosts:busy" },
			ctx,
		);
		for (let i = 0; i < 400; i++) {
			if ((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.ok((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run, "the bot is busy");

		await assert.rejects(setBotAllowHosts(bot, "pi", ["a.test"]), (error) => {
			assert.ok(error instanceof BotBusyError);
			assert.match(error.message, /busy/);
			return true;
		});
		assert.equal(
			(await botBySlug(bot.harness, "pi"))?.allowHosts,
			undefined,
			"nothing was written",
		);
		assert.equal(await bot.envFor(bot.root.id), before, "the running bot's env was not closed");

		assert.equal((await submission.wait(ctx)).status, "done");
		await setBotAllowHosts(bot, "pi", ["a.test"]);
		assert.deepEqual((await botBySlug(bot.harness, "pi"))?.allowHosts, ["a.test"]);
		assert.notEqual(await bot.envFor(bot.root.id), before, "the next call gets a fresh env");
		await bot.close();
	});
});

/** A sandbox factory that records its calls; closing takes as long as the test lets it (`release`). */
function fakeSandboxes() {
	const log: string[] = [];
	const releases: (() => void)[] = [];
	const created: { botId: string; allowHosts: readonly string[] }[] = [];
	const create = (options: CreateSandboxEnvOptions): SandboxEnv => {
		const n = created.length + 1;
		created.push({ botId: options.botId, allowHosts: [...(options.allowHosts ?? [])] });
		log.push(`create#${n}`);
		return {
			env: { cwd: options.workspace, id: `fake#${n}` } as unknown as SandboxEnv["env"],
			running: false,
			close: () =>
				new Promise<void>((resolve) => {
					log.push(`closing#${n}`);
					releases.push(() => {
						log.push(`closed#${n}`);
						resolve();
					});
				}),
		};
	};
	return { create, log, releases, created };
}

test("BotEnvs.invalidate: the old env is closed first, a new one (with the bot's current list) is built only after the old launcher is gone", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		await createBot(bot.harness, { slug: "other", role: "Other." });
		const fake = fakeSandboxes();
		const envs = new BotEnvs({
			dataDir,
			sandbox: true,
			allowHosts: ["global.example"],
			createSandbox: fake.create,
		});
		const target = { conversationId: bot.root.id, read: bot.harness };
		const first = await envs.resolve(target);
		assert.equal(await envs.resolve(target), first, "cached");
		assert.deepEqual(
			fake.created,
			[{ botId: "pi", allowHosts: ["global.example"] }],
			"inherits the global list",
		);

		// The bot's own list is written; invalidate starts the teardown but it is still running.
		await setBotAllowHosts({ ...bot, invalidateEnv: async () => {} }, "pi", ["own.example"]);
		const invalidated = envs.invalidate("pi");
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(fake.log, ["create#1", "closing#1"]);

		let resolved = false;
		const next = envs.resolve(target).then((env) => {
			resolved = true;
			return env;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(resolved, false, "no new VM while the old launcher still holds the disk");
		assert.equal(fake.created.length, 1);

		fake.releases[0]?.();
		await invalidated;
		const second = await next;
		assert.notEqual(second, first);
		assert.deepEqual(fake.log, ["create#1", "closing#1", "closed#1", "create#2"]);
		assert.deepEqual(
			fake.created[1],
			{ botId: "pi", allowHosts: ["own.example"] },
			"the new env uses the bot's own list",
		);

		// Another bot is unaffected by pi's invalidation; invalidating an unknown/uncached slug is a no-op.
		const other = (await botBySlug(bot.harness, "other"))?.conversationId;
		assert.ok(other);
		await envs.resolve({ conversationId: other, read: bot.harness });
		assert.deepEqual(fake.created[2], { botId: "other", allowHosts: ["global.example"] });
		await envs.invalidate("never-created");
		assert.equal(fake.created.length, 3);

		// close() waits for an invalidation still tearing down.
		const again = envs.invalidate("pi");
		let closedAll = false;
		const closing = envs.close().then(() => {
			closedAll = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(closedAll, false);
		for (const release of fake.releases.slice(1)) release();
		await again;
		await closing;
		assert.equal(closedAll, true);
		await bot.close();
	});
});

test("CLI /bot hosts: show effective + source, set, none (-), inherit, junk and busy refusals", {
	timeout: 20000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { allowHosts: ["global.example"], slowToolMs: 600 });
		const lines: string[] = [];
		const session = new CliSession({
			bot,
			models: createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`)),
			log: (line) => lines.push(line),
			write: () => {},
		});
		await session.attach();
		const say = async (line: string) => {
			lines.length = 0;
			await session.handleLine(line);
			return lines.join("\n");
		};

		assert.match(await say("/bot hosts pi"), /global\.example — inherited from PI_BOT_ALLOW_HOSTS/);
		assert.match(
			await say("/bot hosts pi Docs.Test, *.github.com"),
			/set to docs\.test, \*\.github\.com/,
		);
		assert.deepEqual((await botBySlug(bot.harness, "pi"))?.allowHosts, [
			"docs.test",
			"*.github.com",
		]);
		assert.match(await say("/bot hosts pi"), /docs\.test, \*\.github\.com — set for this bot/);
		assert.match(await say("/bot hosts pi -"), /set to none \(no egress\)/);
		assert.deepEqual((await botBySlug(bot.harness, "pi"))?.allowHosts, []);
		assert.match(await say("/bot hosts pi"), /none \(no egress\) — set for this bot/);
		assert.match(await say("/bot hosts pi inherit"), /now inherited: global\.example/);
		assert.equal((await botBySlug(bot.harness, "pi"))?.allowHosts, undefined);
		assert.match(await say("/bot hosts pi"), /inherited from PI_BOT_ALLOW_HOSTS/);
		assert.match(lines.join("\n"), /sandbox is off/, "says when the list is not enforced");

		await assert.rejects(session.handleLine("/bot hosts pi https://x.test"), /invalid host/);
		await assert.rejects(session.handleLine("/bot hosts pi ,,"), /usage/);
		await assert.rejects(session.handleLine("/bot hosts ghost"), /unknown bot/);
		await assert.rejects(session.handleLine("/bot hosts"), /usage/);
		await assert.rejects(createBot(bot.harness, { slug: "hosts", role: "x" }), /reserved/);

		const submission = await session.submitInput("work");
		for (let i = 0; i < 400; i++) {
			if ((await bot.harness.snapshot(LiveDoc, bot.root.id, ctx))?.run) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await assert.rejects(session.handleLine("/bot hosts pi a.test"), /busy/);
		await submission.wait(ctx);
		await session.detach();
		await bot.close();
	});
});

test("the team roster in the prompt does not expose a bot's hosts", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		await createBot(bot.harness, { slug: "scout", role: "Scout." });
		await setBotAllowHosts(bot, "scout", ["secret-host.example"]);
		await setBotAllowHosts(bot, "pi", ["pi-host.example"]);
		let team: string | undefined;
		bot.faux.setResponses([
			(context) => {
				for (const message of context.messages)
					if (message.role === "system") team = message.sections?.team ?? team;
				return fauxAssistantMessage("ok");
			},
		]);
		const settled = await (
			await bot.root.submit({ type: "input", content: "list", requestId: "hosts:team" }, ctx)
		).wait(ctx);
		assert.equal(settled.status, "done");
		assert.match(team ?? "", /scout/, "the roster lists the bot");
		assert.doesNotMatch(team ?? "", /secret-host|pi-host|example/);
		await bot.close();
	});
});

test("hostMatches: linear glob agrees with the old regex semantics and cannot be made to backtrack (ReDoS)", () => {
	const reference = (pattern: string, hostname: string): boolean => {
		const wanted = pattern.trim().toLowerCase().replace(/\.$/, "");
		const name = hostname.toLowerCase().replace(/\.$/, "");
		if (wanted === "*") return true;
		if (wanted === "") return false;
		const escaped = wanted
			.split("*")
			.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*");
		return new RegExp(`^${escaped}$`).test(name);
	};
	const patterns = [
		"example.com",
		"*.example.com",
		"*",
		"",
		"example.*",
		"a*b*c",
		"*a*",
		"api.*.github.com",
		"*.*x",
		"ab*ba",
	];
	const names = [
		"example.com",
		"EXAMPLE.com.",
		"x.example.com",
		"example.com.evil",
		"abc",
		"aabbcc",
		"acb",
		"a",
		"",
		"api.v3.github.com",
		"api.github.com",
		"aba",
		"abba",
		"ab.x",
		"x",
	];
	for (const pattern of patterns)
		for (const name of names)
			assert.equal(hostMatches(pattern, name), reference(pattern, name), `${pattern} vs ${name}`);

	// The pattern that froze the old regex for minutes: validated (4 wildcards, the maximum), against long guest-chosen names.
	const evil = validateAllowHosts(["*a*a*a*b"])[0] ?? "";
	const started = performance.now();
	for (const length of [100, 253, 1000, 100_000])
		assert.equal(hostMatches(evil, "a".repeat(length)), false);
	assert.ok(performance.now() - started < 50, "linear time");
	assert.equal(hostMatches("*", "a".repeat(1000)), true, "explicit * still allows everything");
	assert.equal(
		hostMatches("*.example.com", `${"a".repeat(250)}.example.com`),
		false,
		"longer than a DNS name",
	);
});
