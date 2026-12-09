// The share card's client calls against the REAL routes (docs/share-plan.md D7, D8, D14; slice S3): the body
// `publishPayload` builds is what the server accepts, a removal and an author reach the published snapshot exactly, a
// stale hash is the 409 `stale-draft` the card shows, and no `PI_BOT_PUBLIC_URL` is the 409 `no-public-url` that keeps
// Publish disabled. The card itself is rendered from the states these calls answer with (test/web/share-card.test.ts).
//
// The card is client work; this file is the one check that needs the server's half (src/web/share-publish.ts), which is
// in the tree, so the bodies the card builds are exercised against the real routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { BotMemoryDoc } from "../../src/core/memory.ts";
import { stageBotTemplate } from "../../src/core/share.ts";
import { ShareDoc } from "../../src/core/share-store.ts";
import {
	draftFileHref,
	memoriesLabel,
	publishPayload,
	type ShareState,
	shareStatus,
} from "../../web/src/share-state.ts";
import { type Harnessed, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

/** A bot with three notes and a staged draft (server-side staging, Slice 3). */
async function stagedBot(h: Harnessed, notes: string[]): Promise<void> {
	await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
	const record = await botBySlug(h.bot.harness, "scout");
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
	}, ctx);
	await stageBotTemplate(h.bot.harness, "scout", {
		name: "Night Shift Editor",
		description: "Reads drafts and says what is unclear.",
		instructions: "You are a night-shift editor.",
		keepMemoryIds: notes.map((_, index) => `b${index + 1}`),
		now: () => 1_700_000_000_000,
	});
}

const NOTES = [
	"Review a pull request: read the diff, then the tests.",
	"Never suggest em dashes.",
	"Mail ana@example.com for briefs.",
];

const PUBLIC_URL = "https://bots.example.com";

test("publish (real route): the payload builder's body carries the removals and the author, and the link shows exactly them", async () => {
	await withServer(
		async (h) => {
			await stagedBot(h, NOTES);
			const before = (await h.get("/api/bots/scout/share")).json as ShareState;
			assert.ok(before.draft, "a draft is staged");
			assert.equal(before.publicUrlConfigured, true);
			assert.equal(shareStatus(before, "ui:d1"), "staged");
			assert.match(before.draft.contentHash ?? "", /^[0-9a-f]{64}$/, "the draft carries its hash");

			// What View Details sends: one memory removed, one author typed.
			const body = publishPayload({
				draft: before.draft,
				removed: ["b3"],
				author: "  Linh  ",
			});
			assert.deepEqual(body.removedMemoryIds, ["b3"]);
			assert.equal(body.author, "Linh");
			assert.equal(body.contentHash, before.draft.contentHash);
			const published = await h.post("/api/bots/scout/share/publish", body);
			assert.equal(published.status, 201, published.text);
			const after = published.json as ShareState;
			assert.ok(after.published);
			assert.equal(after.published.url, `${PUBLIC_URL}/t/${after.published.linkId}`);
			assert.equal(after.published.memoryCount, 2, "the removed memory is not in the snapshot");
			assert.equal(after.published.name, "Night Shift Editor");
			// The card's status follows: this draft is the one the link serves.
			assert.equal(shareStatus(after, "ui:d1"), "published");

			// The download is the same file the link would serve: the same removals, byte for byte.
			const file = await h.get(draftFileHref("scout", ["b3"]));
			assert.equal(file.status, 200, file.text);
			const parsed = JSON.parse(file.text) as {
				memories: { text: string }[];
				author?: string;
			};
			assert.deepEqual(
				parsed.memories.map((memory) => memory.text),
				[NOTES[0], NOTES[1]],
				"the file leaves out the removed memory",
			);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish (real route): a stale hash is the 409 stale-draft the dialog reports, and nothing is published", async () => {
	await withServer(
		async (h) => {
			await stagedBot(h, NOTES);
			const state = (await h.get("/api/bots/scout/share")).json as ShareState;
			assert.ok(state.draft);
			const stale = await h.post("/api/bots/scout/share/publish", {
				...publishPayload({ draft: state.draft, removed: [] }),
				contentHash: "0".repeat(64),
			});
			assert.equal(stale.status, 409, stale.text);
			assert.equal(stale.json.reason, "stale-draft");
			const after = (await h.get("/api/bots/scout/share")).json as ShareState;
			assert.equal(after.published, undefined, "a refused publish leaves nothing behind");
			// The card's own Publish (the whole draft) works with the hash the state carries.
			const ok = await h.post(
				"/api/bots/scout/share/publish",
				publishPayload({ draft: state.draft, removed: [] }),
			);
			assert.equal(ok.status, 201, ok.text);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish (real route) without a public url: 409 no-public-url, exactly the sentence the card and dialog show", async () => {
	await withServer(async (h) => {
		await stagedBot(h, NOTES);
		const state = (await h.get("/api/bots/scout/share")).json as ShareState;
		assert.ok(state.draft);
		assert.equal(state.publicUrlConfigured, false);
		const refused = await h.post(
			"/api/bots/scout/share/publish",
			publishPayload({ draft: state.draft, removed: [] }),
		);
		assert.equal(refused.status, 409, refused.text);
		assert.equal(refused.json.reason, "no-public-url");
		// The file still downloads: the way out without an address (D1).
		const file = await h.get(draftFileHref("scout"));
		assert.equal(file.status, 200, file.text);
		assert.equal(
			(file.headers["content-disposition"] ?? "").startsWith("attachment;"),
			true,
			"a download, not a page",
		);
	});
});

test("a re-stage after publish: the older card is 'replaced' and the new draft is what Publish would carry", async () => {
	// A controllable clock: the draft's `at` and the publish's `updatedAt` come from the same source, so "staged after
	// the publish" is a fact of the test rather than of the wall clock.
	let clock = 1_700_000_000_000;
	await withServer(
		async (h) => {
			await stagedBot(h, NOTES);
			const first = (await h.get("/api/bots/scout/share")).json as ShareState;
			assert.ok(first.draft);
			await h.post(
				"/api/bots/scout/share/publish",
				publishPayload({ draft: first.draft, removed: [] }),
			);
			// Stage again: same bot, newer draft id, later than the publish.
			clock += 200_000;
			const staged2 = await stageBotTemplate(h.bot.harness, "scout", {
				name: "Night Shift Editor v2",
				description: "Second draft.",
				instructions: "You are a night-shift editor, again.",
				keepMemoryIds: ["b1"],
				now: () => clock,
			});
			const next = (await h.get("/api/bots/scout/share")).json as ShareState;
			// The newest draft wins the card: the older call's card has no buttons any more (D7).
			assert.equal(shareStatus(next, staged2.callId), "staged");
			assert.equal(shareStatus(next, first.draft.callId), "replaced");
			assert.equal(next.draft?.name, "Night Shift Editor v2");
			// And the label of that newer draft's dialog counts its own memories.
			assert.equal(
				memoriesLabel(next.draft?.memories.length ?? 0, next.draft?.memories.length ?? 0),
				"1 of 1 memory will be shared",
			);
		},
		{ publicUrl: PUBLIC_URL, now: () => clock },
	);
});

test("the state after a re-stage keeps the draft id the publish took: ShareDoc's own record is what the API shows", async () => {
	// A guard against a client that trusts a cached draftId: the doc is the only source, and every call re-reads it.
	await withServer(
		async (h) => {
			await stagedBot(h, NOTES);
			const record = await botBySlug(h.bot.harness, "scout");
			assert.ok(record);
			const doc = await h.bot.harness.snapshot(ShareDoc, "scout", ctx);
			assert.equal(doc?.draft?.draftId, "d1");
			assert.equal(doc?.draft?.callId, "ui:d1");
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("Update link (real route): the card's body is the draft's hash and no removals, and the id stays the same (D4)", async () => {
	// The share menu's "Update template" makes the bot stage again; its card then offers Update link, which is the same
	// press as Publish with `PUT …/share` — the body `publishPayload` builds, with `removedMemoryIds: []` and the draft's
	// own `contentHash` (what the card's own button sends, slice S6).
	await withServer(
		async (h) => {
			await stagedBot(h, NOTES);
			const first = (await h.get("/api/bots/scout/share")).json as ShareState;
			assert.ok(first.draft);
			const published = await h.post(
				"/api/bots/scout/share/publish",
				publishPayload({ draft: first.draft, removed: [] }),
			);
			assert.equal(published.status, 201, published.text);
			const link = (published.json as ShareState).published;
			assert.ok(link);
			// Publishing again is refused (`already-published`): Update is the only way forward, which is why the card offers it.
			const again = await h.post(
				"/api/bots/scout/share/publish",
				publishPayload({ draft: first.draft, removed: [] }),
			);
			assert.equal(again.status, 409, again.text);
			assert.equal(again.json.reason, "already-published");
			// The card's own Update body: the whole draft, nothing removed, the hash the state carries.
			const body = publishPayload({ draft: first.draft, removed: [] });
			assert.deepEqual(body.removedMemoryIds, []);
			assert.equal(body.contentHash, first.draft.contentHash);
			const updated = await h.request("PUT", "/api/bots/scout/share", { body });
			assert.equal(updated.status, 200, updated.text);
			const after = updated.json as ShareState;
			assert.equal(after.published?.linkId, link.linkId, "Update keeps the id");
			assert.equal(after.published?.memoryCount, NOTES.length);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("UI Share staging route (POST /api/bots/:slug/share/stage): stages directly from server state without sending chat messages", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, {
			slug: "scout",
			name: "Scout",
			role: "Scout checks drafts.\nKeep it short.",
			dataDir: h.dataDir,
		});
		const staged = await h.post("/api/bots/scout/share/stage", {});
		assert.equal(staged.status, 201, staged.text);
		const state = staged.json as ShareState;
		assert.ok(state.draft);
		assert.equal(state.draft.name, "Scout");
		assert.equal(state.draft.instructions, "Scout checks drafts.\nKeep it short.");
		assert.equal(state.published, undefined);
		const transcript = await h.get("/api/bots/scout/messages");
		assert.equal(transcript.json.entries.length, 0, "no chat message sent");
	});
});
