// The Needs you inbox route (src/web/needs-you-api.ts, issue 29): every pending ask of every bot — approval cards of every
// origin (chat, room) plus needs-you jobs — oldest first. A real server over the faux bot; cards are raised the way the
// launcher raises them (a line in blocked.jsonl, then a bash call), as in approvals-api.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { addApproval } from "../../src/core/approval-store.ts";
import { APPROVAL_TTL_MS } from "../../src/core/approvals.ts";
import { createBot, ensureRoomConversation } from "../../src/core/bots.ts";
import { SnoozesDoc } from "../../src/core/snooze-store.ts";
import { egressDirFor } from "../../src/sandbox/egress.ts";
import { mergeNeedsYou } from "../../src/web/needs-you-api.ts";
import { type Harnessed, tempDir, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

class Clock {
	t = Date.UTC(2026, 10, 22, 9, 0);
	now = () => this.t;
}

function script(): FauxResponseStep[] {
	return [
		fauxAssistantMessage([fauxToolCall("bash", { command: "curl -X POST http://site.test/x" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("waiting for your OK"),
		...Array.from({ length: 12 }, () => fauxAssistantMessage("done")),
	];
}

function logAttempts(dataDir: string, slug: string, paths: string[], at: number) {
	const dir = egressDirFor(dataDir, slug);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const lines = paths.map((p) =>
		JSON.stringify({ at, method: "POST", host: "site.test", path: p }),
	);
	writeFileSync(path.join(dir, "blocked.jsonl"), `${lines.join("\n")}\n`, { mode: 0o600 });
}

async function raise(
	h: Harnessed,
	clock: Clock,
	conversation: Conversation,
	slug: string,
	p = "/x",
) {
	logAttempts(h.dataDir, slug, [p], clock.now());
	h.bot.faux.setResponses(script());
	await (await conversation.submit({ type: "input", content: "post it" }, ctx)).wait(ctx);
	await conversation.waitForIdle(ctx);
}

test("GET /api/needs-you: pending cards of every bot and origin, oldest first; decided and expired drop out", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const { conversation: beta } = await createBot(h.bot.harness, { slug: "beta", role: "B." });
			const roomId = await h.bot.harness.commit(
				(tx) => ensureRoomConversation(tx, "alpha", "r1"),
				ctx,
			);
			assert.ok(roomId !== undefined);
			const room = await h.bot.harness.conversation(roomId, ctx);
			assert.ok(room);
			await raise(h, clock, alpha, "alpha", "/chat");
			clock.t += 1_000;
			await raise(h, clock, beta, "beta", "/beta");
			clock.t += 1_000;
			await raise(h, clock, room, "alpha", "/room");

			const list = await h.get("/api/needs-you");
			assert.equal(list.status, 200);
			const items = list.json.items as Record<string, unknown>[];
			assert.deepEqual(
				items.map(
					(i) =>
						`${i.kind} ${(i.approval as Record<string, unknown>)?.bot} ${(i.approval as Record<string, unknown>)?.pathPreview}`,
				),
				["approval alpha /chat", "approval beta /beta", "approval alpha /room"],
			);
			const first = items[0] as { at: number; approval: Record<string, unknown> };
			assert.equal(first.at, clock.now() - 2_000, "oldest first, `at` is when the card was raised");
			assert.equal(first.approval.bot, "alpha");
			assert.equal((items[2] as { room?: boolean }).room, true, "a room card is flagged");

			// Owner-only like every API route: no cookie, no list.
			assert.equal((await h.request("GET", "/api/needs-you", { cookie: false })).status, 401);

			// Decided cards and expired ones drop out; the room card's TTL runs out on read.
			await h.post("/api/bots/beta/approvals/a1", {
				conversation: Number(beta.id),
				decision: "deny",
			});
			clock.t += APPROVAL_TTL_MS + 1;
			const later = await h.get("/api/needs-you");
			assert.deepEqual(
				(later.json.items as { approval: { pathPreview: string } }[]).map(
					(i) => i.approval.pathPreview,
				),
				["/chat"],
			);
		},
		{ now: clock.now },
	);
});

test("mergeNeedsYou: job ids are per bot — one bot's card never hides another bot's needs-you job of the same id", () => {
	const paused = (bot: string) => ({
		bot,
		id: "j1",
		title: `${bot} tidy`,
		createdAt: 1,
		startedAt: 2,
	});
	const card = (bot: string) => ({
		approval: {
			id: `c-${bot}`,
			bot,
			conversation: 1,
			origin: "chat" as const,
			kind: "egress" as const,
			method: "POST",
			host: "site.test",
			pathPreview: "/x",
			status: "pending" as const,
			decidedBy: "",
			decidedAt: null,
			createdAt: 5_000,
			expiresAt: null,
			jobId: "j1",
			jobTitle: `${bot} tidy`,
		},
	});
	const jobs = (items: ReturnType<typeof mergeNeedsYou>) =>
		items.flatMap((i) => (i.kind === "job" ? [i.job.bot] : []));
	// No card anywhere: both bots' j1 jobs are listed.
	assert.deepEqual(jobs(mergeNeedsYou([], [paused("alpha"), paused("beta")])), ["alpha", "beta"]);
	// Beta's card answers beta's j1 only; alpha's j1 job stays (the bug keyed the dedupe by the bare job id).
	assert.deepEqual(jobs(mergeNeedsYou([card("beta")], [paused("alpha"), paused("beta")])), [
		"alpha",
	]);
});

test("GET /api/needs-you lists routine, bot and job cards with their origin; oldest first", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const base = {
				bot: "alpha",
				kind: "egress" as const,
				host: "site.test",
				method: "POST",
				argsHash: "",
				expiresAt: 0,
				at: clock.now(),
				task: 1,
				callId: "c1",
			};
			await h.bot.harness.commit(async (tx) => {
				await addApproval(tx, alpha.id, {
					...base,
					origin: "routine",
					pathPreview: "/routine",
					at: 1_000,
				});
				await addApproval(tx, alpha.id, { ...base, origin: "bot", pathPreview: "/bot", at: 2_000 });
				await addApproval(tx, alpha.id, {
					...base,
					origin: "bot",
					pathPreview: "/job",
					jobId: "j9",
					at: 3_000,
				});
			}, ctx);
			const list = await h.get("/api/needs-you");
			assert.equal(list.status, 200);
			const items = list.json.items as {
				approval: { origin: string; pathPreview: string; jobId?: string };
			}[];
			assert.deepEqual(
				items.map((i) => `${i.approval.origin} ${i.approval.pathPreview}`),
				["routine /routine", "bot /bot", "bot /job"],
			);
			assert.equal(items[2].approval.jobId, "j9", "the job's card carries its job");
		},
		{ now: clock.now },
	);
});

test("two tabs deciding the same card: one decision, one audit entry; an undecided card writes no grant and stays pending", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, alpha, "alpha", "/x");

			// Before any decision: the ask is in the inbox, and no decision is recorded anywhere (no grant, nothing ran).
			const inbox = await h.get("/api/needs-you");
			assert.equal((inbox.json.items as unknown[]).length, 1);
			const pending = await h.get("/api/bots/alpha/approvals");
			const pendingEntries = pending.json.approvals as { status: string; decidedBy: string }[];
			assert.equal(pendingEntries.length, 1, "the log lists the card itself");
			assert.equal(pendingEntries[0].status, "pending");
			assert.equal(pendingEntries[0].decidedBy, "", "an undecided card has no decision on record");

			// Two tabs decide the same card (the inbox and the card share this one endpoint, so the audit record is the
			// same record): the second decide is idempotent — same entry, same decidedAt, no second grant.
			const body = { conversation: Number(alpha.id), decision: "allow" };
			const first = await h.post("/api/bots/alpha/approvals/a1", body);
			assert.equal(first.status, 200);
			// The response IS the card as recorded: the inbox shows it when it differs from what was clicked (M3).
			assert.equal((first.json as { status: string }).status, "allowed");
			const afterFirst = await h.get("/api/bots/alpha/approvals");
			const decidedAt = (afterFirst.json.approvals as { decidedAt: number }[])[0].decidedAt;
			// Time passes between the tabs: a rewritten decidedAt would now be visible.
			clock.t += 1_000;
			const second = await h.post("/api/bots/alpha/approvals/a1", body);
			assert.equal(second.status, 200, "the other tab's decide succeeds too");
			assert.equal((second.json as { status: string }).status, "allowed");
			// A late Deny from yet another tab changes nothing: the response still says what the card holds.
			const lateDeny = await h.post("/api/bots/alpha/approvals/a1", { ...body, decision: "deny" });
			assert.equal(lateDeny.status, 200);
			assert.equal(
				(lateDeny.json as { status: string }).status,
				"allowed",
				"the first decision stands, and the response says so",
			);
			const log = await h.get("/api/bots/alpha/approvals");
			const entries = log.json.approvals as {
				id: string;
				status: string;
				decidedBy: string;
				decidedAt: number;
			}[];
			assert.equal(entries.length, 1, "one record for one card, however many tabs decide");
			assert.equal(entries[0].id, "a1");
			assert.equal(entries[0].status, "allowed");
			assert.equal(entries[0].decidedBy, "user");
			assert.equal(entries[0].decidedAt, decidedAt, "the second decide changes nothing");
			// The ask has left the inbox.
			const after = await h.get("/api/needs-you");
			assert.equal((after.json.items as unknown[]).length, 0);
		},
		{ now: clock.now },
	);
});

test("GET /api/needs-you refuses a foreign Host (403); deciding with a wrong slug is 404", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, alpha, "alpha", "/x");
			const foreign = await h.request("GET", "/api/needs-you", {
				headers: { Host: "evil.example" },
			});
			assert.equal(foreign.status, 403, "unlisted Host names are refused on every route");
			const wrongSlug = await h.post("/api/bots/ghost/approvals/a1", {
				conversation: Number(alpha.id),
				decision: "allow",
			});
			assert.equal(wrongSlug.status, 404);
		},
		{ now: clock.now },
	);
});

test("snooze hides a pending item until its time or an unsnooze, never decides it, and survives a restart", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	try {
		let key = "";
		let until = 0;
		await withServer(
			async (h) => {
				const { conversation: alpha } = await createBot(h.bot.harness, {
					slug: "alpha",
					role: "A.",
				});
				await raise(h, clock, alpha, "alpha", "/chat");
				const list = await h.get("/api/needs-you");
				const item = (list.json.items as { approval: { id: string; conversation: number } }[])[0];
				key = `approval:alpha:${item.approval.conversation}:${item.approval.id}`;
				until = clock.now() + 3_600_000;

				assert.equal((await h.post("/api/needs-you/snooze", { key, until })).status, 200);
				let again = await h.get("/api/needs-you");
				assert.equal(
					(again.json.items as unknown[]).length,
					0,
					"snoozed rows leave the pending list",
				);
				const snoozed = again.json.snoozed as {
					until: number | null;
					item: { approval: { id: string } };
				}[];
				assert.equal(snoozed.length, 1);
				assert.equal(snoozed[0].until, until);
				assert.equal(snoozed[0].item.approval.id, item.approval.id);
				// Snoozing never decides: the card is still pending and still carries no decision.
				const log = await h.get("/api/bots/alpha/approvals");
				const card = (log.json.approvals as { status: string; decidedAt: number | null }[])[0];
				assert.equal(card.status, "pending");
				assert.equal(card.decidedAt, null);

				// The time passes: the row is back without anyone touching it.
				clock.t += 3_600_001;
				again = await h.get("/api/needs-you");
				assert.equal((again.json.items as unknown[]).length, 1, "a passed snooze returns the row");
				assert.equal((again.json.snoozed as unknown[]).length, 0);

				// until: null snoozes until the owner unsnoozes; unsnooze brings the row back at once.
				await h.post("/api/needs-you/snooze", { key, until: null });
				again = await h.get("/api/needs-you");
				assert.equal((again.json.items as unknown[]).length, 0);
				assert.equal((again.json.snoozed as { until: number | null }[])[0].until, null);
				await h.post("/api/needs-you/unsnooze", { key });
				again = await h.get("/api/needs-you");
				assert.equal((again.json.items as unknown[]).length, 1);

				// Leave one snooze active for the restart below.
				await h.post("/api/needs-you/snooze", { key, until: clock.now() + 3_600_000 });
			},
			{ dataDir, now: clock.now },
		);
		await withServer(
			async (h) => {
				let list = await h.get("/api/needs-you");
				assert.equal((list.json.items as unknown[]).length, 0, "the snooze survived the restart");
				assert.equal((list.json.snoozed as { until: number | null }[])[0].until, until + 3_600_001);
				clock.t += 3_600_001;
				list = await h.get("/api/needs-you");
				assert.equal(
					(list.json.items as unknown[]).length,
					1,
					"and its time still brings the row back",
				);
			},
			{ dataDir, now: clock.now },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("snooze API: malformed key/until 400, unknown bot, another bot's key and a decided card 404, foreign Host 403", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await createBot(h.bot.harness, { slug: "beta", role: "B." });
			await raise(h, clock, alpha, "alpha", "/chat");
			const list = await h.get("/api/needs-you");
			const item = (list.json.items as { approval: { id: string; conversation: number } }[])[0]
				.approval;
			const key = `approval:alpha:${item.conversation}:${item.id}`;

			assert.equal(
				(await h.post("/api/needs-you/snooze", { key: "nonsense", until: null })).status,
				400,
			);
			assert.equal((await h.post("/api/needs-you/snooze", { key, until: "soon" })).status, 400);
			assert.equal((await h.post("/api/needs-you/snooze", { key, until: 1.5 })).status, 400);
			assert.equal(
				(await h.post("/api/needs-you/unsnooze", { key: "nonsense" })).status,
				400,
				"unsnooze validates its key too",
			);
			assert.equal(
				(await h.post("/api/needs-you/snooze", { key: key.replace("alpha", "ghost"), until: null }))
					.status,
				404,
				"an unknown bot is 404",
			);
			assert.equal(
				(
					await h.post("/api/needs-you/snooze", {
						key: key.replace("approval:alpha", "approval:beta"),
						until: null,
					})
				).status,
				404,
				"another bot's key names nothing of its own: 404",
			);
			const foreign = await h.request("POST", "/api/needs-you/snooze", {
				headers: { Host: "evil.example" },
				body: { key, until: null },
			});
			assert.equal(foreign.status, 403, "unlisted Host names are refused on every route");

			// A decided card is no longer an inbox row: snoozing it is 404.
			await h.post(`/api/bots/alpha/approvals/${item.id}`, {
				conversation: item.conversation,
				decision: "deny",
			});
			assert.equal((await h.post("/api/needs-you/snooze", { key, until: null })).status, 404);
		},
		{ now: clock.now },
	);
});

test("GET /api/needs-you carries resolved cards: a decision shows status and who, an expired card its expiry", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, alpha, "alpha", "/chat");
			let list = await h.get("/api/needs-you");
			assert.equal((list.json.items as unknown[]).length, 1);
			assert.equal((list.json.resolved as unknown[]).length, 0, "a pending card is not resolved");

			const item = (list.json.items as { approval: { id: string; conversation: number } }[])[0]
				.approval;
			await h.post(`/api/bots/alpha/approvals/${item.id}`, {
				conversation: item.conversation,
				decision: "deny",
			});
			// A routine card already past its TTL expires on read.
			await h.bot.harness.commit(async (tx) => {
				await addApproval(tx, alpha.id, {
					bot: "alpha",
					origin: "routine",
					kind: "egress",
					host: "site.test",
					method: "POST",
					pathPreview: "/old",
					argsHash: "",
					expiresAt: clock.now(),
					at: clock.now() - 100,
					task: 1,
					callId: "c2",
				});
			}, ctx);
			const raisedAt = clock.now();
			// The card lapses on one day and is first READ the next: its expiry, not the read, is when it resolved.
			clock.t += 86_400_000;

			list = await h.get("/api/needs-you");
			assert.equal((list.json.items as unknown[]).length, 0);
			const resolved = list.json.resolved as {
				at: number;
				approval: { status: string; decidedBy: string; decidedAt: number | null; origin: string };
			}[];
			assert.equal(resolved.length, 2);
			const denied = resolved.find((row) => row.approval.status === "denied");
			assert.ok(denied, "the denied card is in the resolved group");
			assert.equal(denied.at, raisedAt, "resolved when it was decided");
			assert.equal(denied.approval.decidedBy, "user", "who decided");
			assert.equal(denied.approval.decidedAt, raisedAt);
			assert.equal(denied.approval.origin, "chat", "where it was raised");
			const expired = resolved.find((row) => row.approval.status === "expired");
			assert.ok(expired, "the past-TTL card expired on read and is resolved");
			assert.equal(
				expired.at,
				raisedAt,
				"an expired card resolved at its expiry, not when the expiry was read",
			);
		},
		{ now: clock.now },
	);
});

test("snoozing an expired card returns 404 even before an inbox read, and the resolved payload omits previews", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			const { approval: card } = await h.bot.harness.commit(
				(tx) =>
					addApproval(tx, conversation.id, {
						bot: "alpha",
						origin: "routine",
						kind: "skill",
						host: "alpha",
						method: "tidy",
						pathPreview: "Private description",
						body: "Private instructions",
						argsHash: "",
						expiresAt: clock.now() + 100,
						at: clock.now(),
						task: 1,
						callId: "expiry-snooze",
					}),
				ctx,
			);
			clock.t += 100;
			const key = `approval:alpha:${card.conversation}:${card.id}`;
			assert.equal((await h.post("/api/needs-you/snooze", { key, until: null })).status, 404);
			assert.equal((await h.bot.approvals.get(conversation.id, card.id))?.status, "expired");
			const { json } = await h.get("/api/needs-you");
			assert.deepEqual(json.snoozed, []);
			const resolved = json.resolved as { approval: Record<string, unknown> }[];
			assert.equal(resolved.length, 1);
			assert.equal(resolved[0].approval.id, card.id);
			assert.equal(resolved[0].approval.status, "expired");
			assert.ok(!Object.hasOwn(resolved[0].approval, "pathPreview"));
			assert.ok(!Object.hasOwn(resolved[0].approval, "body"));
		},
		{ now: clock.now },
	);
});

test("GET /api/needs-you resolved: a card cancelled by the owner's next message shows as cancelled, and the send says how many", async () => {
	const clock = new Clock();
	await withServer(
		async (h) => {
			const { conversation: alpha } = await createBot(h.bot.harness, { slug: "alpha", role: "A." });
			await raise(h, clock, alpha, "alpha", "/chat");
			let list = await h.get("/api/needs-you");
			assert.equal((list.json.items as unknown[]).length, 1);

			const reply = await h.post("/api/bots/alpha/messages", {
				text: "never mind",
				requestId: "r-cancel",
			});
			assert.equal(reply.status, 202);
			assert.equal(
				(reply.json as { cancelled: number }).cancelled,
				1,
				"the send reports the waiting card it cancelled",
			);

			list = await h.get("/api/needs-you");
			assert.equal((list.json.items as unknown[]).length, 0);
			const resolved = list.json.resolved as {
				approval: { status: string; decidedBy: string };
			}[];
			const cancelled = resolved.find((row) => row.approval.status === "cancelled");
			assert.ok(cancelled, "the cancelled card is in the resolved group");
			assert.equal(cancelled.approval.decidedBy, "user", "the owner's message cancelled it");
			await alpha.waitForIdle(ctx);
			clock.t += 1_000;
			await raise(h, clock, alpha, "alpha", "/another");
			const retry = await h.post("/api/bots/alpha/messages", {
				text: "never mind",
				requestId: "r-cancel",
			});
			assert.equal(retry.status, 202);
			assert.equal(retry.json.submissionId, reply.json.submissionId);
			assert.equal(retry.json.cancelled, 0, "a replay has no cancellations of its own");
			const pending = (await h.get("/api/needs-you")).json.items as {
				approval: { pathPreview: string; status: string };
			}[];
			assert.equal(pending.length, 1);
			assert.equal(pending[0].approval.pathPreview, "/another");
			assert.equal(pending[0].approval.status, "pending");
		},
		{ now: clock.now },
	);
});

test("snooze keys are canonical (a padded conversation still snoozes) and a snooze older than the item never applies", async () => {
	const dataDir = tempDir();
	const clock = new Clock();
	try {
		await withServer(
			async (h) => {
				const { conversation: alpha } = await createBot(h.bot.harness, {
					slug: "alpha",
					role: "A.",
				});
				await raise(h, clock, alpha, "alpha", "/chat");
				const list = await h.get("/api/needs-you");
				const item = (
					list.json.items as { approval: { id: string; conversation: number; createdAt: number } }[]
				)[0];
				const { id, conversation: convo, createdAt } = item.approval;
				const padded = `approval:alpha:0${convo}:${id}`;
				assert.notEqual(padded, `approval:alpha:${convo}:${id}`);

				// The padded key names the same item: the server stores the canonical key, so the row really hides.
				assert.equal(
					(await h.post("/api/needs-you/snooze", { key: padded, until: clock.now() + 60_000 }))
						.status,
					200,
				);
				let again = await h.get("/api/needs-you");
				assert.equal((again.json.items as unknown[]).length, 0, "the padded key snoozed the row");

				// A snooze written BEFORE the item existed (a re-raised card, a job re-entering needs-you) never applies.
				await h.bot.harness.commit(async (tx) => {
					const doc = await tx.doc(SnoozesDoc);
					doc.entries = [{ key: `approval:alpha:${convo}:${id}`, until: null, at: createdAt - 1 }];
				}, ctx);
				again = await h.get("/api/needs-you");
				assert.equal((again.json.items as unknown[]).length, 1, "the stale snooze is ignored");
				assert.equal((again.json.snoozed as unknown[]).length, 0);
			},
			{ dataDir, now: clock.now },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
