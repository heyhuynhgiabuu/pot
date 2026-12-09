// M1a: bot registry, bindings, per-bot environments and the CLI session's bot switching (faux provider, sandbox off).

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { AssistantEntry, configure, UserEntry } from "@earendil-works/pi-durable";
import {
	AVATAR_COLORS,
	AVATAR_SHAPES,
	BOT_ROLE_MAX,
	BotAvatarError,
	BotRoleError,
	botBySlug,
	botForConversation,
	botInstructions,
	createBot,
	DEFAULT_PRIMARY_ROLE,
	ensurePrimaryBot,
	listBots,
	starterRole,
	updateBot,
} from "../src/core/bots.ts";
import {
	CARD_RULE,
	ONBOARDING_ENTRY_KIND,
	ONBOARDING_INPUT,
	ONBOARDING_RULE,
} from "../src/core/cards.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import { USER_ENTRY_KIND, userEntryText } from "../src/core/user-input.ts";
import { entryDtos } from "../src/web/dto.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-bots-"));
	try {
		await run(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

/** Texts of the user inputs in a conversation's transcript. */
async function userInputs(conversation: Conversation): Promise<string[]> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	return [...page.items] // newest first
		.reverse()
		.filter((entry) => UserEntry.is(entry) || entry.kind === USER_ENTRY_KIND)
		.map((entry) => {
			const typed = userEntryText(entry); // a stamped message: the text as typed
			if (typed !== undefined) return typed;
			const message = entry.model?.[0];
			if (message?.role !== "user") return "";
			return typeof message.content === "string"
				? message.content
				: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		});
}

test("primary bot: slug pi, root conversation, default role as instructions, idempotent", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const primary = await botBySlug(bot.harness, "pi");
		assert.ok(primary);
		assert.equal(primary.conversationId, bot.root.id);
		assert.equal(primary.role, DEFAULT_PRIMARY_ROLE);
		assert.equal((await bot.root.agent(ctx)).instructions, DEFAULT_PRIMARY_ROLE);
		assert.equal((await botForConversation(bot.harness, bot.root.id))?.slug, "pi");
		const again = await ensurePrimaryBot(bot.harness);
		assert.deepEqual(again.bot, primary);
		assert.equal((await listBots(bot.harness)).length, 1);
		await bot.close();
	});
});

/** The primary role before the "Pi Bot" rename, spelled out: an old install stored exactly this. */
const OLD_ROLE =
	"You are Pi, the user's primary AI teammate: a capable, concise general-purpose assistant.";

/** A data dir as the pre-rename code left it: name "Pi", `role` and `instructions` = `role` (default: the old text). */
async function seedOldInstall(dataDir: string, role = OLD_ROLE): Promise<void> {
	process.env.PI_BOT_PRIMARY_ROLE = role; // stores the role once, in the registry and as instructions
	try {
		const first = await openFauxBot(dataDir);
		await updateBot(first.harness, "pi", { name: "Pi" });
		await first.close();
	} finally {
		delete process.env.PI_BOT_PRIMARY_ROLE;
	}
}

test("a new install names the primary bot Pi Bot with the new role; the slug stays pi", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const primary = await botBySlug(bot.harness, "pi");
		assert.equal(primary?.name, "Pi Bot");
		assert.equal(primary?.slug, "pi");
		assert.equal(
			primary?.role,
			"You are Pi Bot, the user's primary AI teammate: a capable, concise general-purpose assistant.",
		);
		assert.equal((await bot.root.agent(ctx)).instructions, primary?.role);
		await bot.close();
	});
});

test("an old install (name Pi, old default role) becomes Pi Bot across a restart; a second start is a no-op", async () => {
	await withDataDir(async (dataDir) => {
		await seedOldInstall(dataDir);
		const second = await openFauxBot(dataDir);
		const migrated = await botBySlug(second.harness, "pi");
		assert.equal(migrated?.name, "Pi Bot");
		assert.equal(migrated?.slug, "pi");
		assert.equal(migrated?.role, DEFAULT_PRIMARY_ROLE);
		assert.equal((await second.root.agent(ctx)).instructions, DEFAULT_PRIMARY_ROLE);
		await second.close();

		const third = await openFauxBot(dataDir);
		assert.deepEqual(await botBySlug(third.harness, "pi"), migrated);
		assert.equal((await third.root.agent(ctx)).instructions, DEFAULT_PRIMARY_ROLE);
		assert.equal((await listBots(third.harness)).length, 1);
		await third.close();
	});
});

test("migration leaves a renamed primary bot and user-edited instructions alone", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		await updateBot(first.harness, "pi", { name: "Jarvis" });
		await first.harness.commit(async (tx) => {
			await configure(tx, first.root.id, { instructions: `${OLD_ROLE} Always answer in French.` });
		}, ctx);
		await first.close();

		const second = await openFauxBot(dataDir);
		assert.equal((await botBySlug(second.harness, "pi"))?.name, "Jarvis");
		assert.equal(
			(await second.root.agent(ctx)).instructions,
			`${OLD_ROLE} Always answer in French.`,
		);
		await second.close();
	});
});

test("with PI_BOT_PRIMARY_ROLE set the migration renames Pi but leaves the stored role alone", async () => {
	await withDataDir(async (dataDir) => {
		await seedOldInstall(dataDir);
		process.env.PI_BOT_PRIMARY_ROLE = "You are a pirate.";
		try {
			const bot = await openFauxBot(dataDir);
			const primary = await botBySlug(bot.harness, "pi");
			assert.equal(primary?.name, "Pi Bot");
			assert.equal(primary?.role, OLD_ROLE);
			assert.equal((await bot.root.agent(ctx)).instructions, OLD_ROLE);
			await bot.close();
		} finally {
			delete process.env.PI_BOT_PRIMARY_ROLE;
		}
	});
});

test("PI_BOT_PRIMARY_ROLE sets the primary role of a fresh state", async () => {
	await withDataDir(async (dataDir) => {
		process.env.PI_BOT_PRIMARY_ROLE = "You are a pirate.";
		try {
			const bot = await openFauxBot(dataDir);
			assert.equal((await botBySlug(bot.harness, "pi"))?.role, "You are a pirate.");
			assert.equal((await bot.root.agent(ctx)).instructions, "You are a pirate.");
			await bot.close();
		} finally {
			delete process.env.PI_BOT_PRIMARY_ROLE;
		}
	});
});

test("createBot: a stored avatar (shape + colour) is validated, persisted across a restart, and absent when not given", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		const plain = await createBot(first.harness, { slug: "plain", role: "r" });
		assert.equal(
			"avatar" in plain.bot,
			false,
			"no avatar given: the field stays absent (derived by the browser)",
		);
		const last = AVATAR_SHAPES.length - 1;
		const made = await createBot(first.harness, {
			slug: "blobby",
			role: "r",
			avatar: { shape: AVATAR_SHAPES[last] as string, color: AVATAR_COLORS - 1 },
		});
		assert.deepEqual(made.bot.avatar, { shape: "fluffy", color: 11 });
		// Every shape and the colour bounds are accepted.
		for (const [index, shape] of AVATAR_SHAPES.entries()) {
			const slug = `s-${index}`;
			const { bot } = await createBot(first.harness, {
				slug,
				role: "r",
				avatar: { shape, color: index % AVATAR_COLORS },
			});
			assert.deepEqual(bot.avatar, { shape, color: index % AVATAR_COLORS });
		}
		// Anything else is refused, and nothing is left behind.
		const before = (await listBots(first.harness)).length;
		const bad: unknown[] = [
			{ shape: "triangle", color: 0 },
			{ shape: "circle", color: 12 },
			{ shape: "circle", color: -1 },
			{ shape: "circle", color: 1.5 },
			{ shape: "circle", color: "3" },
			{ shape: 7, color: 0 },
			{ color: 0 },
			{ shape: "circle" },
			"circle",
			[],
			null,
		];
		for (const avatar of bad) {
			await assert.rejects(
				createBot(first.harness, { slug: "refused", role: "r", avatar: avatar as never }),
				(error: unknown) =>
					error instanceof BotAvatarError && /invalid avatar|must be/.test(error.message),
				JSON.stringify(avatar),
			);
		}
		assert.equal((await listBots(first.harness)).length, before, "a refused avatar creates no bot");
		assert.equal(await botBySlug(first.harness, "refused"), undefined);
		await first.close();

		const second = await openFauxBot(dataDir);
		assert.deepEqual((await botBySlug(second.harness, "blobby"))?.avatar, {
			shape: "fluffy",
			color: 11,
		});
		assert.equal((await botBySlug(second.harness, "plain"))?.avatar, undefined);
		assert.deepEqual(
			(await botBySlug(second.harness, "pi"))?.avatar,
			{ shape: "circle", color: 0 },
			"the first bot is seeded with its white circle (user decision 2026-11-19: it keeps that look)",
		);
		await second.close();
	});
});

test("createBot: ownerless conversation with the role as instructions, bound, listed; duplicates and bad slugs fail", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const { bot: created, conversation } = await createBot(bot.harness, {
			slug: "researcher",
			name: "Researcher",
			role: "Find facts.",
		});
		assert.equal(created.slug, "researcher");
		assert.equal(created.name, "Researcher");
		assert.equal(created.role, "Find facts.");
		assert.equal(created.conversationId, conversation.id);
		assert.notEqual(conversation.id, bot.root.id);
		const agent = await conversation.agent(ctx);
		assert.equal(agent.instructions, botInstructions("Find facts."));
		assert.deepEqual(
			agent.model,
			(await bot.root.agent(ctx)).model,
			"a new bot can run: it has a model",
		);
		assert.equal((await botForConversation(bot.harness, conversation.id))?.slug, "researcher");
		assert.equal((await botForConversation(bot.harness, bot.root.id))?.slug, "pi");

		const noName = await createBot(bot.harness, { slug: "b-2", role: "r" });
		assert.equal(noName.bot.name, "b-2");
		assert.deepEqual(
			(await listBots(bot.harness)).map((b) => b.slug),
			["pi", "researcher", "b-2"],
		);

		await assert.rejects(
			createBot(bot.harness, { slug: "researcher", role: "again" }),
			/already exists/,
		);
		await assert.rejects(createBot(bot.harness, { slug: "pi", role: "x" }), /reserved/);
		for (const slug of ["", "Bad", "1abc", "has space", "a_b", "x".repeat(33), "../etc"]) {
			await assert.rejects(createBot(bot.harness, { slug, role: "r" }), /invalid bot slug/, slug);
		}
		await assert.rejects(
			createBot(bot.harness, { slug: "empty-role", role: "  " }),
			/needs a role/,
		);
		await createBot(bot.harness, { slug: "x".repeat(32), role: "max length ok" });
		assert.equal((await listBots(bot.harness)).length, 4, "failed creations left nothing behind");
		assert.equal(await botBySlug(bot.harness, "empty-role"), undefined);

		// Two racing creators: exactly one wins (uniqueness is checked inside the creating commit).
		const race = await Promise.allSettled([
			createBot(bot.harness, { slug: "racer", role: "a" }),
			createBot(bot.harness, { slug: "racer", role: "b" }),
		]);
		assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
		assert.equal((await listBots(bot.harness)).filter((b) => b.slug === "racer").length, 1);
		await bot.close();
	});
});

test("registry survives a restart; the primary role is not rewritten", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		const { conversation } = await createBot(first.harness, { slug: "keeper", role: "Keep." });
		const before = await listBots(first.harness);
		await first.close();

		process.env.PI_BOT_PRIMARY_ROLE = "changed later";
		try {
			const second = await openFauxBot(dataDir);
			assert.deepEqual(await listBots(second.harness), before);
			assert.equal((await botBySlug(second.harness, "pi"))?.role, DEFAULT_PRIMARY_ROLE);
			assert.equal((await botForConversation(second.harness, conversation.id))?.slug, "keeper");
			assert.equal((await second.harness.conversation(conversation.id, ctx))?.id, conversation.id);
			await second.close();
		} finally {
			delete process.env.PI_BOT_PRIMARY_ROLE;
		}
	});
});

test("per-bot env: distinct host workspaces; the bash tool runs in the calling bot's workspace", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const { conversation: helper } = await createBot(bot.harness, {
			slug: "helper",
			role: "Help.",
		});

		const piEnv = await bot.envFor(bot.root.id);
		const helperEnv = await bot.envFor(helper.id);
		assert.notEqual(piEnv, helperEnv);
		assert.equal(piEnv.cwd, path.join(dataDir, "workspace", "pi"));
		assert.equal(helperEnv.cwd, path.join(dataDir, "workspace", "helper"));
		assert.equal(bot.workspaceFor("helper"), helperEnv.cwd);
		assert.equal(existsSync(path.join(dataDir, "workspace", "pi")), true);
		assert.equal(existsSync(path.join(dataDir, "workspace", "helper")), true);
		assert.equal(await bot.envFor(helper.id), helperEnv, "one cached env per bot");

		// helper's bash must run in helper's workspace.
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo from-helper > helper.txt" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const settled = await (
			await helper.submit({ type: "input", content: "write a file", requestId: "bots:bash" }, ctx)
		).wait(ctx);
		assert.equal(settled.status, "done");
		assert.equal(
			readFileSync(path.join(dataDir, "workspace", "helper", "helper.txt"), "utf8"),
			"from-helper\n",
		);
		assert.equal(existsSync(path.join(dataDir, "workspace", "pi", "helper.txt")), false);
		await bot.close();
	});
});

test("an unbound conversation is refused an environment (no fallback to another bot's)", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const stray = await bot.harness.createConversation({ ownership: { kind: "ownerless" } }, ctx);
		assert.equal(await botForConversation(bot.harness, stray.id), undefined);
		await assert.rejects(bot.envFor(stray.id), /not bound to a registered bot/);
		await bot.close();
		await assert.rejects(bot.envFor(bot.root.id));
	});
});

test("CLI session: /bots, /bot new, /bot <slug> route input to the right conversation", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const lines: string[] = [];
		const session = new CliSession({
			bot,
			models,
			log: (line) => lines.push(line),
			write: () => {},
		});
		await session.attach();
		assert.equal(session.prompt(), "pi> ");

		await session.handleLine("/bot new scribe Write things down carefully");
		assert.match(lines.join("\n"), /created bot scribe/);
		const scribe = await botBySlug(bot.harness, "scribe");
		assert.ok(scribe);
		assert.equal(scribe.role, "Write things down carefully");

		lines.length = 0;
		await session.handleLine("/bots");
		const table = lines.join("\n");
		assert.match(table, /\* pi\tPi Bot\tidle\t/);
		assert.match(table, /scribe\tscribe\tidle\tWrite things down carefully/);

		bot.faux.setResponses([
			fauxAssistantMessage("pi answer"),
			fauxAssistantMessage("scribe answer"),
		]);
		const toPi = await session.handleLine("hello pi");
		assert.equal((await toPi?.wait(ctx))?.status, "done");

		await session.handleLine("/bot scribe");
		assert.equal(session.currentSlug, "scribe");
		assert.equal(session.prompt(), "scribe> ");
		const toScribe = await session.handleLine("hello scribe");
		assert.equal((await toScribe?.wait(ctx))?.status, "done");

		const scribeConversation = await bot.harness.conversation(scribe.conversationId, ctx);
		assert.ok(scribeConversation);
		assert.deepEqual(await userInputs(bot.root), ["hello pi"]);
		assert.deepEqual(await userInputs(scribeConversation), ["hello scribe"]);

		// Existing commands act on the current bot; switching back routes to the primary again.
		await session.handleLine("/model");
		assert.match(lines.join("\n"), /current: test-faux\/test-faux-1/);
		await session.handleLine("/bot pi");
		assert.equal(session.currentConversation.id, bot.root.id);
		bot.faux.setResponses([fauxAssistantMessage("pi again")]);
		await (await session.handleLine("second to pi"))?.wait(ctx);
		assert.deepEqual(await userInputs(bot.root), ["hello pi", "second to pi"]);
		assert.deepEqual(await userInputs(scribeConversation), ["hello scribe"]);

		await assert.rejects(session.handleLine("/bot nobody"), /unknown bot/);
		assert.equal(session.currentSlug, "pi", "a failed switch keeps the current bot");
		await assert.rejects(session.handleLine("/bot new"), /usage/);
		await assert.rejects(session.handleLine("/bot new onlyslug"), /usage/);
		await assert.rejects(session.handleLine("/bot new Bad! role"), /invalid bot slug/);
		await session.detach();
		await bot.close();
	});
});

test('switching back to a bot prints what it produced while not watched; slug "new" is reserved', async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		let out = "";
		const session = new CliSession({ bot, models, log: () => {}, write: (text) => (out += text) });
		await session.attach();
		await session.handleLine("/bot new scribe Write.");
		await session.handleLine("/bot scribe");
		await session.handleLine("/bot pi");
		const scribe = await botBySlug(bot.harness, "scribe");
		assert.ok(scribe);
		const scribeConversation = await bot.harness.conversation(scribe.conversationId, ctx);
		assert.ok(scribeConversation);
		bot.faux.setResponses([fauxAssistantMessage("answered while away")]);
		const away = await scribeConversation.submit(
			{ type: "input", content: "work", requestId: "away:1" },
			ctx,
		);
		assert.equal((await away.wait(ctx)).status, "done");
		assert.doesNotMatch(out, /answered while away/, "not shown while watching another bot");
		await session.handleLine("/bot scribe");
		assert.match(out, /answered while away/);
		await assert.rejects(session.handleLine("/bot new new Role."), /reserved/);
		await session.detach();
		await bot.close();
	});
});

test("/bots shows a bot with a run in flight as busy, and idle again afterwards", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { slowToolMs: 400 });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		const lines: string[] = [];
		const session = new CliSession({
			bot,
			models,
			log: (line) => lines.push(line),
			write: () => {},
		});
		await createBot(bot.harness, { slug: "idle-one", role: "Wait." });
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", { ms: "400" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const submission = await session.handleLine("go");
		lines.length = 0;
		await session.handleLine("/bots");
		assert.match(lines.join("\n"), /\* pi\tPi Bot\tbusy\t/);
		assert.match(lines.join("\n"), /idle-one\tidle-one\tidle\t/);
		await submission?.wait(ctx);
		lines.length = 0;
		await session.handleLine("/bots");
		assert.match(lines.join("\n"), /\* pi\tPi Bot\tidle\t/);
		await bot.close();
	});
});

test("createBot: no role = the starter role (plain words, the bot's name) as registry role and instructions; a given role is stored as before; a blank one is refused", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		assert.equal(
			starterRole("Scout"),
			"You are Scout, a new teammate. You help with anything until told otherwise.",
		);
		const bare = await createBot(first.harness, {
			slug: "scout",
			name: "  Scout ",
			avatar: undefined,
		});
		assert.equal(
			bare.bot.role,
			"You are Scout, a new teammate. You help with anything until told otherwise.",
		);
		assert.equal(
			(await bare.conversation.agent(ctx)).instructions,
			botInstructions(bare.bot.role, { onboarding: true }),
			"the bot really runs on it (plus the card rule and the onboarding paragraph)",
		);
		const unnamed = await createBot(first.harness, { slug: "nameless" });
		assert.equal(unnamed.bot.role, starterRole("nameless"), "no name: the address stands in");
		assert.doesNotMatch(bare.bot.role, /\brole\b|system prompt/i);
		const given = await createBot(first.harness, {
			slug: "given",
			name: "Given",
			role: "  Reads the news.  ",
		});
		assert.equal(given.bot.role, "Reads the news.");
		assert.equal(
			(await given.conversation.agent(ctx)).instructions,
			botInstructions("Reads the news."),
		);
		await assert.rejects(createBot(first.harness, { slug: "blank", role: "   " }), /needs a role/);
		await first.close();

		const second = await openFauxBot(dataDir);
		assert.equal((await botBySlug(second.harness, "scout"))?.role, bare.bot.role);
		await second.close();
	});
});

/** The `instructions` section of the request a conversation's next turn sends (the system prompt the model sees). */
async function instructionsOnNextTurn(
	bot: Awaited<ReturnType<typeof openFauxBot>>,
	conversation: Conversation,
	requestId: string,
): Promise<string | undefined> {
	let seen: string | undefined;
	bot.faux.setResponses([
		(context: Context) => {
			const sections: Record<string, string | null> = {};
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				for (const [key, value] of Object.entries(message.sections ?? {})) sections[key] = value;
			}
			seen = sections.instructions ?? undefined;
			return fauxAssistantMessage("ok");
		},
	]);
	await (await conversation.submit({ type: "input", content: "hi", requestId }, ctx)).wait(ctx);
	return seen;
}

test("updateBot role: trimmed, stored in the registry AND the conversation's instructions, so the NEXT turn follows it (after an earlier turn too); it survives a restart; the primary bot's role may be changed as well", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		const { conversation, bot: before } = await createBot(first.harness, {
			slug: "scout",
			name: "Scout",
		});
		assert.match(
			(await instructionsOnNextTurn(first, conversation, "r:1")) ?? "",
			/a new teammate/,
		);

		const updated = await updateBot(first.harness, "scout", {
			role: "  Finds the best coffee.\nBe brief.  ",
		});
		assert.equal(updated.role, "Finds the best coffee.\nBe brief.");
		assert.equal(updated.name, "Scout");
		assert.equal(updated.conversationId, before.conversationId);
		assert.equal((await conversation.agent(ctx)).instructions, botInstructions(updated.role));
		assert.equal(
			await instructionsOnNextTurn(first, conversation, "r:2"),
			`<instructions>\n${botInstructions("Finds the best coffee.\nBe brief.")}\n</instructions>`,
			"the model's next request carries the new text, not the one baked in at creation",
		);

		// Name and role in one patch; the primary bot too.
		const both = await updateBot(first.harness, "scout", {
			name: "Barista",
			role: "Makes coffee.",
		});
		assert.deepEqual([both.name, both.role], ["Barista", "Makes coffee."]);
		const pi = await updateBot(first.harness, "pi", { role: "You are Pi Bot. Be terse." });
		assert.equal(pi.role, "You are Pi Bot. Be terse.");
		assert.equal((await first.root.agent(ctx)).instructions, "You are Pi Bot. Be terse.");
		await first.close();

		const second = await openFauxBot(dataDir);
		assert.equal((await botBySlug(second.harness, "scout"))?.role, "Makes coffee.");
		assert.equal((await botBySlug(second.harness, "pi"))?.role, "You are Pi Bot. Be terse.");
		assert.equal((await second.root.agent(ctx)).instructions, "You are Pi Bot. Be terse.");
		await second.close();
	});
});

test("updateBot roleCard: the role a card replaced is kept for that card's entry id (not rewritten by later About edits or a second press) and survives a restart", async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		await createBot(first.harness, { slug: "scout", role: "OLD" });
		await updateBot(first.harness, "scout", { role: "EDITED" });
		assert.equal((await botBySlug(first.harness, "scout"))?.roleBefore, undefined);
		await updateBot(first.harness, "scout", { role: "NEW", roleCard: 7 });
		await updateBot(first.harness, "scout", { role: "NEW", roleCard: 7 });
		await updateBot(first.harness, "scout", { role: "NEW, tweaked by hand" });
		assert.deepEqual((await botBySlug(first.harness, "scout"))?.roleBefore, { "7": "EDITED" });
		await first.close();
		const second = await openFauxBot(dataDir);
		assert.deepEqual((await botBySlug(second.harness, "scout"))?.roleBefore, { "7": "EDITED" });
		await second.close();
	});
});

test("updateBot role: empty, whitespace and over-long are refused (BotRoleError) and change nothing; the longest allowed is accepted", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const { conversation } = await createBot(bot.harness, { slug: "scout", role: "Original." });
		for (const role of ["", "   ", "\n\t "]) {
			await assert.rejects(
				updateBot(bot.harness, "scout", { role }),
				BotRoleError,
				JSON.stringify(role),
			);
		}
		await assert.rejects(
			updateBot(bot.harness, "scout", { role: "x".repeat(BOT_ROLE_MAX + 1) }),
			BotRoleError,
		);
		assert.equal((await botBySlug(bot.harness, "scout"))?.role, "Original.");
		assert.equal((await conversation.agent(ctx)).instructions, botInstructions("Original."));
		const longest = "x".repeat(BOT_ROLE_MAX);
		assert.equal((await updateBot(bot.harness, "scout", { role: longest })).role, longest);
		await assert.rejects(updateBot(bot.harness, "ghost", { role: "x" }), /unknown bot "ghost"/);
		await bot.close();
	});
});

// ── Onboarding (docs/cards-design.md §4) ────────────────────────────────────────────────────────────────────────

const GREETING_CARD =
	"Hi! I'm new here.\n\n```?-card\nquestion: Which roles could I take?\nmulti: yes\n- Personal assistant\n- Research and reports\n- Something else\n```";

/** Every entry of a conversation, oldest first. */
async function transcriptOf(conversation: Conversation): Promise<EntryRecord[]> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 200, undefined),
		ctx,
	);
	return [...page.items].reverse();
}

const onboardingEntries = (entries: readonly EntryRecord[]): EntryRecord[] =>
	entries.filter((entry) => entry.kind === ONBOARDING_ENTRY_KIND);

test("onboarding: a bot created without a role greets once and proposes roles with a card; the input is the app's, not a user bubble", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { responses: [fauxAssistantMessage(GREETING_CARD)] });
		const { conversation } = await createBot(bot.harness, {
			slug: "jarvis",
			name: "Jarvis",
			onboard: true,
		});
		await conversation.waitForIdle(ctx);
		const entries = await transcriptOf(conversation);
		assert.equal(onboardingEntries(entries).length, 1);
		const input = onboardingEntries(entries)[0];
		assert.deepEqual(input?.data, { slug: "jarvis" });
		assert.equal(input?.model?.[0]?.role, "user");
		assert.equal(messageText(input?.model?.[0]), ONBOARDING_INPUT);
		const dtos = entryDtos(entries);
		assert.deepEqual(
			dtos.map((dto) => dto.kind),
			["assistant"],
			"the chat shows the greeting and no user message",
		);
		const greeting = dtos[0];
		assert.ok(greeting?.kind === "assistant");
		assert.equal(greeting.text, "Hi! I'm new here.");
		assert.deepEqual(greeting.card, {
			question: "Which roles could I take?",
			options: ["Personal assistant", "Research and reports", "Something else"],
			multi: true,
		});
		assert.equal(bot.faux.state.callCount, 1, "one model call");
		assert.equal(await userInputs(conversation).then((texts) => texts.length), 0);
		await bot.close();
	});
});

test("onboarding: instructions carry the card rule for every bot, the onboarding paragraph only for a starter-role bot; a given role (even with onboard) means no greeting", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { responses: [] });
		const starter = await createBot(bot.harness, { slug: "bare", name: "Bare" });
		const instructions = (await starter.conversation.agent(ctx)).instructions ?? "";
		assert.ok(instructions.startsWith(starter.bot.role));
		assert.ok(instructions.includes(CARD_RULE));
		assert.ok(instructions.includes(ONBOARDING_RULE));
		assert.equal(botInstructions(starter.bot.role, { onboarding: true }), instructions);
		assert.equal(
			onboardingEntries(await transcriptOf(starter.conversation)).length,
			0,
			"createBot alone never speaks (the web API asks for the greeting)",
		);

		const given = await createBot(bot.harness, {
			slug: "given",
			name: "Given",
			role: "Reads the news.",
			onboard: true,
		});
		await given.conversation.waitForIdle(ctx);
		const text = (await given.conversation.agent(ctx)).instructions ?? "";
		assert.equal(text, `Reads the news.\n\n${CARD_RULE}`);
		assert.ok(!text.includes(ONBOARDING_RULE));
		assert.equal(
			(await transcriptOf(given.conversation)).length,
			0,
			"an explicit role: no greeting",
		);
		assert.equal(bot.faux.state.callCount, 0, "no model call was made for either bot");
		// The registry keeps the plain role, and a role edit keeps the rule (and drops the onboarding paragraph).
		assert.equal((await botBySlug(bot.harness, "given"))?.role, "Reads the news.");
		await updateBot(bot.harness, "bare", { role: "Finds coffee." });
		assert.equal(
			(await starter.conversation.agent(ctx)).instructions,
			`Finds coffee.\n\n${CARD_RULE}`,
		);
		await bot.close();
	});
});

test("onboarding: exactly one submission per bot, also when the same request id is sent again and across a restart in the middle of the greeting", async () => {
	await withDataDir(async (dataDir) => {
		let hung = false;
		const first = await openFauxBot(dataDir, {
			responses: [
				(_context, options) => {
					hung = true;
					// The first call hangs until the harness closes (the "crash").
					return new Promise<AssistantMessage>((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(new Error("closed")));
					});
				},
			],
		});
		const { conversation } = await createBot(first.harness, {
			slug: "jarvis",
			name: "Jarvis",
			onboard: true,
		});
		for (let i = 0; i < 200 && !hung; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(hung, "the greeting's model call started");
		const conversationId = conversation.id;
		const requestId = "onboarding:jarvis";
		const submissionOf = async (bot: typeof first) =>
			bot.harness.commit((tx) => tx.submissionByRequest(conversationId, requestId), ctx);
		const before = await submissionOf(first);
		assert.ok(before, "the submission is stored under onboarding:<slug>");
		await first.close();

		const second = await openFauxBot(dataDir, { responses: [fauxAssistantMessage(GREETING_CARD)] });
		const again = await second.harness.conversation(conversationId, ctx);
		assert.ok(again);
		await again.waitForIdle(ctx);
		// Sending the same id once more (a crash after the submit, then a second create path) adds nothing.
		const repeat = await again.submit(
			{
				type: "input",
				content: ONBOARDING_INPUT,
				entry: { kind: ONBOARDING_ENTRY_KIND, data: { slug: "jarvis" } },
				requestId,
			},
			ctx,
		);
		assert.equal(repeat.id, before.id, "the same submission");
		await again.waitForIdle(ctx);
		const entries = await transcriptOf(again);
		assert.equal(onboardingEntries(entries).length, 1, "one onboarding input");
		assert.equal(
			entries.filter((entry) => AssistantEntry.is(entry)).length,
			1,
			"one greeting, from the run that finished after the restart",
		);
		assert.equal((await submissionOf(second))?.status, "done");
		assert.equal(second.faux.state.callCount, 1);
		await second.close();
	});
});
