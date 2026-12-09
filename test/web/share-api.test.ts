// `GET /api/bots/:slug/share` (docs/share-plan.md D6/D7/D10, slice S2) behind the real HTTP server: the draft comes from
// server state only, the "might be personal" lint reports every kind with a sample, `publicUrlConfigured` follows
// `PI_BOT_PUBLIC_URL` (no listener: that is slice S4), an unknown bot is 404 and a missing session 401. The draft is still
// there after a restart of the server over the same data dir.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { serializeTemplate } from "../../src/core/bot-template.ts";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { BotMemoryDoc, UserMemoryDoc } from "../../src/core/memory.ts";
import { stageBotTemplate } from "../../src/core/share.ts";
import { ShareDoc } from "../../src/core/share-store.ts";
import { publicBaseUrl } from "../../src/web/config.ts";
import { type Harnessed, tempDir, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

const DRAFT = {
	name: "Night Shift Editor",
	description: "Reads drafts and says what is unclear.",
	instructions: "You are a night-shift editor. Answer with the three clearest problems.",
};

/**
 * A bot with two notes, one of them personal (an e-mail, a handle and a path), a user fact the draft quotes, and the
 * draft the server staged — all written straight into the docs, the way the memory tool and `stage_template` do.
 */
async function stageFor(
	h: Harnessed,
	slug: string,
	notes: string[],
	keep: string[],
	facts: string[] = [],
) {
	const record = await botBySlug(h.bot.harness, slug);
	assert.ok(record);
	await h.bot.harness.commit(async (tx) => {
		const memory = await tx.doc(BotMemoryDoc, record.conversationId);
		memory.notes = notes.map((text, index) => ({
			id: `b${index + 1}`,
			text,
			at: 1_700_000_000_000 + index,
			task: 0,
		}));
		memory.next = notes.length + 1;
		if (facts.length === 0) return;
		const user = await tx.doc(UserMemoryDoc);
		user.notes = facts.map((text, index) => ({
			id: `u${index + 1}`,
			text,
			at: 1_700_000_000_000 + index,
			task: 0,
		}));
		user.next = facts.length + 1;
	}, ctx);
	return stageBotTemplate(h.bot.harness, slug, {
		...DRAFT,
		keepMemoryIds: keep,
		now: () => 1_700_000_000_000,
	});
}

const CLEAN_NOTES = [
	"Review a pull request: read the diff, then the tests.",
	"Never suggest em dashes.",
];

/** The note the lint has something to say about: every kind but a phone number and a user fact. */
const PERSONAL_NOTE =
	"Mail ana@example.com and read /Users/ana/brief.md; ask @ana_boss, account 123456789.";

test("GET share: 200 with the staged draft from server state, the lint warnings and no published template", async () => {
	await withServer(async (h) => {
		const { conversation } = await createBot(h.bot.harness, {
			slug: "scout",
			role: "Scout.",
			dataDir: h.dataDir,
		});
		void conversation;
		await stageFor(h, "scout", [...CLEAN_NOTES, PERSONAL_NOTE], ["b1", "b2", "b3"]);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		assert.equal(reply.json.publicUrlConfigured, false, "no PI_BOT_PUBLIC_URL in the test server");
		assert.equal(reply.json.published, undefined, "nothing is published: the tool cannot publish");
		const draft = reply.json.draft;
		assert.ok(draft);
		assert.equal(draft.draftId, "d1");
		assert.equal(draft.callId, "ui:d1");
		assert.equal(draft.at, 1_700_000_000_000);
		assert.equal(draft.name, DRAFT.name);
		assert.equal(draft.description, DRAFT.description);
		assert.equal(draft.instructions, DRAFT.instructions);
		assert.equal(draft.leftOut, 0, "every note was kept");
		assert.equal(draft.task, undefined, "the tool task id is not exposed");
		// The memory text is the notes' text, as stored (the card shows what was staged, never model prose).
		assert.deepEqual(draft.memories, [
			{ id: "b1", text: CLEAN_NOTES[0] },
			{ id: "b2", text: CLEAN_NOTES[1] },
			{ id: "b3", text: PERSONAL_NOTE },
		]);
		const kinds = new Set(
			(reply.json.warnings as { kind: string; sample: string }[]).map((w) => w.kind),
		);
		assert.deepEqual([...kinds].sort(), ["digits", "email", "handle", "path"]);
		for (const warning of reply.json.warnings) assert.ok(warning.sample.length > 0);
		// Every warning names the note it came from.
		for (const warning of reply.json.warnings) assert.equal(warning.memoryId, "b3");
	});
});

test("GET share: each kind of 'might be personal' text is reported, from a memory or from the instructions", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		const notes = [
			"Send the brief to ana@example.com first.",
			"Her number is +84 90 123 4567.",
			"The dashboard lives at https://acme.example/dash.",
			"Read /workspace/notes/brief.md before answering.",
			"Quote account 1234567890 on the invoice.",
			"The tactic: ask Ana works at Acme Corp before planning.",
		];
		// The role carries the handle; every note above carries one other kind.
		await stageFor(
			h,
			"scout",
			notes,
			notes.map((_, index) => `b${index + 1}`),
			["Ana works at Acme Corp as a designer"],
		);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		const warnings = reply.json.warnings as {
			kind: string;
			sample: string;
			memoryId?: string;
			field?: string;
		}[];
		const byKind = new Map(warnings.map((warning) => [warning.kind, warning]));
		assert.deepEqual([...byKind.keys()].sort(), [
			"digits",
			"email",
			"fact",
			"path",
			"phone",
			"url",
		]);
		assert.equal(byKind.get("email")?.memoryId, "b1");
		assert.equal(byKind.get("email")?.sample, "ana@example.com");
		assert.equal(byKind.get("phone")?.memoryId, "b2");
		assert.equal(byKind.get("url")?.memoryId, "b3");
		assert.equal(byKind.get("path")?.memoryId, "b4");
		assert.equal(byKind.get("digits")?.memoryId, "b5");
		assert.equal(byKind.get("fact")?.memoryId, "b6");
		// The `handle` kind needs an @handle; the instructions test below covers it.
	});
});

test("GET share: an @handle in the instructions is a warning about the field, not a memory", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		await stageFor(h, "scout", CLEAN_NOTES, ["b1"]);
		// The tool's own text is fixed, so the handle goes in through the stored doc (a stage the model could have made).
		const record = await botBySlug(h.bot.harness, "scout");
		assert.ok(record);
		await h.bot.harness.commit(async (tx) => {
			const share = await tx.doc(ShareDoc, "scout", "scout");
			if (share.draft) share.draft.instructions = "You are careful. Ask @ana_boss when unsure.";
		}, ctx);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		const handle = (reply.json.warnings as { kind: string; field?: string }[]).find(
			(warning) => warning.kind === "handle",
		);
		assert.ok(handle, JSON.stringify(reply.json.warnings));
		assert.equal(handle.field, "instructions");
		assert.equal((handle as { memoryId?: string }).memoryId, undefined);
	});
});

test("GET share: a name or description that might be personal is warned about, and never blocks", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		await stageFor(h, "scout", CLEAN_NOTES, ["b1"]);
		// The name and the description sit on the card and in the published file, so they are linted like a memory.
		const record = await botBySlug(h.bot.harness, "scout");
		assert.ok(record);
		await h.bot.harness.commit(async (tx) => {
			const share = await tx.doc(ShareDoc, "scout", "scout");
			if (!share.draft) return;
			share.draft.name = "Scout for Ana";
			share.draft.description = "Write to ana@example.com for briefs.";
		}, ctx);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		const warnings = reply.json.warnings as {
			kind: string;
			sample: string;
			field?: string;
			memoryId?: string;
		}[];
		assert.deepEqual(
			warnings.map((warning) => [warning.field, warning.kind, warning.sample]),
			[["description", "email", "ana@example.com"]],
			"the e-mail in the description is the only warning here",
		);
		// A warning is advice: the draft is unchanged and still serves as the card's state.
		assert.equal(reply.json.draft.description, "Write to ana@example.com for briefs.");
	});
});

test("GET share: a note that quotes a pibot.user fact is warned about, and warnings never block", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		await stageFor(
			h,
			"scout",
			["The tactic: ask Ana works at Acme Corp before planning the week."],
			["b1"],
			["Ana works at Acme Corp as a designer"],
		);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		const fact = (
			reply.json.warnings as { kind: string; sample: string; memoryId?: string }[]
		).find((warning) => warning.kind === "fact");
		assert.ok(fact, JSON.stringify(reply.json.warnings));
		assert.equal(fact.memoryId, "b1");
		assert.match(fact.sample, /^Ana works at Acme Co/);
		// The draft is still there, unchanged: a warning is advice, not a refusal.
		assert.equal(
			reply.json.draft.memories[0].text,
			"The tactic: ask Ana works at Acme Corp before planning the week.",
		);
	});
});

test("GET share: an empty shape before anything is staged; 404 for an unknown bot; 401 without a session", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		const empty = await h.get("/api/bots/scout/share");
		assert.equal(empty.status, 200, empty.text);
		assert.deepEqual(empty.json, {
			publicUrlConfigured: false,
			warnings: [],
		});

		const unknown = await h.get("/api/bots/ghost/share");
		assert.equal(unknown.status, 404);
		assert.match(unknown.json.error, /unknown bot/);

		const unsigned = await h.get("/api/bots/scout/share");
		assert.equal(unsigned.status, 200, "signed in");
		const signedOut = await h.request("GET", "/api/bots/scout/share", { cookie: false });
		assert.equal(signedOut.status, 401, signedOut.text);
	});
});

test("GET share: publicUrlConfigured follows PI_BOT_PUBLIC_URL, which must be a usable http(s) address", async () => {
	// The parsing in one place (src/web/config.ts): no listener, only the address links would be built on (D1).
	assert.equal(publicBaseUrl({}), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "   " }), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "not a url" }), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "ftp://bots.example.com" }), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "/t/only-a-path" }), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "https://bots.example.com/?x=1" }), undefined);
	assert.equal(publicBaseUrl({ PI_BOT_PUBLIC_URL: "https://bots.example.com/#t=abc" }), undefined);
	assert.equal(
		publicBaseUrl({ PI_BOT_PUBLIC_URL: "https://bots.example.com/" }),
		"https://bots.example.com",
	);
	assert.equal(
		publicBaseUrl({ PI_BOT_PUBLIC_URL: "  https://bots.example.com/pi/  " }),
		"https://bots.example.com/pi",
	);
	assert.equal(
		publicBaseUrl({ PI_BOT_PUBLIC_URL: "http://127.0.0.1:8790" }),
		"http://127.0.0.1:8790",
	);
});

test("GET share: with PI_BOT_PUBLIC_URL set the route says Publish has an address; nothing else changes", async () => {
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			await stageFor(h, "scout", CLEAN_NOTES, ["b1", "b2"]);
			const reply = await h.get("/api/bots/scout/share");
			assert.equal(reply.status, 200, reply.text);
			assert.equal(reply.json.publicUrlConfigured, true);
			// An address is not a link: no linkId until the user publishes (S3), and the tool cannot make one.
			assert.equal(reply.json.published, undefined);
			assert.deepEqual(reply.json.warnings, []);
		},
		{ publicUrl: "https://bots.example.com" },
	);
});

test("GET share: draft.contentHash is the SHA-256 of the full draft as a template, no removals and no author", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		await stageFor(h, "scout", CLEAN_NOTES, ["b1", "b2"]);
		const reply = await h.get("/api/bots/scout/share");
		assert.equal(reply.status, 200, reply.text);
		const draft = reply.json.draft;
		// Recomputed here the way the contract states it: the FULL draft as a template (every memory, no author), serialized
		// with the same serializer a downloaded file uses, SHA-256 in lowercase hex.
		const expected = createHash("sha256")
			.update(
				serializeTemplate({
					format: "pibot.template",
					version: 1,
					name: draft.name,
					description: draft.description,
					instructions: draft.instructions,
					memories: CLEAN_NOTES.map((text) => ({ text })),
				}),
				"utf8",
			)
			.digest("hex");
		assert.equal(draft.contentHash, expected);
		assert.equal(draft.author, undefined, "a draft carries no author (D14)");
	});
});

test("GET share: the draft survives a restart of the server over the same data dir", async () => {
	const dataDir = tempDir();
	// A fixed request id per data dir: no model call is made here, and the draft is written straight into the doc.
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			await stageFor(h, "scout", CLEAN_NOTES, ["b1"]);
			const first = await h.get("/api/bots/scout/share");
			assert.equal(first.status, 200, first.text);
			assert.equal(first.json.draft.memories.length, 1);
		},
		{ dataDir },
	);
	await withServer(
		async (h) => {
			const again = await h.get("/api/bots/scout/share");
			assert.equal(again.status, 200, again.text);
			assert.equal(again.json.draft.draftId, "d1");
			assert.equal(again.json.draft.at, 1_700_000_000_000);
			assert.deepEqual(
				again.json.draft.memories.map((memory: { text: string }) => memory.text),
				[CLEAN_NOTES[0]],
				"the staged text is what was stored, after a restart",
			);
			// And the next stage continues the counter.
			await stageFor(h, "scout", CLEAN_NOTES, ["b2"], []);
			const next = await h.get("/api/bots/scout/share");
			assert.equal(next.json.draft.draftId, "d2");
		},
		{ dataDir },
	);
});
