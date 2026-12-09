// renderLive: the renderer prints the streamed answer once and one-liners for tool calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	ConversationView,
	EntryId,
	EntryRecord,
} from "@earendil-works/pi-durable";
import { LiveRenderer } from "../src/core/render.ts";
import { ROUTINE_ENTRY_KIND, ROUTINE_PAUSED_ENTRY_KIND } from "../src/core/routine-store.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

/** A minimal ConversationView carrying just `entries` and `docs` (the renderer reads only those). */
function view(entries: EntryRecord[], docs: ConversationView["docs"] = {}): ConversationView {
	return { conversation: {}, entries, docs } as unknown as ConversationView;
}

function assistantEntry(text: string): EntryRecord {
	return {
		id: 1 as EntryId,
		conversationId: 1 as ConversationId,
		kind: "pi.assistant",
		model: [
			{
				role: "assistant",
				content: [{ type: "text", text }],
				api: "faux",
				provider: "faux",
				model: "faux-1",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		],
	};
}

/** A tool result like the Harness writes for a call it settled itself (e.g. interrupted by a restart). */
function interruptedToolEntry(): EntryRecord {
	const diagnostics = [
		{
			severity: "error",
			code: "interrupted",
			message: "Tool bash was interrupted by a restart and may have partially run",
		},
	];
	return {
		id: 2 as EntryId,
		conversationId: 1 as ConversationId,
		kind: "pi.tool-result",
		model: [
			{
				role: "toolResult",
				toolCallId: "call:1",
				toolName: "bash",
				content: [
					{
						type: "text",
						text: "<harness>\n[error] Tool bash was interrupted by a restart and may have partially run\n</harness>",
					},
				],
				isError: true,
				timestamp: 0,
			},
		],
		data: { diagnostics },
	};
}

test("renderer prints an interrupted tool's real diagnostic, not the <harness> placeholder", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	renderer.update(view([])); // first value: nothing seen
	renderer.update(view([interruptedToolEntry()]));
	const text = writes.join("");
	assert.match(
		text,
		/← bash failed: Tool bash was interrupted by a restart and may have partially run/,
	);
	assert.equal(text.includes("<harness>"), false, `placeholder leaked: ${text}`);
});

/** An entry of the transcript, by id (the renderer only prints ids it has not seen). */
function entry(
	entryId: number,
	kind: string,
	extra: { text?: string; data?: unknown } = {},
): EntryRecord {
	const base = assistantEntry(extra.text ?? "");
	return {
		...base,
		id: entryId as EntryId,
		kind,
		...(kind === "pi.assistant" ? {} : { model: undefined, data: extra.data }),
	} as unknown as EntryRecord;
}

/** A committed partial answer, as `pi.live.generation.message` carries it while a run streams. */
function streaming(text: string): ConversationView["docs"] {
	return {
		"pi.live": {
			generation: { attempt: 1, message: assistantEntry(text).model?.[0] },
		},
	} as unknown as ConversationView["docs"];
}

test("renderer hides a routine run that found nothing new, and prints one that did", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	const prompt = (entryId: number) =>
		entry(entryId, ROUTINE_ENTRY_KIND, {
			data: { routineId: "r1", name: "Morning news", at: 1000 },
		});
	renderer.update(view([])); // first value: nothing seen
	renderer.update(view([prompt(10), entry(11, "pi.assistant", { text: "NOTHING_NEW" })]));
	assert.equal(writes.join(""), "", "a quiet run prints nothing");
	renderer.update(
		view([
			prompt(10),
			entry(11, "pi.assistant", { text: "NOTHING_NEW" }),
			prompt(12),
			entry(13, "pi.assistant", { text: "Three new articles." }),
		]),
	);
	assert.equal(writes.join(""), "Three new articles.\n");
});

test("renderer prints passive starts, results and missed notices once; scheduled quiet results stay silent", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	renderer.update(view([]));
	const entries = [
		entry(50, "job-started", { data: { title: "Research" } }),
		entry(51, "pibot.job-result", {
			data: { title: "Research", status: "done", summary: "Three new articles." },
		}),
		entry(52, "job-started", {
			data: { title: "Quiet scheduled run", routine: true, test: false },
		}),
		entry(53, "pibot.job-result", {
			data: {
				title: "Quiet scheduled run",
				status: "done",
				summary: "NOTHING_NEW",
				hideIfQuiet: true,
			},
		}),
		entry(54, "job-started", { data: { title: "Owner Test", routine: true, test: true } }),
		entry(55, "pibot.job-result", {
			data: { title: "Owner Test", status: "done", summary: "NOTHING_NEW", hideIfQuiet: false },
		}),
		entry(56, "pibot.routine-missed", { data: { name: "Daily check", at: 1000 } }),
		entry(57, "pibot.job-result", { data: { title: "Empty", status: "failed", summary: "" } }),
	];
	renderer.update(view(entries));
	renderer.update(view(entries));
	const text = writes.join("");
	assert.match(text, /Started background job: Research/);
	assert.equal(text.match(/Three new articles/g)?.length, 1);
	assert.doesNotMatch(text, /Quiet scheduled run/);
	assert.match(text, /Owner Test \(done\): NOTHING_NEW/);
	assert.match(text, /routine "Daily check" missed a run/);
	assert.match(text, /Run now or Skip/);
	assert.match(text, /Empty \(failed\):/);
});

test("renderer prints a TEST run's NOTHING_NEW answer (only scheduled runs are quiet) and streams its text", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	const test = (entryId: number) =>
		entry(entryId, ROUTINE_ENTRY_KIND, {
			data: { routineId: "r1", name: "Morning news", at: 1000, test: true },
		});
	renderer.update(view([]));
	renderer.update(view([test(10)], streaming("NOTHING")));
	assert.equal(writes.join(""), "NOTHING", "a test run streams as usual");
	renderer.update(view([test(10), entry(11, "pi.assistant", { text: "NOTHING_NEW" })]));
	assert.equal(writes.join(""), "NOTHING_NEW\n", "the answer is shown in full, once");
});

test("renderer holds a routine run's streamed text back until the answer is known", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	renderer.update(view([]));
	renderer.update(
		view(
			[
				entry(10, ROUTINE_ENTRY_KIND, {
					data: { routineId: "r1", name: "Morning news", at: 1000 },
				}),
			],
			streaming("NOTHING"),
		),
	);
	assert.equal(writes.join(""), "", "a partial that may still become the sentinel is not printed");
	renderer.update(
		view(
			[
				entry(10, ROUTINE_ENTRY_KIND, {
					data: { routineId: "r1", name: "Morning news", at: 1000 },
				}),
				entry(11, "pi.assistant", { text: "NOTHING_NEW" }),
			],
			streaming("NOTHING_NEW"),
		),
	);
	assert.equal(writes.join(""), "", "and the quiet answer itself is never printed");
});

test("renderer prints the line about a routine that paused itself", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	renderer.update(view([]));
	renderer.update(
		view([
			entry(10, ROUTINE_PAUSED_ENTRY_KIND, {
				data: { routineId: "r1", name: "Morning news", at: 1000, failures: 3 },
			}),
		]),
	);
	assert.equal(writes.join(""), '! routine "Morning news" paused itself after repeated failures\n');
});

test("renderer ends a final answer without a streamed partial with a newline", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	renderer.update(view([]));
	renderer.update(view([assistantEntry("answer with no partial streamed")]));
	assert.equal(writes.join(""), "answer with no partial streamed\n");
});

test("renderer prints a run failure once, seeded from the first view, and clears it", () => {
	const writes: string[] = [];
	const renderer = new LiveRenderer((text) => writes.push(text));
	const failureDocs = { "pi.live": { runFailure: { taskId: 7, inputs: [1], reason: "no_model" } } };
	renderer.update(view([], failureDocs)); // first view seeds the failure: nothing printed
	renderer.update(view([], failureDocs)); // unchanged: still nothing
	assert.equal(writes.join(""), "");
	renderer.update(view([], {})); // the failure disappeared: cleared
	renderer.update(view([], failureDocs)); // a new failure prints again
	assert.equal(writes.join(""), "! run ended without an answer: no_model\n");
});

test("renderer streams a run: input, tool lines, final answer exactly once", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-render-"));
	const writes: string[] = [];
	try {
		const bot = await openFauxBot(dataDir, { slowToolMs: 200 });
		const renderer = new LiveRenderer((text) => writes.push(text));
		const watch = await bot.root.watch(ctx);
		renderer.update(watch.value); // first value: mark existing state seen
		watch.start(async (call) => {
			if (call.kind === "value") renderer.update(call.value);
		});

		const submission = await bot.root.submit(
			{ type: "input", content: "run the slow tool", requestId: "render:1" },
			ctx,
		);
		const settled = await submission.wait(ctx);
		assert.equal(settled.status, "done");
		await new Promise((resolve) => setTimeout(resolve, 50)); // let the last watch value arrive
		await watch.stop();
		await bot.harness.close(ctx);

		const text = writes.join("");
		assert.match(text, /» run the slow tool/);
		assert.match(text, /· slow \{/);
		assert.match(text, /← slow: slept/);
		assert.equal(text.split("FAUX_FINAL_ANSWER").length - 1, 1, `printed more than once: ${text}`);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
