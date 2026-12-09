// Share storage and server-side template staging (docs/share-plan.md D6/D10/D11, docs/tool-model-redesign.md Slice 3):
// a draft in `pibot.share` whose memory text the SERVER copies from the bot's notes (secret-looking notes dropped),
// every refusal, restart persistence, bot deletion dropping the doc & links, `lintShare`, and confirmation that
// `stage_template` is no longer offered as a chat tool.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { BOT_TEMPLATE_MAX_BYTES } from "../src/core/bot-template.ts";
import { createBot, deleteBot } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import type { BotHarness } from "../src/core/harness.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { BotMemoryDoc } from "../src/core/memory.ts";
import { createBotModels } from "../src/core/models.ts";
import { StageTemplateError, stageBotTemplate } from "../src/core/share.ts";
import {
	lintShare,
	readShare,
	ShareDoc,
	type ShareDraft,
	ShareLinksDoc,
} from "../src/core/share-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

async function openShareBot(dataDir: string): Promise<BotHarness> {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	faux.setResponses([fauxAssistantMessage("ok")]);
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	return openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
	});
}

async function withDir(fn: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-share-"));
	try {
		await fn(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

async function seedNotes(harness: Harness, conversationId: ConversationId, texts: string[]) {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(BotMemoryDoc, conversationId);
		doc.notes = texts.map((text, index) => ({
			id: `b${index + 1}`,
			text,
			at: 1_700_000_000_000 + index,
			task: 0,
		}));
		doc.next = texts.length + 1;
	}, ctx);
}

const GOOD = {
	name: "Night Shift Editor",
	description: "Reads drafts and says what is unclear.",
	instructions: "You are a night-shift editor. Answer with the three clearest problems.",
};

const draftOf = async (bot: BotHarness, slug: string): Promise<ShareDraft | undefined> =>
	(await readShare(bot.harness, slug))?.draft;

test("stage_template is not offered as a chat tool (replaced by UI-initiated server staging)", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		assert.equal(
			(await bot.root.agent(ctx)).tools.some((tool) => tool.name === "stage_template"),
			false,
		);
		assert.equal(
			(await scout.agent(ctx)).tools.some((tool) => tool.name === "stage_template"),
			false,
		);
		await bot.close();
	});
});

test("store: a staged draft round-trips through a reopen of the same data dir", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		await seedNotes(bot.harness, scout.id, [
			"The user writes in Vietnamese.",
			"Never suggest em dashes.",
		]);
		const first = await stageBotTemplate(bot.harness, "scout", {
			...GOOD,
			keepMemoryIds: ["b2", "b1"],
			now: () => 1_700_000_000_000,
		});
		assert.equal(first.draftId, "d1");
		assert.equal(first.at, 1_700_000_000_000);
		assert.deepEqual(
			first.memories.map((memory) => memory.id),
			["b2", "b1"],
			"explicit order is kept",
		);
		assert.equal(first.leftOut, 0);
		await bot.close();

		const reopened = await openShareBot(dataDir);
		const stored = await draftOf(reopened, "scout");
		assert.deepEqual(stored, first);
		await reopened.close();
	});
});

test("defaults copy bot name, role, and all non-secret notes; secret-looking notes are dropped", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		const { conversation: scout } = await createBot(bot.harness, {
			slug: "scout",
			name: "Scout Editor",
			role: "Checks drafts for clarity.\nKeep answers under five bullets.",
		});
		await seedNotes(bot.harness, scout.id, [
			"Never suggest em dashes.",
			"Token is sk-ant-api03-1234567890abcdefghijklmnop",
			"Always name the file.",
		]);
		const draft = await stageBotTemplate(bot.harness, "scout", {
			now: () => 1_700_000_000_000,
		});
		assert.equal(draft.name, "Scout Editor");
		assert.equal(draft.description, "Checks drafts for clarity.");
		assert.equal(
			draft.instructions,
			"Checks drafts for clarity.\nKeep answers under five bullets.",
		);
		assert.deepEqual(
			draft.memories.map((m) => m.text),
			["Never suggest em dashes.", "Always name the file."],
		);
		assert.equal(draft.leftOut, 0);
		await bot.close();
	});
});

test("validation: refuses unknown bot, user note ids (u*), duplicates, missing ids, and oversized templates", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		await seedNotes(bot.harness, scout.id, ["Note one"]);

		await assert.rejects(
			() => stageBotTemplate(bot.harness, "nobody"),
			(err: unknown) => err instanceof StageTemplateError && /unknown bot/.test(err.message),
		);
		await assert.rejects(
			() => stageBotTemplate(bot.harness, "scout", { ...GOOD, keepMemoryIds: ["u1"] }),
			(err: unknown) =>
				err instanceof StageTemplateError && /only name the bot's own notes/.test(err.message),
		);
		await assert.rejects(
			() => stageBotTemplate(bot.harness, "scout", { ...GOOD, keepMemoryIds: ["b1", "b1"] }),
			(err: unknown) => err instanceof StageTemplateError && /twice/.test(err.message),
		);
		await assert.rejects(
			() => stageBotTemplate(bot.harness, "scout", { ...GOOD, keepMemoryIds: ["b9"] }),
			(err: unknown) => err instanceof StageTemplateError && /no note "b9"/.test(err.message),
		);

		// Oversized explicit keepMemoryIds is refused cleanly against BOT_TEMPLATE_MAX_BYTES.
		const bigNotes = Array.from({ length: 160 }, (_, i) => `Note ${i}: ${"x".repeat(480)}`);
		await seedNotes(bot.harness, scout.id, bigNotes);
		await assert.rejects(
			() =>
				stageBotTemplate(bot.harness, "scout", {
					...GOOD,
					keepMemoryIds: bigNotes.map((_, i) => `b${i + 1}`),
				}),
			(err: unknown) =>
				err instanceof StageTemplateError && err.message.includes(String(BOT_TEMPLATE_MAX_BYTES)),
		);
		await bot.close();
	});
});

test("deleting a bot drops its share doc and its links in the same commit", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		await seedNotes(bot.harness, scout.id, ["one"]);
		await stageBotTemplate(bot.harness, "scout", { ...GOOD, keepMemoryIds: ["b1"] });
		assert.ok(await draftOf(bot, "scout"));
		await bot.harness.commit(async (tx) => {
			const links = await tx.doc(ShareLinksDoc);
			links.link_aaaaaaaaaaaaaaaaaaaaaaaa = "scout";
			links.link_bbbbbbbbbbbbbbbbbbbbbbbb = "pi";
		}, ctx);

		await deleteBot(bot, "scout");
		assert.equal(await readShare(bot.harness, "scout"), undefined, "the share doc is gone");
		assert.equal(
			(await bot.harness.snapshot(ShareLinksDoc, ctx))?.link_aaaaaaaaaaaaaaaaaaaaaaaa,
			undefined,
			"its link is gone",
		);
		assert.equal(
			(await bot.harness.snapshot(ShareLinksDoc, ctx))?.link_bbbbbbbbbbbbbbbbbbbbbbbb,
			"pi",
			"another bot's link stays",
		);

		const { conversation: again } = await createBot(bot.harness, {
			slug: "scout",
			role: "Scout.",
		});
		await seedNotes(bot.harness, again.id, ["one"]);
		await stageBotTemplate(bot.harness, "scout", { ...GOOD, keepMemoryIds: ["b1"] });
		assert.equal((await draftOf(bot, "scout"))?.draftId, "d1");
		await bot.close();
	});
});

test("lint: every kind of 'might be personal' text, from memories, the name, the description and the instructions", () => {
	const facts = ["Ana works at Acme Corp as a designer"];
	const warnings = lintShare(
		{
			name: "Ana works at Acme Counter",
			description: "Reach me at donna@example.com.",
			instructions: "You are careful. Ask @ana_boss when unsure.",
			memories: [
				{ id: "b1", text: "Send the brief to ana@example.com first." },
				{ id: "b2", text: "Her number is +84 90 123 4567." },
				{ id: "b3", text: "The dashboard lives at https://acme.example/dash." },
				{ id: "b4", text: "Read /workspace/notes/brief.md before answering." },
				{ id: "b5", text: "Quote account 1234567890 on the invoice." },
				{ id: "b6", text: "The tactic: ask Ana works at Acme Corp before planning." },
				{ id: "b7", text: "Nothing personal here: sort the list, then draft." },
			],
		},
		facts,
	);
	const kinds = new Set(warnings.map((warning) => warning.kind));
	assert.deepEqual([...kinds].sort(), [
		"digits",
		"email",
		"fact",
		"handle",
		"path",
		"phone",
		"url",
	]);
	const forMemory = (id: string) => warnings.filter((warning) => warning.memoryId === id);
	assert.deepEqual(
		forMemory("b1").map((warning) => warning.kind),
		["email"],
	);
	assert.equal(forMemory("b1")[0]?.sample, "ana@example.com");
	assert.deepEqual(
		forMemory("b2").map((warning) => warning.kind),
		["phone"],
	);
	assert.deepEqual(
		forMemory("b3").map((warning) => warning.kind),
		["url"],
	);
	assert.deepEqual(
		forMemory("b4").map((warning) => warning.kind),
		["path"],
	);
	assert.deepEqual(
		forMemory("b5").map((warning) => warning.kind),
		["digits"],
	);
	assert.deepEqual(
		forMemory("b6").map((warning) => warning.kind),
		["fact"],
	);
	assert.deepEqual(forMemory("b7"), [], "a clean note warns about nothing");
	const instructions = warnings.filter((warning) => warning.field === "instructions");
	assert.equal(instructions.length >= 1, true);
	for (const warning of instructions) assert.equal(warning.memoryId, undefined);
	assert.equal(
		instructions.some((warning) => warning.kind === "handle"),
		true,
	);
	const fields = warnings.filter((warning) => warning.field !== undefined);
	for (const warning of fields) assert.equal(warning.memoryId, undefined);
	assert.deepEqual(
		warnings
			.filter((warning) => warning.field === "description")
			.map((warning) => [warning.kind, warning.sample]),
		[["email", "donna@example.com"]],
	);
	assert.deepEqual(
		warnings.filter((warning) => warning.field === "name").map((warning) => warning.kind),
		["fact"],
	);
	for (const warning of warnings) assert.equal(typeof warning.sample, "string");
});

test("lint: a date, a version and a decimal are not phone numbers", () => {
	const clean = (text: string) =>
		lintShare(
			{ name: "Editor", description: "", instructions: "", memories: [{ id: "b1", text }] },
			[],
		);
	assert.deepEqual(clean("The deadline is 2026-11-19: do not miss it."), []);
	assert.deepEqual(clean("Version 1.2.3 ships on 19.11.2026."), []);
	assert.deepEqual(clean("Ratios are 3.5, 2.5 and 1.5."), []);
	assert.deepEqual(
		clean("Call 090 123 4567 tomorrow.").map((warning) => [warning.kind, warning.sample]),
		[["phone", "090 123 4567"]],
	);
	assert.deepEqual(
		clean("Call +84 90 123 4567 tomorrow.").map((warning) => warning.kind),
		["phone"],
	);
});

test("pibot.user facts never leak silently: a fact the draft quotes is reported, a short one is not", () => {
	const shared = {
		name: "Editor",
		description: "A careful editor.",
		instructions: "Be brief.",
		memories: [{ id: "b1", text: "Mention the Milan trip plan." }],
	};
	assert.deepEqual(
		lintShare(shared, ["the Milan trip plan for June"]).map((w) => w.kind),
		["fact"],
	);
	assert.deepEqual(lintShare(shared, ["Milan trip"]), []);
	assert.deepEqual(
		lintShare(shared, []).filter((warning) => warning.kind === "fact"),
		[],
	);
});

test("ShareDoc keeps a fresh base regularly; the doc family is keyed by slug and the index doc starts empty", async () => {
	await withDir(async (dataDir) => {
		const bot = await openShareBot(dataDir);
		assert.equal(ShareDoc.definition.kind, "pibot.share");
		assert.equal(ShareDoc.definition.scope, "session");
		assert.equal(ShareDoc.definition.family, true);
		assert.equal(
			ShareLinksDoc.definition.kind,
			"pibot.share-links",
			"the index doc of the published links (declared only in S2)",
		);
		assert.deepEqual(
			await bot.harness.snapshot(ShareLinksDoc, ctx),
			undefined,
			"nothing writes it yet",
		);
		assert.equal(await readShare(bot.harness, "nobody"), undefined);
		assert.equal(
			ShareDoc.definition.checkpointWhen({ slug: "s", next: 1 }, [], {
				deltasSinceBase: 15,
			} as never),
			false,
			"a short replay is kept",
		);
		assert.equal(
			ShareDoc.definition.checkpointWhen({ slug: "s", next: 1 }, [], {
				deltasSinceBase: 16,
			} as never),
			true,
		);
		await bot.close();
	});
});
