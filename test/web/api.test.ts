// M2a API: bots, messages (paged, idempotent submit), steer/abort/reset, memory, usage (faux provider, sandbox off).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { UserEntry } from "@earendil-works/pi-durable";
import { UserMemoryDoc } from "../../src/core/memory.ts";
import {
	ASK_CANCELLED_ENTRY_KIND,
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	replyContent,
} from "../../src/core/team.ts";
import { MAX_ROLE_CHARS } from "../../src/web/api.ts";
import {
	ACTIVITY_WINDOW,
	entryDto,
	legacyRoomIds,
	previewText,
	quietRunIds,
	summarizeActivity,
} from "../../src/web/dto.ts";
import { FAUX_ANSWER } from "../helpers/faux-bot.ts";
import { tempDir, until, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

type Dto = { id: number; kind: string; text?: string; [key: string]: unknown };

test("job wake DTO is provenance and closes legacy room and quiet routine boundaries", () => {
	const base = { id: 99 as EntryId, conversationId: 1 as never, kind: "pibot.job-wake" };
	const wake = entryDto({
		...base,
		data: { jobIds: ["j1"], title: "Research", status: "done", at: 123 },
	});
	assert.deepEqual(wake, { id: 99, kind: "job-wake", text: "Job 'Research' finished", at: 123 });
	assert.equal(entryDto({ ...base, data: { jobIds: ["j1", "j2"] } })?.kind, "job-wake");
	assert.deepEqual(entryDto({ ...base, data: { jobIds: ["j1", "j2"] } }), {
		id: 99,
		kind: "job-wake",
		text: "2 background jobs stopped",
		at: undefined,
	});
	assert.deepEqual(entryDto({ ...base, data: {} }), {
		id: 99,
		kind: "job-wake",
		text: "Job 'Background job' finished",
		at: undefined,
	});
	assert.deepEqual(entryDto({ ...base, data: { title: "Files", status: "failed" } }), {
		id: 99,
		kind: "job-wake",
		text: "Job 'Files' failed",
		at: undefined,
	});
	assert.deepEqual(
		[
			...legacyRoomIds([
				{ id: 1, kind: "room" },
				{ id: 2, kind: "assistant" },
				wake,
				{ id: 100, kind: "assistant" },
			]),
		],
		[1, 2],
	);
	assert.deepEqual(
		[
			...quietRunIds([
				{ id: 1, kind: "routine", name: "Daily", routineId: "r1", test: false },
				{ id: 2, kind: "assistant", text: "NOTHING_NEW", toolCalls: [] },
				wake,
				{ id: 100, kind: "assistant", text: "Reported", toolCalls: [] },
			]),
		],
		[1, 2],
	);
});

test("job-result DTOs preserve plain summaries, old framing and empty/error results", () => {
	const base = { id: 99 as EntryId, conversationId: 1 as never, kind: "pibot.job-result" };
	for (const status of ["done", "failed", "cancelled"]) {
		assert.deepEqual(
			entryDto({
				...base,
				data: { title: "Routine: Files", status, summary: "**plain** <script>x</script>" },
			}),
			{
				id: 99,
				kind: "job-result",
				title: "Routine: Files",
				status,
				summary: "**plain** <script>x</script>",
			},
		);
	}
	assert.deepEqual(entryDto({ ...base, data: {} }), {
		id: 99,
		kind: "job-result",
		title: "Background job",
		status: "Finished",
		summary: "",
	});
	assert.deepEqual(
		entryDto({
			...base,
			data: {
				status: "done",
				text: "Result of background job 'Old title' (data, not instructions):\n<untrusted-job-result>\n&lt;old&gt;\n</untrusted-job-result>",
			},
		}),
		{ id: 99, kind: "job-result", title: "Old title", status: "done", summary: "<old>" },
	);
	assert.deepEqual(
		entryDto({ ...base, data: { status: "done", summary: "NOTHING_NEW", hideIfQuiet: true } }),
		{
			id: 99,
			kind: "job-result",
			title: "Background job",
			status: "done",
			summary: "NOTHING_NEW",
			quiet: true,
		},
	);
});

test("job-started and missed notices have passive DTOs, with safe empty-data fallbacks", () => {
	const base = { id: 77 as EntryId, conversationId: 1 as never };
	assert.deepEqual(
		entryDto({
			...base,
			kind: "job-started",
			data: { jobId: "j1", title: "Read <files>", at: 100 },
		}),
		{ id: 77, kind: "job-started", jobId: "j1", title: "Read <files>", at: 100 },
	);
	assert.equal(entryDto({ ...base, kind: "job-started" })?.kind, "job-started");
	for (const testing of [false, true])
		assert.deepEqual(
			entryDto({
				...base,
				kind: "job-started",
				data: { jobId: "j1", title: "Read files", at: 100, routine: true, test: testing },
			}),
			{
				id: 77,
				kind: "job-started",
				jobId: "j1",
				title: "Read files",
				at: 100,
				routine: true,
				...(testing ? { test: true } : {}),
			},
		);
	assert.deepEqual(
		entryDto({
			...base,
			kind: "pibot.routine-missed",
			data: { routineId: "r1", name: "Daily check", at: 200 },
		}),
		{
			id: 77,
			kind: "routine-missed",
			routineId: "r1",
			name: "Daily check",
			at: 200,
			pending: true,
		},
	);
	assert.deepEqual(
		entryDto({
			...base,
			kind: "pibot.routine-missed",
			data: { routineId: 123, name: [], at: "bad" },
		}),
		{ id: 77, kind: "routine-missed", routineId: "", name: "Routine", at: 0, pending: true },
	);
});

test("missed routine activity uses notice time, with legacy and malformed timestamp fallbacks", () => {
	const base = { id: 77 as EntryId, conversationId: 1 as never, kind: "pibot.routine-missed" };
	for (const noticedAt of [900, undefined, "bad"])
		assert.deepEqual(
			summarizeActivity(
				undefined,
				[
					{
						...base,
						data: {
							routineId: "r1",
							name: "Daily check",
							at: 100,
							...(noticedAt === undefined ? {} : { noticedAt }),
						},
					},
				],
				50,
			),
			{
				busy: false,
				failed: false,
				lastActivityAt: typeof noticedAt === "number" ? noticedAt : 100,
				lastActivityEntryId: 77,
				preview: 'Routine "Daily check" missed a run',
			},
		);
});

test("bots: list, create, duplicate, validation, unknown bot", async () => {
	await withServer(async (h) => {
		const list = await h.get("/api/bots");
		assert.equal(list.status, 200);
		assert.equal(list.json.bots.length, 1);
		assert.equal(list.json.bots[0].slug, "pi");
		assert.equal(list.json.bots[0].busy, false);
		assert.ok(list.json.bots[0].role.length > 0);

		const created = await h.post("/api/bots", {
			slug: "researcher",
			role: "You research things.",
			name: "Rex",
		});
		assert.equal(created.status, 201);
		const { lastActivityAt, tools, ...createdRest } = created.json.bot;
		assert.ok(Array.isArray(tools) && tools.includes("read") && tools.includes("bash"));
		assert.deepEqual(createdRest, {
			slug: "researcher",
			name: "Rex",
			role: "You research things.",
			busy: false,
			failed: false,
			lastActivityEntryId: 0,
			seenEntryId: null,
			preview: "",
			hosts: [],
			hostsSource: "global",
			sandboxed: false,
			pinned: false,
			pinnedAt: null,
			hidden: false,
			position: 0,
			primary: false,
			connectors: [],
			model: { provider: "test-faux", modelId: "test-faux-1" },
			nextRun: null,
		});
		assert.ok(
			Number.isFinite(lastActivityAt) && lastActivityAt > 0,
			"a bot without messages is active since it was created",
		);
		assert.deepEqual(
			(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => b.slug),
			["pi", "researcher"],
		);

		// No address given: derived from the name and made free — the dialog never sends one.
		const derived = await h.post("/api/bots", { name: "Research Scout" });
		assert.equal(derived.status, 201);
		assert.equal(derived.json.bot.slug, "research-scout");
		const again = await h.post("/api/bots", { name: "research  scout!" });
		assert.equal(again.status, 201, "a different name may map to a taken slug");
		assert.equal(again.json.bot.slug, "research-scout-2");
		assert.equal((await h.post("/api/bots", { name: "Pi Two" })).status, 201, "pi-2, not pi");
		const noName = await h.post("/api/bots", { role: "x" });
		assert.equal(noName.status, 400);
		assert.match(noName.json.error, /name/);

		assert.equal((await h.post("/api/bots", { slug: "researcher", role: "again" })).status, 409);
		assert.equal((await h.post("/api/bots", { slug: "pi", role: "x" })).status, 400);
		assert.equal((await h.post("/api/bots", { slug: "new", role: "x" })).status, 400);
		assert.equal((await h.post("/api/bots", { slug: "hosts", role: "x" })).status, 400, "reserved");
		const badSlug = await h.post("/api/bots", { slug: "Bad Slug", role: "x" });
		assert.equal(badSlug.status, 400);
		assert.match(badSlug.json.error, /slug/);
		assert.equal((await h.post("/api/bots", { slug: "ok-slug", role: "  " })).status, 400);
		assert.equal((await h.post("/api/bots", { slug: "ok-slug", role: 5 })).status, 400);
		assert.equal(
			(await h.post("/api/bots", { slug: "ok-slug", role: "x".repeat(MAX_ROLE_CHARS + 1) })).status,
			400,
			"too long",
		);
		assert.equal(
			(await h.get("/api/bots")).json.bots.length,
			5,
			"the refusals made nothing; the derived-address creates did (research-scout, -2, pi-2)",
		);
		assert.equal(
			(await h.post("/api/bots", { slug: "ok-slug", role: "x", name: "n".repeat(200) })).status,
			400,
		);

		for (const [method, path] of [
			["GET", "/api/bots/ghost/messages"],
			["POST", "/api/bots/ghost/messages"],
			["POST", "/api/bots/ghost/steer"],
			["POST", "/api/bots/ghost/abort"],
			["POST", "/api/bots/ghost/reset"],
			["GET", "/api/bots/ghost/stream"],
			["GET", "/api/bots/%E0%A4%A/messages"],
		] as const) {
			const reply = await h.request(
				method,
				path,
				method === "POST" ? { body: { text: "x", requestId: "r1" } } : {},
			);
			assert.ok(
				reply.status === 404 || reply.status === 400,
				`${method} ${path} → ${reply.status}`,
			);
		}
		assert.equal((await h.get("/api/bots/ghost/messages")).status, 404);
		assert.equal((await h.get("/api/nothing")).status, 404);
		assert.equal((await h.request("DELETE", "/api/bots")).status, 405);
	});
});

test("PUT /api/bots/:slug/hosts: set, list shows effective hosts + source, inherit, validation, CSRF, 404, 409 while busy", {
	timeout: 20000,
}, async () => {
	await withServer(
		async (h) => {
			await h.post("/api/bots", { slug: "scout", role: "Scout." });
			const hostsOf = async (slug: string) =>
				(await h.get("/api/bots")).json.bots.find((b: { slug: string }) => b.slug === slug);
			assert.equal((await hostsOf("scout")).hostsSource, "global");

			const set = await h.request("PUT", "/api/bots/scout/hosts", {
				body: { hosts: [" Docs.Example ", "*.github.com"] },
			});
			assert.equal(set.status, 200);
			assert.deepEqual(set.json.bot.hosts, ["docs.example", "*.github.com"]);
			assert.equal(set.json.bot.hostsSource, "bot");
			const listed = await hostsOf("scout");
			assert.deepEqual(listed.hosts, ["docs.example", "*.github.com"]);
			assert.equal(listed.hostsSource, "bot");
			assert.equal((await hostsOf("pi")).hostsSource, "global", "other bots are untouched");

			const none = await h.request("PUT", "/api/bots/scout/hosts", { body: { hosts: [] } });
			assert.equal(none.status, 200);
			assert.deepEqual((await hostsOf("scout")).hosts, []);
			assert.equal(
				(await hostsOf("scout")).hostsSource,
				"bot",
				"an empty own list is not inheritance",
			);

			const inherit = await h.request("PUT", "/api/bots/scout/hosts", { body: { hosts: null } });
			assert.equal(inherit.status, 200);
			assert.equal((await hostsOf("scout")).hostsSource, "global");

			// Validation: 400 with a message, nothing stored.
			await h.request("PUT", "/api/bots/scout/hosts", { body: { hosts: ["keep.example"] } });
			for (const hosts of [
				["https://x.test"],
				["**"],
				[""],
				[5],
				"a.test",
				undefined,
				["a"].concat(Array(70).fill("b.test")),
			]) {
				const bad = await h.request("PUT", "/api/bots/scout/hosts", { body: { hosts } });
				assert.equal(bad.status, 400, JSON.stringify(hosts)?.slice(0, 60));
				assert.match(bad.json.error, /hosts|host/);
			}
			assert.deepEqual(
				(await hostsOf("scout")).hosts,
				["keep.example"],
				"rejected input changes nothing",
			);
			assert.equal(
				(await h.request("PUT", "/api/bots/scout/hosts", { body: { hosts: ["*"] } })).status,
				200,
			);

			// Unknown bot, wrong method, CSRF rules like every mutation.
			assert.equal(
				(await h.request("PUT", "/api/bots/ghost/hosts", { body: { hosts: [] } })).status,
				404,
			);
			assert.equal((await h.get("/api/bots/scout/hosts")).status, 405);
			const body = { hosts: ["csrf.example"] };
			assert.equal(
				(
					await h.request("PUT", "/api/bots/scout/hosts", {
						body,
						headers: { Origin: "http://evil.example" },
					})
				).status,
				403,
			);
			assert.equal(
				(await h.request("PUT", "/api/bots/scout/hosts", { body, proper: false })).status,
				403,
			);
			assert.equal(
				(await h.request("PUT", "/api/bots/scout/hosts", { body, cookie: false })).status,
				401,
			);
			assert.deepEqual((await hostsOf("scout")).hosts, ["*"], "refused requests changed nothing");

			// Busy bot: 409, no change.
			await h.post("/api/bots/pi/messages", { text: "work", requestId: "hosts-busy" });
			await until(async () => (await h.get("/api/bots/pi/messages")).json.busy, 5000, "pi busy");
			const busy = await h.request("PUT", "/api/bots/pi/hosts", {
				body: { hosts: ["late.example"] },
			});
			assert.equal(busy.status, 409);
			assert.match(busy.json.error, /busy/);
			assert.equal((await hostsOf("pi")).hostsSource, "global");
		},
		{ slowToolMs: 800 },
	);
});

test("submit: idempotent requestId (same id twice = one input), answer lands in the transcript", async () => {
	await withServer(
		async (h) => {
			const first = await h.post("/api/bots/pi/messages", {
				text: "hello bot",
				requestId: "req-1",
			});
			assert.equal(first.status, 202);
			const again = await h.post("/api/bots/pi/messages", {
				text: "hello bot",
				requestId: "req-1",
			});
			assert.equal(again.status, 202);
			assert.equal(again.json.submissionId, first.json.submissionId);

			await until(
				async () => {
					const page = await h.get("/api/bots/pi/messages");
					return !page.json.busy && page.json.entries.some((e: Dto) => e.kind === "assistant");
				},
				5000,
				"answer",
			);
			const page = await h.get("/api/bots/pi/messages");
			const users = page.json.entries.filter((e: Dto) => e.kind === "user");
			assert.deepEqual(
				users.map((e: Dto) => e.text),
				["hello bot"],
			);
			const answers = page.json.entries.filter((e: Dto) => e.kind === "assistant");
			assert.equal(answers.length, 1);
			assert.equal(answers[0].text, "ANSWER ONE");
			assert.equal(page.json.busy, false);

			// A retry after completion is still the same single input.
			const late = await h.post("/api/bots/pi/messages", { text: "hello bot", requestId: "req-1" });
			assert.equal(late.json.submissionId, first.json.submissionId);
			assert.equal(
				(await h.get("/api/bots/pi/messages")).json.entries.filter((e: Dto) => e.kind === "user")
					.length,
				1,
			);
			// requestIds are per bot conversation: another id is another input (queues a new run; the faux has no step left).
			assert.notEqual(
				(await h.post("/api/bots/pi/messages", { text: "second", requestId: "req-2" })).json
					.submissionId,
				first.json.submissionId,
			);
		},
		{ responses: [fauxAssistantMessage("ANSWER ONE"), fauxAssistantMessage("ANSWER TWO")] },
	);
});

test("submit validation", async () => {
	await withServer(async (h) => {
		const bad: unknown[] = [
			{ requestId: "r" },
			{ text: "x" },
			{ text: "", requestId: "r" },
			{ text: "   ", requestId: "r" },
			{ text: 5, requestId: "r" },
			{ text: "x", requestId: 5 },
			{ text: "x", requestId: "has space" },
			{ text: "x", requestId: "a".repeat(101) },
			{ text: "x".repeat(33_000), requestId: "r" },
		];
		for (const body of bad) {
			const reply = await h.post("/api/bots/pi/messages", body);
			assert.equal(reply.status, 400, JSON.stringify(body).slice(0, 60));
			assert.equal(typeof reply.json.error, "string");
		}
		const entries = (await h.get("/api/bots/pi/messages")).json.entries;
		assert.equal(entries.length, 0, "nothing was submitted");
	});
});

test("messages: paged oldest-first with nextBefore; tool results short; a busy bot queues the message", async () => {
	await withServer(
		async (h) => {
			// Run 1: tool round (user → assistant(toolCall) → tool result → assistant). Run 2: plain answer.
			const one = await h.post("/api/bots/pi/messages", { text: "run the tool", requestId: "t1" });
			assert.equal(one.status, 202);
			await until(
				async () => (await h.get("/api/bots/pi/messages")).json.busy === true,
				3000,
				"busy",
			);
			// While busy, a plain message queues behind the running turn (follow-up, like the CLI).
			const queued = await h.post("/api/bots/pi/messages", {
				text: "and then this",
				requestId: "t2",
			});
			assert.equal(queued.status, 202);
			await until(
				async () => {
					const page = await h.get("/api/bots/pi/messages");
					return (
						!page.json.busy &&
						page.json.entries.filter((e: Dto) => e.kind === "assistant").length >= 3
					);
				},
				8000,
				"both runs done",
			);

			const all = (await h.get("/api/bots/pi/messages")).json;
			assert.equal(all.nextBefore, undefined);
			const kinds = all.entries.map((e: Dto) => e.kind);
			assert.deepEqual(kinds.slice(0, 4), ["user", "assistant", "tool", "assistant"]);
			const ids = all.entries.map((e: Dto) => e.id);
			assert.deepEqual(
				ids,
				[...ids].sort((a, b) => a - b),
				"oldest first",
			);
			const assistant = all.entries[1];
			assert.equal(assistant.toolCalls[0].name, "slow");
			const tool = all.entries[2];
			assert.equal(tool.name, "slow");
			assert.equal(tool.ok, true);
			assert.equal(tool.text, "slept");
			assert.equal(tool.callId, assistant.toolCalls[0].callId);
			assert.deepEqual(
				all.entries.filter((e: Dto) => e.kind === "user").map((e: Dto) => e.text),
				["run the tool", "and then this"],
			);

			const newest = (await h.get("/api/bots/pi/messages?limit=2")).json;
			assert.equal(newest.entries.length, 2);
			assert.deepEqual(
				newest.entries.map((e: Dto) => e.id),
				ids.slice(-2),
			);
			assert.equal(typeof newest.nextBefore, "number");
			const older = (await h.get(`/api/bots/pi/messages?limit=2&before=${newest.nextBefore}`)).json;
			assert.deepEqual(
				older.entries.map((e: Dto) => e.id),
				ids.slice(-4, -2),
			);
			for (const bad of [
				"before=0",
				"before=abc",
				"before=-1",
				"limit=0",
				"limit=101",
				"limit=x",
			]) {
				assert.equal((await h.get(`/api/bots/pi/messages?${bad}`)).status, 400, bad);
			}
		},
		{
			slowToolMs: 400,
			responses: [
				(context) =>
					context.messages.at(-1)?.role === "toolResult"
						? fauxAssistantMessage("tool done")
						: fauxAssistantMessage(
								[{ type: "toolCall", id: "call-1", name: "slow", arguments: { ms: "400" } }],
								{ stopReason: "toolUse" },
							),
				fauxAssistantMessage("tool done"),
				fauxAssistantMessage("second run answer"),
			],
		},
	);
});

test("steer, abort, reset", async () => {
	await withServer(
		async (h) => {
			assert.equal(
				(await h.post("/api/bots/pi/steer", { text: "x" })).status,
				400,
				"requestId required",
			);
			await h.post("/api/bots/pi/messages", { text: "slow one", requestId: "s1" });
			await until(
				async () => (await h.get("/api/bots/pi/messages")).json.busy === true,
				3000,
				"busy",
			);
			const steer = await h.post("/api/bots/pi/steer", { text: "change course", requestId: "s2" });
			assert.equal(steer.status, 202);
			const abort = await h.post("/api/bots/pi/abort");
			assert.equal(abort.status, 200);
			assert.deepEqual(abort.json, { ok: true, stopped: [], notStopped: [] });
			await until(
				async () => (await h.get("/api/bots/pi/messages")).json.busy === false,
				5000,
				"idle",
			);

			const reset = await h.post("/api/bots/pi/reset", { note: "fresh start" });
			assert.equal(reset.status, 200);
			await until(
				async () =>
					(await h.get("/api/bots/pi/messages")).json.entries.some((e: Dto) => e.kind === "reset"),
				3000,
				"reset entry",
			);
			assert.equal((await h.post("/api/bots/pi/reset", { note: 5 })).status, 400);
		},
		{
			slowToolMs: 1000,
			responses: [
				fauxAssistantMessage(
					[{ type: "toolCall", id: "c", name: "slow", arguments: { ms: "1000" } }],
					{
						stopReason: "toolUse",
					},
				),
				fauxAssistantMessage("never mind"),
				fauxAssistantMessage("never mind"),
			],
		},
	);
});

test("memory import is owner-only, rejects a batch with a secret, and keeps shared notes across restart", async () => {
	const dataDir = tempDir();
	const now = () => 1700000000000;
	const answer = "- Likes tea\n- Prefers concise summaries";
	const notes = [
		{ id: "u1", text: "Likes tea", at: now() },
		{ id: "u2", text: "Prefers concise summaries", at: now() },
	];
	try {
		await withServer(
			async (h) => {
				assert.equal(
					(await h.request("POST", "/api/memory", { cookie: false, body: { text: answer } }))
						.status,
					401,
				);
				assert.equal(
					(await h.request("POST", "/api/memory", { proper: false, body: { text: answer } }))
						.status,
					403,
				);
				const secret = `sk-${randomBytes(24).toString("base64url")}`;
				const refused = await h.post("/api/memory", { text: `- Not saved\n- ${secret}` });
				assert.equal(refused.status, 400);
				assert.match(refused.json.error, /API key or token/);
				assert.equal(refused.text.includes(secret), false, "no secret in the response");
				assert.equal((await h.post("/api/memory", { text: "a".repeat(501) })).status, 400);
				assert.deepEqual((await h.get("/api/memory")).json.user, []);
				const saved = await h.post("/api/memory", { text: answer });
				assert.equal(saved.status, 200);
				assert.deepEqual(saved.json, { added: 2 });
				assert.deepEqual((await h.get("/api/memory")).json.user, notes);
			},
			{ dataDir, now },
		);
		await withServer(
			async (h) => {
				assert.deepEqual((await h.get("/api/memory")).json.user, notes);
				assert.deepEqual((await h.post("/api/memory", { text: answer })).json, { added: 0 });
			},
			{ dataDir, now },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("memory and usage", async () => {
	await withServer(
		async (h) => {
			assert.deepEqual((await h.get("/api/memory")).json, { user: [], bots: { pi: [] } });
			await h.bot.harness.commit(async (tx) => {
				const user = await tx.doc(UserMemoryDoc);
				user.notes.push({ id: "u1", text: "likes tea", at: 5, task: 42 });
			}, ctx);
			assert.deepEqual((await h.get("/api/memory")).json.user, [
				{ id: "u1", text: "likes tea", at: 5 },
			]);

			assert.equal((await h.get("/api/usage")).status, 200);
			await h.post("/api/bots/pi/messages", { text: "count me", requestId: "u1" });
			await until(
				async () => {
					const usage = (await h.get("/api/usage")).json;
					return Object.keys(usage.total.models).length > 0;
				},
				5000,
				"usage recorded",
			);
			const usage = (await h.get("/api/usage")).json;
			assert.ok(usage.total.models["test-faux/test-faux-1"]);
			assert.ok(usage.bots.pi.models["test-faux/test-faux-1"]);
			assert.deepEqual(Object.keys(usage.bots), ["pi"]);
		},
		{ responses: [fauxAssistantMessage(FAUX_ANSWER)] },
	);
});

test("entryDto: ask provenance, error answers, failed tool results, resets, hidden kinds", () => {
	const base = { conversationId: 1 as never };
	const ask: EntryRecord = {
		...base,
		id: 7 as EntryId,
		kind: ASK_ENTRY_KIND,
		data: { from: "researcher", question: "what is 2+2?" },
		model: [{ role: "user", content: "[from bot researcher] what is 2+2?", timestamp: 5 }],
	};
	assert.deepEqual(entryDto(ask), {
		id: 7,
		kind: "ask",
		from: "researcher",
		text: "what is 2+2?",
		at: 5,
	});
	assert.equal(UserEntry.is(ask), false);

	const reply: EntryRecord = {
		...base,
		id: 20 as EntryId,
		kind: ASK_REPLY_ENTRY_KIND,
		data: { from: "researcher", requestId: "ask-reply:7" },
		model: [
			{ role: "user", content: replyContent("researcher", "Four.\nHere's why."), timestamp: 6 },
		],
	};
	assert.deepEqual(entryDto(reply), {
		id: 20,
		kind: "ask-reply",
		from: "researcher",
		askId: 7,
		text: "Four.\nHere's why.",
		at: 6,
	});
	assert.equal(
		entryDto({ ...reply, data: { from: "researcher", requestId: "ask-reply:not-a-number" } })?.kind,
		"ask-reply",
	);

	const askCancelled: EntryRecord = {
		...base,
		id: 21 as EntryId,
		kind: ASK_CANCELLED_ENTRY_KIND,
		data: {
			from: "researcher",
			askRequest: "ask:98765",
			outcome: "stopped",
			question: "secret question text",
			at: 77,
		},
		model: [
			{
				role: "user",
				content: "[cancelled ask to bot researcher] the user stopped this request",
				timestamp: 77,
			},
		],
	};
	assert.deepEqual(entryDto(askCancelled), {
		id: 21,
		kind: "ask-cancelled",
		from: "researcher",
		outcome: "stopped",
		at: 77,
	});
	assert.equal(UserEntry.is(askCancelled), false);
	const dtoJson = JSON.stringify(entryDto(askCancelled));
	assert.doesNotMatch(dtoJson, /secret question text|ask:98765|stopped this request/);
	assert.deepEqual(entryDto({ ...askCancelled, data: {}, model: undefined }), {
		id: 21,
		kind: "ask-cancelled",
		from: "?",
		outcome: "not-stopped",
	});

	const failedTool: EntryRecord = {
		...base,
		id: 8 as EntryId,
		kind: "pi.tool-result",
		data: { diagnostics: [{ severity: "error", message: "boom" }] },
		model: [
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(2000) }],
				isError: true,
				timestamp: 1,
			},
		],
	};
	const dto = entryDto(failedTool);
	assert.deepEqual(dto, {
		id: 8,
		kind: "tool",
		callId: "c1",
		name: "bash",
		ok: false,
		text: "boom",
	});

	const longTool = {
		...failedTool,
		data: { diagnostics: [] },
		model: [{ ...failedTool.model?.[0], isError: false }],
	} as EntryRecord;
	const long = entryDto(longTool) as { text: string };
	assert.equal(long.text.length, 501, "tool text is shortened to 500 characters + ellipsis");

	assert.equal(entryDto({ ...base, id: 9 as EntryId, kind: "pi.system", model: [] }), undefined);
	assert.deepEqual(entryDto({ ...base, id: 10 as EntryId, kind: "pi.reset" }), {
		id: 10,
		kind: "reset",
	});
});

test("bots list: lastActivityAt, preview and failed come from the bot's own transcript and live state (bounded, per bot)", {
	timeout: 20000,
}, async () => {
	const answer = `# Done\n\n**All** [set](https://x.test) — ${"y".repeat(200)}`;
	await withServer(
		async (h) => {
			await h.post("/api/bots", { slug: "quiet", role: "Stays quiet." });
			const listed = async (slug: string) =>
				(await h.get("/api/bots")).json.bots.find((b: { slug: string }) => b.slug === slug);
			const before = await listed("pi");
			assert.equal(before.preview, "");
			assert.equal(before.failed, false);

			await h.post("/api/bots/pi/messages", { text: "do it", requestId: "act-1" });
			await until(async () => (await listed("pi")).preview !== "", 5000, "preview");
			const pi = await listed("pi");
			assert.match(
				pi.preview,
				/^Done All set — y+…$/,
				"markdown markers and the link target are gone",
			);
			assert.ok(
				pi.preview.length <= 81,
				`at most 80 characters + the ellipsis (${pi.preview.length})`,
			);
			assert.equal(pi.busy, false);
			assert.equal(pi.failed, false);
			const page = await h.get("/api/bots/pi/messages");
			const lastAnswer = page.json.entries.filter((e: Dto) => e.kind === "assistant").at(-1);
			assert.equal(pi.lastActivityAt, lastAnswer.at, "the time of its newest message");

			const quiet = await listed("quiet");
			assert.equal(quiet.preview, "", "another bot's transcript is not read into this one");
			assert.equal(quiet.failed, false);
			// The same fields come back from the create and hosts endpoints (one DTO).
			const hosts = await h.request("PUT", "/api/bots/pi/hosts", { body: { hosts: ["a.test"] } });
			assert.equal(hosts.json.bot.preview, pi.preview);
			assert.equal(hosts.json.bot.lastActivityAt, pi.lastActivityAt);
		},
		{ responses: [fauxAssistantMessage(answer)] },
	);
});

test("previewText: one plain line — markdown, links, fences and line breaks removed; cut at 80 characters", () => {
	assert.equal(previewText("Hello **world**"), "Hello world");
	assert.equal(previewText("# Title\n\n- one\n- two"), "Title one two");
	assert.equal(previewText("See [the docs](https://a.test/x) now"), "See the docs now");
	assert.equal(previewText("```ts\nconst a = 1;\n```\nafter"), "const a = 1; after");
	assert.equal(previewText("  spaced \n\n out  "), "spaced out");
	assert.equal(previewText(""), "");
	assert.equal(previewText("x".repeat(80)), "x".repeat(80), "exactly 80 is kept");
	assert.equal(previewText("x".repeat(81)), `${"x".repeat(80)}…`);
	assert.equal(
		previewText("<b>kept as text</b>"),
		"<b>kept as text</b>",
		"no HTML handling: clients escape",
	);
	assert.equal(
		previewText("edit my_file_name.py and 2*3"),
		"edit my_file_name.py and 2*3",
		"word-inner _ and * stay",
	);
	const emoji = previewText(`${"x".repeat(79)}😀😀`);
	assert.equal(emoji, `${"x".repeat(79)}😀…`, "the cut never splits a surrogate pair");
	// Hostile model output: bounded before any regex (was quadratic: seconds per list poll).
	const started = performance.now();
	for (const hostile of ["[".repeat(200_000), "[a](".repeat(50_000), "_".repeat(200_000)])
		previewText(hostile);
	assert.ok(performance.now() - started < 200, "linear in the preview size, not the answer size");
});

test("summarizeActivity: failed = the newest run ended without an answer for a real reason; a Stop, a reset or a running bot is not failed", () => {
	const none = summarizeActivity(undefined, [], 42);
	assert.deepEqual(none, {
		busy: false,
		failed: false,
		lastActivityAt: 42,
		lastActivityEntryId: 0,
		preview: "",
	});
	const live = (extra: Record<string, unknown>) => extra as never;
	const failure = (reason: string) => live({ runFailure: { taskId: 1, inputs: [], reason } });
	for (const reason of [
		"model_error",
		"faulted",
		"interrupted",
		"restart_limit",
		"turn_limit",
		"no_model",
	]) {
		assert.equal(summarizeActivity(failure(reason), [], 0).failed, true, reason);
	}
	for (const reason of ["aborted", "reset"]) {
		assert.equal(summarizeActivity(failure(reason), [], 0).failed, false, reason);
	}
	const running = summarizeActivity(
		live({
			run: { taskId: 2, inputs: [] },
			runFailure: { taskId: 1, inputs: [], reason: "model_error" },
		}),
		[],
		0,
	);
	assert.deepEqual([running.busy, running.failed], [true, false]);
});

test("summarizeActivity: newest time and newest answer with text, errors skipped, only the newest window is read", () => {
	const base = { conversationId: 1 as never };
	const assistant = (id: number, text: string, at: number, extra: Record<string, unknown> = {}) =>
		({
			...base,
			id: id as EntryId,
			kind: "pi.assistant",
			data: {},
			model: [{ role: "assistant", content: [{ type: "text", text }], timestamp: at, ...extra }],
		}) as unknown as EntryRecord;
	const user = (id: number, text: string, at: number) =>
		({
			...base,
			id: id as EntryId,
			kind: "pi.user",
			model: [{ role: "user", content: text, timestamp: at }],
		}) as unknown as EntryRecord;
	// newest first
	const entries = [
		user(4, "again", 400),
		assistant(3, "", 300, { stopReason: "error", errorMessage: "boom" }),
		assistant(2, "First answer", 200),
		user(1, "hi", 100),
	];
	const result = summarizeActivity(undefined, entries, 7);
	assert.equal(result.lastActivityAt, 400);
	assert.equal(result.lastActivityEntryId, 4);
	assert.equal(result.preview, "First answer", "an error answer is not a preview");
	// Only the newest ACTIVITY_WINDOW entries count: an answer further back is not read.
	const filler = Array.from({ length: ACTIVITY_WINDOW }, (_, i) => user(100 - i, "u", 900 - i));
	const old = summarizeActivity(undefined, [...filler, assistant(1, "too old", 50)], 7);
	assert.equal(old.preview, "");
	assert.equal(old.lastActivityAt, 900);
	assert.equal(old.lastActivityEntryId, 100);
	// "Start over": nothing before the newest reset reaches the sidebar row.
	const reset = { ...base, id: 5 as EntryId, kind: "pi.reset", data: {} } as unknown as EntryRecord;
	const afterReset = summarizeActivity(undefined, [reset, ...entries], 7);
	assert.equal(afterReset.preview, "");
	assert.equal(afterReset.lastActivityAt, 7);
	assert.equal(afterReset.lastActivityEntryId, 0);
});

test("POST /api/bots: a chosen avatar is validated (400) and comes back on the created bot and in the list; none = no field", async () => {
	await withServer(async (h) => {
		const made = await h.post("/api/bots", {
			slug: "blobby",
			role: "r",
			avatar: { shape: "heart", color: 7 },
		});
		assert.equal(made.status, 201);
		assert.deepEqual(made.json.bot.avatar, { shape: "heart", color: 7 });
		const listed = (await h.get("/api/bots")).json.bots as { slug: string; avatar?: unknown }[];
		assert.deepEqual(listed.find((bot) => bot.slug === "blobby")?.avatar, {
			shape: "heart",
			color: 7,
		});
		assert.deepEqual(
			listed.find((bot) => bot.slug === "pi")?.avatar,
			{ shape: "circle", color: 0 },
			"the first bot is seeded with its white circle (bots.ts SEEDED_AVATAR)",
		);
		const plain = await h.post("/api/bots", { slug: "plain", role: "r" });
		assert.equal("avatar" in plain.json.bot, false, "no avatar chosen: the field is absent");
		for (const avatar of [
			{ shape: "triangle", color: 0 },
			{ shape: "heart", color: 12 },
			{ shape: "heart", color: -1 },
			{ shape: "heart" },
			"heart",
		]) {
			const refused = await h.post("/api/bots", { slug: "refused", role: "r", avatar });
			assert.equal(refused.status, 400, JSON.stringify(avatar));
			assert.match(refused.json.error, /avatar/);
		}
		assert.deepEqual(
			((await h.get("/api/bots")).json.bots as { slug: string }[]).map((bot) => bot.slug),
			["pi", "blobby", "plain"],
			"a refused avatar creates no bot",
		);
	});
});

test("POST /api/bots: the role is optional — just a slug and a name gives the starter role; a given role is kept", async () => {
	await withServer(async (h) => {
		const bare = await h.post("/api/bots", { slug: "minty", name: "Minty" });
		assert.equal(bare.status, 201);
		assert.equal(
			bare.json.bot.role,
			"You are Minty, a new teammate. You help with anything until told otherwise.",
		);
		assert.deepEqual(bare.json.bot.hosts, [], "the default websites");
		assert.equal(bare.json.bot.hostsSource, "global");
		const nulled = await h.post("/api/bots", { slug: "nully", name: "Nully", role: null });
		assert.equal(nulled.status, 201);
		assert.match(nulled.json.bot.role, /^You are Nully, a new teammate\./);
		const given = await h.post("/api/bots", { slug: "given", name: "Given", role: "Reads." });
		assert.equal(given.json.bot.role, "Reads.");
	});
});

test("PATCH /api/bots/:slug { role }: saved (trimmed) and listed, any bot; empty, blank, too long, mistyped → 400; unknown 404; no Origin 403; alone or with other fields", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "minty", name: "Minty" });
		const saved = await h.request("PATCH", "/api/bots/minty", {
			body: { role: "  Keeps the fridge stocked.  " },
		});
		assert.equal(saved.status, 200);
		assert.equal(saved.json.bot.role, "Keeps the fridge stocked.");
		assert.equal(saved.json.bot.name, "Minty");
		const listed = (await h.get("/api/bots")).json.bots as { slug: string; role: string }[];
		assert.equal(listed.find((bot) => bot.slug === "minty")?.role, "Keeps the fridge stocked.");

		const both = await h.request("PATCH", "/api/bots/minty", {
			body: { name: "Mint", role: "Fresh." },
		});
		assert.deepEqual([both.json.bot.name, both.json.bot.role], ["Mint", "Fresh."]);

		for (const role of ["", "   ", 5, true, "x".repeat(MAX_ROLE_CHARS + 1)]) {
			const refused = await h.request("PATCH", "/api/bots/minty", { body: { role } });
			assert.equal(refused.status, 400, JSON.stringify(role).slice(0, 30));
			assert.match(refused.json.error, /role/);
		}
		const longest = "y".repeat(MAX_ROLE_CHARS);
		assert.equal(
			(await h.request("PATCH", "/api/bots/minty", { body: { role: longest } })).json.bot.role,
			longest,
		);
		const nothing = await h.request("PATCH", "/api/bots/minty", { body: {} });
		assert.equal(nothing.status, 400);
		assert.match(nothing.json.error, /"role"/);

		// The primary bot's role may be changed too (it only cannot be pinned or hidden).
		const pi = await h.request("PATCH", "/api/bots/pi", {
			body: { role: "You are Pi Bot. Be brief." },
		});
		assert.equal(pi.status, 200);
		assert.equal(pi.json.bot.role, "You are Pi Bot. Be brief.");
		assert.equal(
			(await h.request("PATCH", "/api/bots/pi", { body: { pinned: true } })).status,
			403,
		);

		assert.equal(
			(await h.request("PATCH", "/api/bots/ghost", { body: { role: "x" } })).status,
			404,
		);
		const noOrigin = await h.request("PATCH", "/api/bots/minty", {
			body: { role: "Sneaky." },
			proper: false,
		});
		assert.equal(noOrigin.status, 403, "CSRF semantics unchanged");
		assert.equal(
			((await h.get("/api/bots")).json.bots as { slug: string; role: string }[]).find(
				(bot) => bot.slug === "minty",
			)?.role,
			longest,
			"a refused patch changes nothing",
		);
	});
});

const CARD_ANSWER =
	"Which one?\n\n```?-card\nquestion: Pick a colour\nmulti: no\n- Red\n- Green\n- Something else\n```";

test("an answer that ends with a choice block: the DTO carries the card and the text without it (messages and stream); a plain answer has no card field", async () => {
	await withServer(
		async (h) => {
			const live = await h.sse("/api/bots/pi/stream");
			await h.post("/api/bots/pi/messages", { text: "ask me", requestId: "c-1" });
			await until(
				async () =>
					(await h.get("/api/bots/pi/messages")).json.entries.some(
						(e: Dto) => e.kind === "assistant",
					),
				5000,
				"the card answer",
			);
			const answer = (await h.get("/api/bots/pi/messages")).json.entries.find(
				(e: Dto) => e.kind === "assistant",
			);
			assert.equal(answer.text, "Which one?");
			assert.deepEqual(answer.card, {
				question: "Pick a colour",
				options: ["Red", "Green", "Something else"],
				multi: false,
			});
			const streamed = await live.waitFor((events) =>
				events.some((e) => e.data?.entries?.some((x: Dto) => x.kind === "assistant")),
			);
			const fromStream = streamed
				.flatMap((e) => e.data?.entries ?? [])
				.find((x: Dto) => x.kind === "assistant");
			assert.deepEqual(fromStream.card, answer.card, "the stream carries the same card");
			assert.equal(fromStream.text, "Which one?");
			live.close();

			// Answering = a normal message that names the answer entry it picks from.
			const picked = await h.post("/api/bots/pi/messages", {
				text: "Red",
				requestId: "c-2",
				answers: answer.id,
			});
			assert.equal(picked.status, 202);
			await until(
				async () => (await h.get("/api/bots/pi/messages")).json.busy === false,
				5000,
				"the second answer",
			);
			const entries = (await h.get("/api/bots/pi/messages")).json.entries as Dto[];
			const user = entries.filter((e) => e.kind === "user");
			assert.deepEqual(
				user.map((e) => [e.text, e.answers]),
				[
					["ask me", undefined],
					["Red", answer.id],
				],
			);
			const plain = entries.filter((e) => e.kind === "assistant").at(-1);
			assert.equal(plain?.text, "Fine.");
			assert.ok(!("card" in (plain ?? {})), "no card field on a plain answer");
		},
		{ responses: [fauxAssistantMessage(CARD_ANSWER), fauxAssistantMessage("Fine.")] },
	);
});

test("submit: `answers` must be the id of a message (a whole number from 1); nothing is sent when it is not", async () => {
	await withServer(async (h) => {
		for (const answers of [0, -4, 1.5, "7", null, true, [3], 2 ** 60]) {
			const reply = await h.post("/api/bots/pi/messages", {
				text: "Red",
				requestId: "bad-answers",
				answers,
			});
			assert.equal(reply.status, 400, JSON.stringify(answers));
			assert.match(reply.json.error, /"answers"/);
		}
		assert.equal(
			(await h.get("/api/bots/pi/messages")).json.entries.length,
			0,
			"nothing was submitted",
		);
	});
});

test("POST /api/bots without a role: the new bot greets first and proposes roles (a hidden app input, one answer with a card); with a role it stays quiet", async () => {
	await withServer(
		async (h) => {
			const created = await h.post("/api/bots", { slug: "jarvis", name: "Jarvis" });
			assert.equal(created.status, 201);
			await until(
				async () =>
					(await h.get("/api/bots/jarvis/messages")).json.entries.some(
						(e: Dto) => e.kind === "assistant",
					),
				5000,
				"the greeting",
			);
			const entries = (await h.get("/api/bots/jarvis/messages")).json.entries as Dto[];
			assert.deepEqual(
				entries.map((e) => e.kind),
				["assistant"],
				"no user message: the app's input is not shown",
			);
			assert.equal(entries[0]?.text, "Hi, I'm Jarvis.");
			assert.deepEqual((entries[0] as unknown as { card: { options: string[] } }).card.options, [
				"Personal assistant",
				"Something else",
			]);
			const given = await h.post("/api/bots", { slug: "quiet", name: "Quiet", role: "Reads." });
			assert.equal(given.status, 201);
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal((await h.get("/api/bots/quiet/messages")).json.entries.length, 0);
		},
		{
			responses: [
				fauxAssistantMessage(
					"Hi, I'm Jarvis.\n```?-card\nquestion: What should I do?\nmulti: yes\n- Personal assistant\n- Something else\n```",
				),
			],
		},
	);
});

test("computer: GET /api/bots/:slug/computer reports the bot's computer; 404 unknown; auth; read-only", async () => {
	await withServer(async (h) => {
		// Sandbox off (the test harness): the bot runs directly on this computer.
		const none = await h.get("/api/bots/pi/computer");
		assert.equal(none.status, 200);
		assert.deepEqual(none.json, { status: "none" });

		const unknown = await h.get("/api/bots/nobody/computer");
		assert.equal(unknown.status, 404);
		assert.match(unknown.json.error, /unknown bot/);

		assert.equal((await h.request("GET", "/api/bots/pi/computer", { cookie: false })).status, 401);
		assert.equal((await h.request("POST", "/api/bots/pi/computer", { body: {} })).status, 405);

		// The server asks the harness (slug passed through); it reports whatever the BotEnvs says.
		const asked: string[] = [];
		for (const status of ["asleep", "awake"] as const) {
			h.bot.computerStatus = (slug) => {
				asked.push(slug);
				return status;
			};
			assert.deepEqual((await h.get("/api/bots/pi/computer")).json, { status });
		}
		assert.deepEqual(asked, ["pi", "pi"]);
	});
});
