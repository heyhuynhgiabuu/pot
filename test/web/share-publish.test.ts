// Publishing a share (docs/share-plan.md D1, D4, D8, D11, D12, D14, slice S3) behind the real HTTP server: a draft can
// be made public only by an authenticated POST that carries the draft's current hash, and the result is an immutable
// snapshot plus the `pibot.share-links` index entry in one commit. Update replaces the snapshot under the same link id,
// Delete turns the link off (the draft stays, and the next Publish makes a NEW id), every refusal carries the reason the
// card acts on, and the `stage_template` tool still cannot publish anything. The draft download (`draft.json`) is the way
// out when no public address exists, and its bytes are exactly what Publish would have stored.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type BotTemplate, parseTemplate, serializeTemplate } from "../../src/core/bot-template.ts";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { BotMemoryDoc } from "../../src/core/memory.ts";
import { stageBotTemplate } from "../../src/core/share.ts";
import { ShareDoc, ShareLinksDoc } from "../../src/core/share-store.ts";
import type { Harnessed } from "./helpers.ts";
import { tempDir, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

/** The public address every test server here is configured with (D1). */
const PUBLIC_URL = "https://bots.example.com";

/** The harness clock of a test server: a mutable value the Update test moves forward. */
const BASE_CLOCK = 1_800_000_000_000;

const DRAFT = {
	name: "Night Shift Editor",
	description: "Reads drafts and says what is unclear.",
	instructions: "You are a night-shift editor. Answer with the three clearest problems.",
};

const NOTES = [
	"Review a pull request: read the diff, then the tests.",
	"Never suggest em dashes.",
	"Always name the file a problem is in.",
];

/**
 * A bot with `notes` as its stored notes and `keep` staged into a draft by the tool itself (so the draft is what the
 * server copies, never what a test wrote by hand). `taskId` makes each stage its own tool task, as a re-stage would be.
 */
async function stageFor(
	h: Harnessed,
	slug: string,
	notes: string[],
	keep: string[],
	_taskId = 4_242,
): Promise<void> {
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
	}, ctx);
	await stageBotTemplate(h.bot.harness, slug, {
		...DRAFT,
		keepMemoryIds: keep,
		now: () => 1_700_000_000_000,
	});
}

/** A bot named `scout` with every note staged. */
async function botWithDraft(h: Harnessed): Promise<void> {
	await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
	await stageFor(h, "scout", NOTES, ["b1", "b2", "b3"]);
}

/** The body Publish and Update take, from the state the card last read (the hash included, D8). */
function publishBody(
	state: { draft: { draftId: string; contentHash: string } },
	extra: { removedMemoryIds?: string[]; author?: string } = {},
) {
	return {
		draftId: state.draft.draftId,
		removedMemoryIds: extra.removedMemoryIds ?? [],
		contentHash: state.draft.contentHash,
		...(extra.author === undefined ? {} : { author: extra.author }),
	};
}

/** The stored snapshot of bot `slug`, parsed (the text a link serves). */
async function storedSnapshot(h: Harnessed, slug: string): Promise<BotTemplate> {
	const share = await h.bot.harness.snapshot(ShareDoc, slug, ctx);
	assert.ok(share?.published, "a template should be published");
	const parsed = parseTemplate(JSON.parse(share.published.snapshot));
	assert.ok(parsed.ok, "the stored snapshot is a template");
	return parsed.template;
}

/** The `pibot.share-links` index as stored. */
async function links(h: Harnessed): Promise<Record<string, string>> {
	return (await h.bot.harness.snapshot(ShareLinksDoc, ctx)) ?? {};
}

test("publish: 201 with the GET shape, an immutable snapshot of the draft minus removals, and one index entry", async () => {
	let clock = BASE_CLOCK;
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const before = await h.get("/api/bots/scout/share");
			assert.equal(before.status, 200, before.text);
			assert.match(before.json.draft.contentHash, /^[0-9a-f]{64}$/, "a lowercase hex SHA-256");

			clock = BASE_CLOCK + 1_000;
			const reply = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(before.json, { removedMemoryIds: ["b2"] }),
			);
			assert.equal(reply.status, 201, reply.text);
			const published = reply.json.published;
			assert.match(published.linkId, /^[A-Za-z0-9_-]{24}$/, "randomBytes(18) base64url");
			assert.equal(published.url, `${PUBLIC_URL}/t/${published.linkId}`);
			assert.equal(published.publishedAt, BASE_CLOCK + 1_000);
			assert.equal(published.updatedAt, BASE_CLOCK + 1_000);
			assert.equal(published.name, DRAFT.name);
			assert.equal(published.description, DRAFT.description);
			assert.equal(published.memoryCount, 2, "three staged, one removed");
			// The reply is the GET shape (the card re-renders from it, no second fetch).
			assert.equal(reply.json.publicUrlConfigured, true);
			assert.equal(reply.json.draft.draftId, "d1");

			// The snapshot is a template file, and it is the draft minus the removed memory — nothing else changed.
			const template = await storedSnapshot(h, "scout");
			assert.equal(template.name, DRAFT.name);
			assert.equal(template.description, DRAFT.description);
			assert.equal(template.instructions, DRAFT.instructions);
			assert.deepEqual(template.memories, [{ text: NOTES[0] }, { text: NOTES[2] }]);
			assert.equal(
				template.author,
				undefined,
				"D14: no author unless the owner typed one; never filled from memory",
			);
			assert.equal(template.updatedAt, new Date(BASE_CLOCK + 1_000).toISOString());

			// The index maps the link to its bot, and the stored snapshot is the serialized file byte for byte.
			assert.deepEqual(await links(h), { [published.linkId]: "scout" });
			const share = await h.bot.harness.snapshot(ShareDoc, "scout", ctx);
			assert.ok(share?.published);
			assert.equal(share.published.snapshot, serializeTemplate(template));
			// The draft stays: the card still shows what was staged.
			assert.equal(share.draft?.draftId, "d1");
			assert.equal(share.draft?.memories.length, 3);
		},
		{ publicUrl: PUBLIC_URL, now: () => clock },
	);
});

test("publish: the author is stored only when the owner typed one, cleaned to a single line", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const reply = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(state.json, { author: "  Ana \n  Lima  " }),
			);
			assert.equal(reply.status, 201, reply.text);
			assert.equal((await storedSnapshot(h, "scout")).author, "Ana Lima");
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: a blank author is no byline, and an author over 120 characters is a 400", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const tooLong = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(state.json, { author: "a".repeat(121) }),
			);
			assert.equal(tooLong.status, 400, tooLong.text);
			assert.match(tooLong.json.error, /author/);
			const notString = await h.post("/api/bots/scout/share/publish", {
				...publishBody(state.json),
				author: 42,
			});
			assert.equal(notString.status, 400, notString.text);
			assert.equal((await links(h))[""] ?? undefined, undefined, "nothing was published");
			assert.equal(
				await h.bot.harness.snapshot(ShareDoc, "scout", ctx).then((s) => s?.published),
				undefined,
			);

			const blank = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(state.json, { author: "   " }),
			);
			assert.equal(blank.status, 201, blank.text);
			assert.equal((await storedSnapshot(h, "scout")).author, undefined);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: 409 no-public-url without PI_BOT_PUBLIC_URL, and the draft file still downloads", async () => {
	await withServer(async (h) => {
		await botWithDraft(h);
		const state = await h.get("/api/bots/scout/share");
		assert.equal(state.json.publicUrlConfigured, false);
		const reply = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
		assert.equal(reply.status, 409, reply.text);
		assert.equal(reply.json.reason, "no-public-url");
		assert.equal(
			await h.bot.harness.snapshot(ShareDoc, "scout", ctx).then((s) => s?.published),
			undefined,
		);
		assert.deepEqual(await links(h), {}, "no index entry without an address");

		// The fallback (D1): the owner downloads the file and hands it over themselves.
		const file = await h.get("/api/bots/scout/share/draft.json");
		assert.equal(file.status, 200, file.text);
		const parsed = parseTemplate(JSON.parse(file.text));
		assert.ok(parsed.ok);
		assert.deepEqual(
			parsed.template.memories.map((m) => m.text),
			NOTES,
		);
	});
});

test("publish: 409 already-published when a link exists, and a double click yields one link", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const body = publishBody(state.json);
			// Two clicks, in flight together: the read-check-write of the second runs after the first.
			const [first, second] = await Promise.all([
				h.post("/api/bots/scout/share/publish", body),
				h.post("/api/bots/scout/share/publish", body),
			]);
			const codes = [first.status, second.status].sort();
			assert.deepEqual(codes, [201, 409], `${first.text} / ${second.text}`);
			const won = first.status === 201 ? first : second;
			assert.match(won.json.published.linkId, /^[A-Za-z0-9_-]{24}$/);
			const refused = first.status === 409 ? first : second;
			assert.equal(refused.json.reason, "already-published");
			const index = await links(h);
			assert.equal(Object.keys(index).length, 1, "one link, not two");
			const share = await h.bot.harness.snapshot(ShareDoc, "scout", ctx);
			assert.equal(index[share?.published?.linkId ?? ""], "scout");
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: 409 stale-draft for a re-staged draft and for a hash that does not match", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const first = await h.get("/api/bots/scout/share");
			const staleBody = publishBody(first.json);
			// A newer stage replaces the draft (and with it the card that showed the old one).
			await stageFor(h, "scout", NOTES, ["b1"], 4_243);
			const restaged = await h.post("/api/bots/scout/share/publish", staleBody);
			assert.equal(restaged.status, 409, restaged.text);
			assert.equal(restaged.json.reason, "stale-draft");

			const current = await h.get("/api/bots/scout/share");
			assert.equal(current.json.draft.draftId, "d2");
			const wrongHash = await h.post("/api/bots/scout/share/publish", {
				...publishBody(current.json),
				contentHash: "0".repeat(64),
			});
			assert.equal(wrongHash.status, 409, wrongHash.text);
			assert.equal(wrongHash.json.reason, "stale-draft");
			// The same draft, the hash of the earlier stage: still stale (the memory list changed).
			const oldHash = await h.post("/api/bots/scout/share/publish", {
				draftId: current.json.draft.draftId,
				removedMemoryIds: [],
				contentHash: staleBody.contentHash,
			});
			assert.equal(oldHash.status, 409, oldHash.text);
			assert.equal(
				await h.bot.harness.snapshot(ShareDoc, "scout", ctx).then((s) => s?.published),
				undefined,
			);

			const ok = await h.post("/api/bots/scout/share/publish", publishBody(current.json));
			assert.equal(ok.status, 201, ok.text);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: 400 for a removed id the draft does not carry, a missing field, and a refused template", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const unknown = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(state.json, { removedMemoryIds: ["b9"] }),
			);
			assert.equal(unknown.status, 400, unknown.text);
			assert.match(unknown.json.error, /b9/);
			const userFact = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(state.json, { removedMemoryIds: ["u1"] }),
			);
			assert.equal(userFact.status, 400, userFact.text);

			const noHash = await h.post("/api/bots/scout/share/publish", {
				draftId: state.json.draft.draftId,
				removedMemoryIds: [],
			});
			assert.equal(noHash.status, 400, noHash.text);
			const badRemoved = await h.post("/api/bots/scout/share/publish", {
				...publishBody(state.json),
				removedMemoryIds: "b1",
			});
			assert.equal(badRemoved.status, 400, badRemoved.text);
			assert.equal(
				await h.bot.harness.snapshot(ShareDoc, "scout", ctx).then((s) => s?.published),
				undefined,
			);

			// A draft whose template cannot be built is a 400 too, never a 500: here the instructions are emptied
			// after the stage committed (parseTemplate refuses them).
			const record = await botBySlug(h.bot.harness, "scout");
			assert.ok(record);
			await h.bot.harness.commit(async (tx) => {
				const share = await tx.doc(ShareDoc, "scout", "scout");
				if (share.draft) share.draft.instructions = "  ";
			}, ctx);
			const restaged = await h.get("/api/bots/scout/share");
			const refused = await h.post("/api/bots/scout/share/publish", publishBody(restaged.json));
			assert.equal(refused.status, 400, refused.text);
			assert.match(refused.json.error, /instructions/);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: a draft whose template would be over 64 KiB is a 400, never a 500 and never a partial link", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			// 50 memories of 500 CJK characters each is a legal draft (each note is under its own cap) whose template file is
			// over 64 KiB once serialized: parseTemplate's size cap refuses it, so Publish answers 400 and stores nothing.
			await h.bot.harness.commit(async (tx) => {
				const share = await tx.doc(ShareDoc, "scout", "scout");
				if (!share.draft) return;
				share.draft.memories = Array.from({ length: 50 }, (_, index) => ({
					id: `b${index + 1}`,
					text: "漢".repeat(500),
				}));
			}, ctx);
			const state = await h.get("/api/bots/scout/share");
			const reply = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(reply.status, 400, reply.text);
			assert.match(reply.json.error, /65536/);
			assert.equal((await h.bot.harness.snapshot(ShareDoc, "scout", ctx))?.published, undefined);
			assert.deepEqual(await links(h), {});
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("update: keeps the link id, swaps the snapshot, new updatedAt and the original publishedAt", async () => {
	let clock = BASE_CLOCK;
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			const linkId = published.json.published.linkId;

			// A newer stage with one memory left, then Update: same link, new content.
			await stageFor(h, "scout", NOTES, ["b3"], 4_243);
			clock = BASE_CLOCK + 60_000;
			const current = await h.get("/api/bots/scout/share");
			const updated = await h.request("PUT", "/api/bots/scout/share", {
				body: publishBody(current.json, { author: "Ana" }),
			});
			assert.equal(updated.status, 200, updated.text);
			assert.equal(updated.json.published.linkId, linkId, "D4: Update keeps the id");
			assert.equal(updated.json.published.publishedAt, BASE_CLOCK);
			assert.equal(updated.json.published.updatedAt, BASE_CLOCK + 60_000);
			assert.equal(updated.json.published.memoryCount, 1);
			assert.equal(updated.json.published.url, `${PUBLIC_URL}/t/${linkId}`);
			const template = await storedSnapshot(h, "scout");
			assert.deepEqual(template.memories, [{ text: NOTES[2] }]);
			assert.equal(template.author, "Ana");
			assert.equal(template.updatedAt, new Date(BASE_CLOCK + 60_000).toISOString());
			assert.deepEqual(await links(h), { [linkId]: "scout" }, "the index entry is the same one");
		},
		{ publicUrl: PUBLIC_URL, now: () => clock },
	);
});

test("update: 409 not-published without a link, and the same stale-draft check as publish", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const none = await h.request("PUT", "/api/bots/scout/share", {
				body: publishBody(state.json),
			});
			assert.equal(none.status, 409, none.text);
			assert.equal(none.json.reason, "not-published");

			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			await stageFor(h, "scout", NOTES, ["b1"], 4_243);
			const stale = await h.request("PUT", "/api/bots/scout/share", {
				body: publishBody(state.json),
			});
			assert.equal(stale.status, 409, stale.text);
			assert.equal(stale.json.reason, "stale-draft");
			// The snapshot that was live is untouched by a refused Update.
			assert.equal((await storedSnapshot(h, "scout")).memories.length, 3);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("delete: clears published and the index entry, keeps the draft; then 409; publish again makes a NEW id", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			const firstId = published.json.published.linkId;

			const deleted = await h.request("DELETE", "/api/bots/scout/share");
			assert.equal(deleted.status, 200, deleted.text);
			assert.equal(deleted.json.published, undefined);
			assert.equal(
				deleted.json.draft.draftId,
				"d1",
				"the draft stays: the card can publish it again",
			);
			const share = await h.bot.harness.snapshot(ShareDoc, "scout", ctx);
			assert.equal(share?.published, undefined);
			assert.deepEqual(await links(h), {}, "the index entry is gone in the same commit");

			const again = await h.request("DELETE", "/api/bots/scout/share");
			assert.equal(again.status, 409, again.text);
			assert.equal(again.json.reason, "not-published");

			const republished = await h.post(
				"/api/bots/scout/share/publish",
				publishBody(deleted.json as never),
			);
			assert.equal(republished.status, 201, republished.text);
			assert.notEqual(republished.json.published.linkId, firstId, "D4: a new link after a delete");
			assert.deepEqual(await links(h), { [republished.json.published.linkId]: "scout" });
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("draft.json: the exact bytes of serializeTemplate, with ?removed= applied, and 404 without a draft", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
		const empty = await h.get("/api/bots/scout/share/draft.json");
		assert.equal(empty.status, 404, empty.text);
		assert.match(empty.json.error, /not staged/);

		await stageFor(h, "scout", NOTES, ["b1", "b2", "b3"]);
		const file = await h.get("/api/bots/scout/share/draft.json");
		assert.equal(file.status, 200, file.text);
		assert.equal(file.headers["content-type"], "application/json; charset=utf-8");
		assert.equal(file.headers["content-disposition"], 'attachment; filename="scout.bot.json"');
		assert.equal(file.headers["cache-control"], "no-store");
		const state = await h.get("/api/bots/scout/share");
		const expected = serializeTemplate({
			format: "pibot.template",
			version: 1,
			name: state.json.draft.name,
			description: state.json.draft.description,
			instructions: state.json.draft.instructions,
			memories: NOTES.map((text) => ({ text })),
		});
		assert.equal(file.text, expected, "the download is the serializer's own bytes");

		const removed = await h.get("/api/bots/scout/share/draft.json?removed=b1,b3");
		assert.equal(removed.status, 200, removed.text);
		const parsed = parseTemplate(JSON.parse(removed.text));
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.template.memories, [{ text: NOTES[1] }]);

		const unknown = await h.get("/api/bots/scout/share/draft.json?removed=b9");
		assert.equal(unknown.status, 400, unknown.text);
		const junk = await h.get("/api/bots/scout/share/draft.json?removed=%20;%20");
		assert.equal(junk.status, 400, junk.text);
	});
});

test("share writes: 401 without the session cookie, 403 with a foreign Origin or a non-JSON body", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const body = publishBody(state.json);

			for (const [method, path] of [
				["POST", "/api/bots/scout/share/publish"],
				["PUT", "/api/bots/scout/share"],
				["DELETE", "/api/bots/scout/share"],
			] as const) {
				const unsigned = await h.request(method, path, { body, cookie: false });
				assert.equal(unsigned.status, 401, `${method} ${path}: ${unsigned.text}`);
			}
			const unsignedFile = await h.request("GET", "/api/bots/scout/share/draft.json", {
				cookie: false,
			});
			assert.equal(unsignedFile.status, 401, unsignedFile.text);

			const badOrigin = await h.request("POST", "/api/bots/scout/share/publish", {
				body,
				headers: { Origin: "https://evil.example" },
			});
			assert.equal(badOrigin.status, 403, badOrigin.text);
			const noOrigin = await h.request("POST", "/api/bots/scout/share/publish", {
				body,
				proper: false,
			});
			assert.equal(noOrigin.status, 403, noOrigin.text);
			const notJson = await h.request("POST", "/api/bots/scout/share/publish", {
				raw: JSON.stringify(body),
				headers: { "Content-Type": "text/plain" },
			});
			assert.equal(notJson.status, 415, notJson.text);
			assert.equal(
				await h.bot.harness.snapshot(ShareDoc, "scout", ctx).then((s) => s?.published),
				undefined,
			);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: the published fields are the snapshot's, not the draft's, after a re-stage (D4)", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			// A newer draft with one memory and another name: the live link must not follow it.
			await stageFor(h, "scout", NOTES, ["b3"], 4_243);
			const record = await botBySlug(h.bot.harness, "scout");
			assert.ok(record);
			await h.bot.harness.commit(async (tx) => {
				const share = await tx.doc(ShareDoc, "scout", "scout");
				if (share.draft) share.draft.name = "A newer draft";
			}, ctx);
			const after = await h.get("/api/bots/scout/share");
			assert.equal(after.status, 200, after.text);
			assert.equal(after.json.draft.name, "A newer draft");
			assert.equal(after.json.published.name, DRAFT.name, "the link serves the published snapshot");
			assert.equal(after.json.published.description, DRAFT.description);
			assert.equal(after.json.published.memoryCount, NOTES.length);
			assert.equal(after.json.published.linkId, published.json.published.linkId);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish: a link published with an address shows no url once the address is gone, and stays published", async () => {
	const dataDir = tempDir();
	let linkId = "";
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			linkId = published.json.published.linkId;
		},
		{ dataDir, publicUrl: PUBLIC_URL },
	);
	// Restarted without PI_BOT_PUBLIC_URL: the link id and snapshot are still there, but there is no address to copy.
	await withServer(
		async (h) => {
			const state = await h.get("/api/bots/scout/share");
			assert.equal(state.status, 200, state.text);
			assert.equal(state.json.publicUrlConfigured, false);
			assert.equal(state.json.published.linkId, linkId);
			assert.equal(state.json.published.url, undefined, "no address, no url to copy");
			assert.equal("url" in state.json.published, false);
			assert.equal(state.json.published.memoryCount, NOTES.length);
		},
		{ dataDir },
	);
});

test("publish: a published link and its index entry survive a restart of the server", async () => {
	const dataDir = tempDir();
	let linkId = "";
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			linkId = published.json.published.linkId;
		},
		{ dataDir, publicUrl: PUBLIC_URL },
	);
	await withServer(
		async (h) => {
			const state = await h.get("/api/bots/scout/share");
			assert.equal(state.status, 200, state.text);
			assert.equal(state.json.published.linkId, linkId);
			assert.equal(state.json.published.url, `${PUBLIC_URL}/t/${linkId}`);
			assert.equal(state.json.published.memoryCount, NOTES.length);
			assert.deepEqual(await links(h), { [linkId]: "scout" });
			// And the Update path still finds it after the restart.
			const updated = await h.request("PUT", "/api/bots/scout/share", {
				body: publishBody(state.json, { removedMemoryIds: ["b1"] }),
			});
			assert.equal(updated.status, 200, updated.text);
			assert.equal(updated.json.published.linkId, linkId);
			assert.equal(updated.json.published.memoryCount, NOTES.length - 1);
		},
		{ dataDir, publicUrl: PUBLIC_URL },
	);
});

test("deleting the bot revokes its published link and drops the index entry (D4)", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			const linkId = published.json.published.linkId;
			assert.deepEqual(await links(h), { [linkId]: "scout" });

			const removed = await h.request("DELETE", "/api/bots/scout", { body: {} });
			assert.equal(removed.status, 200, removed.text);
			assert.deepEqual(await links(h), {}, "the link went with the bot, in one commit");
			// And a new bot with the same address starts with nothing staged or published.
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			const fresh = await h.get("/api/bots/scout/share");
			assert.equal(fresh.status, 200, fresh.text);
			assert.deepEqual(fresh.json, { publicUrlConfigured: true, warnings: [] });
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("staging alone never makes a template public: stage route writes only draft and publish needs the cookie", async () => {
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			const staged = await h.post("/api/bots/scout/share/stage", {});
			assert.equal(staged.status, 201, staged.text);
			const afterStage = await h.bot.harness.snapshot(ShareDoc, "scout", ctx);
			assert.ok(afterStage?.draft);
			assert.equal(afterStage?.published, undefined);
			assert.deepEqual(await links(h), {});
			// Dropping the session from an otherwise perfect publish request is refused, and the doc stays as it was.
			const state = await h.get("/api/bots/scout/share");
			const unsigned = await h.request("POST", "/api/bots/scout/share/publish", {
				body: publishBody(state.json),
				cookie: false,
			});
			assert.equal(unsigned.status, 401);
			assert.equal((await h.bot.harness.snapshot(ShareDoc, "scout", ctx))?.published, undefined);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("publish and draft.json strip secret-looking memories even if present in a legacy ShareDraft", async () => {
	await withServer(
		async (h) => {
			await botWithDraft(h);
			const secretNote = "API key is sk-proj-1234567890abcdefghijklmnop";
			await h.bot.harness.commit(async (tx) => {
				const share = await tx.doc(ShareDoc, "scout", "scout");
				if (share.draft) {
					share.draft.memories.push({ id: "b99", text: secretNote });
				}
			}, ctx);

			const file = await h.get("/api/bots/scout/share/draft.json");
			assert.equal(file.status, 200, file.text);
			assert.equal(file.text.includes("sk-proj-"), false, "draft.json must strip secret memories");
			const fileParsed = parseTemplate(JSON.parse(file.text));
			assert.ok(fileParsed.ok);
			assert.deepEqual(
				fileParsed.template.memories.map((m) => m.text),
				NOTES,
			);

			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", publishBody(state.json));
			assert.equal(published.status, 201, published.text);
			const snapshot = await storedSnapshot(h, "scout");
			assert.deepEqual(
				snapshot.memories.map((m) => m.text),
				NOTES,
			);
			assert.equal(
				JSON.stringify(snapshot).includes("sk-proj-"),
				false,
				"published snapshot must strip secret memories",
			);
		},
		{ publicUrl: PUBLIC_URL },
	);
});
