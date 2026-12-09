// Queued Messages: SSE live.queued projection, atomic steer promotion, withdrawal, restart durability, and SSR render.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, type InboxItem, type SubmissionId } from "@earendil-works/pi-durable";
import { build } from "esbuild";
import { USER_ENTRY_KIND } from "../../src/core/user-input.ts";
import { isOwnerQueuedItem, queuedDtos } from "../../src/web/dto.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const root = path.resolve(import.meta.dirname, "../..");

test("queuedDtos filters strictly to owner user messages and strips the [Now: …] stamp", () => {
	const items: InboxItem[] = [
		{
			id: 1 as SubmissionId,
			mode: "followUp",
			content: "[Now: Sun 6 Dec 2026]\nCheck my mail",
			entry: {
				kind: USER_ENTRY_KIND,
				data: {
					text: "Check my mail",
					attachments: [{ path: "uploads/a.png", name: "a.png", size: 42 }],
				},
			},
		},
		{
			id: 2 as SubmissionId,
			mode: "followUp",
			content: "routine prompt",
			entry: { kind: "pibot.routine", data: { name: "Morning" } },
		},
		{
			id: 3 as SubmissionId,
			mode: "followUp",
			content: "ask from scout",
			entry: { kind: "pibot.ask", data: { from: "scout" } },
		},
		{
			id: 4 as SubmissionId,
			mode: "write",
			entry: { kind: "pi.reset", head: "self" },
		},
		{
			id: 5 as SubmissionId,
			mode: "steer",
			content: "plain fallback text",
		},
	];
	assert.equal(isOwnerQueuedItem(items[0] as InboxItem), true);
	assert.equal(isOwnerQueuedItem(items[1] as InboxItem), false);
	assert.equal(isOwnerQueuedItem(items[2] as InboxItem), false);
	assert.equal(isOwnerQueuedItem(items[3] as InboxItem), false);
	assert.equal(isOwnerQueuedItem(items[4] as InboxItem), true);

	assert.deepEqual(queuedDtos({ items }), [
		{
			id: 1,
			text: "Check my mail",
			mode: "followUp",
			attachments: [{ path: "uploads/a.png", name: "a.png", size: 42 }],
		},
		{
			id: 5,
			text: "plain fallback text",
			mode: "steer",
		},
	]);
});

test("queued messages: SSE live.queued, atomic steer promotion, withdrawal, and 409 after placement", async () => {
	await withServer(
		async (h) => {
			const stream = await h.sse("/api/bots/pi/stream");
			assert.equal(stream.status, 200);
			await stream.waitFor((events) => events.length >= 1);

			// Start a slow turn so subsequent messages queue in pi.inbox.
			await h.post("/api/bots/pi/messages", { text: "start slow work", requestId: "q-start" });
			await stream.waitFor((events) => events.at(-1)?.data.live.busy === true);

			// Queue two follow-up messages while busy.
			const q1 = await h.post("/api/bots/pi/messages", {
				text: "drop this one",
				requestId: "q-1",
			});
			const q2 = await h.post("/api/bots/pi/messages", {
				text: "promote this one",
				requestId: "q-2",
			});
			assert.equal(q1.status, 202);
			assert.equal(q2.status, 202);
			const id1 = q1.json.submissionId as number;
			const id2 = q2.json.submissionId as number;

			// SSE pushes both queued items with clean text and mode "followUp".
			await stream.waitFor((events) => (events.at(-1)?.data.live.queued?.length ?? 0) === 2, 5000);
			const initialQueued = stream.events.at(-1)?.data.live.queued as {
				id: number;
				text: string;
				mode: string;
			}[];
			assert.deepEqual(
				initialQueued.map((item) => [item.id, item.text, item.mode]),
				[
					[id1, "drop this one", "followUp"],
					[id2, "promote this one", "followUp"],
				],
			);

			// Promote q2 to steer (and verify idempotency on repeat).
			const promoted = await h.post(`/api/bots/pi/queue/${id2}/steer`, {});
			assert.equal(promoted.status, 200);
			assert.equal(promoted.json.outcome, "promoted");
			const promotedAgain = await h.post(`/api/bots/pi/queue/${id2}/steer`, {});
			assert.equal(promotedAgain.status, 200);
			assert.equal(promotedAgain.json.outcome, "already_steering");

			await stream.waitFor(
				(events) =>
					events
						.at(-1)
						?.data.live.queued?.some(
							(item: { id: number; mode: string }) => item.id === id2 && item.mode === "steer",
						),
				5000,
			);

			// Withdraw q1 via DELETE.
			const deleted = await h.request("DELETE", `/api/bots/pi/queue/${id1}`);
			assert.equal(deleted.status, 200);
			assert.equal(deleted.json.outcome, "aborted");

			await stream.waitFor(
				(events) =>
					(events.at(-1)?.data.live.queued?.length ?? 0) === 1 &&
					events.at(-1)?.data.live.queued?.[0]?.id === id2,
				5000,
			);

			// Unknown id returns 404.
			assert.equal((await h.request("DELETE", "/api/bots/pi/queue/999999")).status, 404);
			assert.equal((await h.post("/api/bots/pi/queue/999999/steer", {})).status, 404);

			// Wait for the turn + steered q2 to finish.
			await until(
				async () => (await h.get("/api/bots/pi/messages")).json.busy === false,
				8000,
				"bot idle after steered follow-up",
			);
			const entries = (await h.get("/api/bots/pi/messages")).json.entries as {
				kind: string;
				text?: string;
			}[];
			const userTexts = entries.filter((e) => e.kind === "user").map((e) => e.text);
			assert.deepEqual(userTexts, ["start slow work", "promote this one"]);

			// Once placed/settled, both DELETE and steer return 409.
			assert.equal((await h.request("DELETE", `/api/bots/pi/queue/${id2}`)).status, 409);
			assert.equal((await h.post(`/api/bots/pi/queue/${id2}/steer`, {})).status, 409);

			stream.close();
		},
		{
			slowToolMs: 1200,
			responses: [
				fauxAssistantMessage(
					[{ type: "toolCall", id: "c1", name: "slow", arguments: { ms: "1200" } }],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("FIRST DONE"),
				fauxAssistantMessage("SECOND DONE"),
			],
		},
	);
});

test("queued messages survive a harness restart over the same SQLite file", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-queued-restart-"));
	try {
		const first = await openFauxBot(dir);
		await first.harness.commit(async (tx) => {
			const inbox = await tx.doc(InboxDoc, first.root.id);
			inbox.items.push({
				id: 42 as SubmissionId,
				mode: "followUp",
				content: "[Now: Sun 6 Dec 2026]\nSurvives restart",
				entry: {
					kind: USER_ENTRY_KIND,
					data: { text: "Survives restart" },
				},
			});
		}, ctx);
		await first.close();

		const second = await openFauxBot(dir);
		try {
			const watch = await second.root.watch(ctx);
			try {
				const inbox = watch.value.docs["pi.inbox"] as { items: InboxItem[] } | undefined;
				assert.deepEqual(queuedDtos(inbox), [
					{ id: 42, text: "Survives restart", mode: "followUp" },
				]);
			} finally {
				await watch.stop();
			}
		} finally {
			await second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("QueuedMessages (SSR): renders count, preview, thumbnail, Next badge, 3 actions, and escapes hostile text", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-bot-queued-ssr-"));
	try {
		const out = path.join(dir, "bundle.cjs");
		await build({
			stdin: {
				contents: `
					import { renderToStaticMarkup } from "react-dom/server";
					import { QueuedMessages } from ${JSON.stringify(path.join(root, "web/src/QueuedMessages.tsx"))};
					export function render(items) {
						return renderToStaticMarkup(
							<QueuedMessages
								slug="scout"
								botName="Scout"
								items={items}
								onSteer={async () => {}}
								onEdit={async () => {}}
								onDelete={async () => {}}
							/>
						);
					}
				`,
				resolveDir: root,
				loader: "tsx",
			},
			bundle: true,
			jsx: "automatic",
			platform: "node",
			format: "cjs",
			outfile: out,
		});
		const require = createRequire(import.meta.url);
		const mod = require(out) as { render: (items: unknown[]) => string };
		const html = mod.render([
			{
				id: 10,
				text: '<script>alert("x")</script>Check calendar',
				mode: "followUp",
				attachments: [{ path: "uploads/shot.png", name: "shot.png", size: 1200 }],
			},
			{
				id: 11,
				text: "Urgent follow-up",
				mode: "steer",
			},
		]);
		assert.match(html, /Queued Messages/);
		assert.match(html, /class="queued-count">2<\/span>/);
		assert.match(html, /Sending next…/);
		assert.match(
			html,
			/class="queued-thumb" src="\/api\/bots\/scout\/library\/file\?path=uploads%2Fshot\.png"/,
		);
		assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;Check calendar/);
		assert.match(html, /class="queued-next">Next<\/span>/);
		assert.match(html, /aria-label="Send queued message now"/);
		assert.match(html, /aria-label="Edit queued message"/);
		assert.match(html, /aria-label="Delete queued message"/);
		assert.doesNotMatch(html, /\bstyle=/);
		assert.equal(mod.render([]), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
