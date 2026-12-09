// The chat's "Stopped." marker (src/core/stopped.ts): Stop — the web's POST /api/bots/:slug/abort and the CLI's /abort —
// writes a `pibot.stopped` entry right after the run it ended, so the chat keeps "Stopped." under that turn across later
// messages and after a reload. Before it (Devin QA 2026-11-23) the line came from `pi.live.runFailure` alone, which the
// next run removes and the timeline gives only to its newest turn: it vanished with the next message. Faux provider; the
// slow tool keeps the turn in flight.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc } from "@earendil-works/pi-durable";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import { noteStoppedRun, STOPPED_ENTRY_KIND } from "../src/core/stopped.ts";
import { type EntryDto, IDLE_LIVE } from "../web/src/state.ts";
import { buildTimeline, type Turn } from "../web/src/turns.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { type Harnessed, until, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Page = { entries: EntryDto[]; busy: boolean };
const messages = async (h: Harnessed): Promise<Page> =>
	(await h.get("/api/bots/pi/messages")).json as Page;
const inFlight = (h: Harnessed) => messages(h).then((page) => page.busy);
const markers = (entries: readonly EntryDto[]) =>
	entries.filter((entry) => entry.kind === "stopped");

test("Stop writes the marker once, right after the stopped run; a later message leaves it; the page read as after a reload keeps Stopped.", async () => {
	await withServer(
		async (h) => {
			// A Stop on an idle bot that never ran writes nothing.
			await h.post("/api/bots/pi/abort");
			assert.deepEqual((await messages(h)).entries, []);
			assert.equal(await noteStoppedRun(h.bot.harness, h.bot.root, undefined, 1), false);

			const stream = await h.sse("/api/bots/pi/stream");
			await stream.waitFor((events) => events.length >= 1);
			await h.post("/api/bots/pi/messages", { text: "look around", requestId: "q1" });
			await until(() => inFlight(h), 5000, "the run in flight");
			await h.post("/api/bots/pi/abort");
			// The open chat gets the marker from the stream, as any other entry.
			await stream.waitFor(
				(events) => events.some((event) => markers(event.data?.entries ?? []).length === 1),
				5000,
			);
			stream.close();
			const stopped = await messages(h);
			const [marker] = markers(stopped.entries);
			assert.ok(
				marker,
				`in the page: ${JSON.stringify(stopped.entries.map((entry) => entry.kind))}`,
			);
			assert.equal(
				stopped.entries.at(-1)?.kind,
				"stopped",
				"the newest entry, right after the run's last one",
			);
			assert.equal(typeof marker.at, "number", "it carries the time of the Stop");
			// A second Stop on the idle bot, and a direct call while the marker is there, write nothing more.
			await h.post("/api/bots/pi/abort");
			assert.equal(
				markers((await messages(h)).entries).length,
				1,
				"one marker for one stopped run",
			);
			assert.equal(await noteStoppedRun(h.bot.harness, h.bot.root, undefined, h.bot.now()), false);

			// A later message is sent and answered: the marker stays where it was.
			await h.post("/api/bots/pi/messages", { text: "and now?", requestId: "q2" });
			await until(
				async () => {
					const page = await messages(h);
					return !page.busy && page.entries.length > stopped.entries.length;
				},
				10_000,
				"the second answer",
			);
			const after = (await messages(h)).entries;
			assert.deepEqual(
				markers(after).map((entry) => entry.id),
				[marker.id],
			);
			assert.equal(after.at(-1)?.kind, "assistant", "the newest entry is the second answer");
			// The next run removed the failure: a late call has nothing to mark.
			assert.equal(await noteStoppedRun(h.bot.harness, h.bot.root, undefined, h.bot.now()), false);
			// The stored entry is display only: no model message, its time its only data.
			const stored = await h.bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: h.bot.root.id }, 100, undefined),
				ctx,
			);
			const raw = stored.items.find((entry) => entry.kind === STOPPED_ENTRY_KIND);
			assert.equal(raw?.model, undefined);
			assert.deepEqual(raw?.data && Object.keys(raw.data), ["at"]);

			// As after a reload: the page with no live failure. The first turn keeps "Stopped.", the second is an answer.
			const turns = buildTimeline(after, IDLE_LIVE).filter(
				(item): item is Turn => item.type === "turn",
			);
			assert.equal(turns.length, 2, "two turns");
			assert.deepEqual(turns[0]?.failure, { reason: "aborted" }, "the stopped turn keeps its line");
			assert.equal(turns[1]?.failure, undefined, "the later turn is not a failure");
			assert.match(turns[1]?.answer?.text ?? "", /FAUX_FINAL_ANSWER/);
		},
		{ slowToolMs: 1500 },
	);
});

test("the CLI's /abort marks the stopped turn the same way", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-stopped-"));
	try {
		const bot = await openFauxBot(dataDir, { slowToolMs: 1500 });
		const session = new CliSession({
			bot,
			models: createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await session.attach();
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", { ms: "1500" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await session.handleLine("go");
		await until(
			() =>
				bot.harness
					.snapshot(LiveDoc, bot.root.id, ctx)
					.then((live) => (live?.tools?.length ?? 0) > 0),
			5000,
			"the slow tool in flight",
		);
		await session.handleLine("/abort");
		const page = await bot.root.commit(
			(tx) => tx.scanEntries({ conversationId: bot.root.id, order: "ascending" }, 100, undefined),
			ctx,
		);
		assert.equal(
			page.items.at(-1)?.kind,
			STOPPED_ENTRY_KIND,
			`the marker is the newest entry: ${page.items.map((entry) => entry.kind).join(", ")}`,
		);
		await session.detach();
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
