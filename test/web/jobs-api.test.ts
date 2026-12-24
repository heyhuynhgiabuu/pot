// Jobs S5: exercise the owner-facing endpoints through the real authenticated HTTP router.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TaskId } from "@earendil-works/pi-durable";
import { defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createBot } from "../../src/core/bots.ts";
import { scriptedFauxResponses } from "../helpers/faux-bot.ts";
import { type SseClient, until, withServer } from "./helpers.ts";

test("Jobs API scopes reads and writes to the owner and URL bot, keeps owner follow-up, and settles Stop", async () => {
	await withServer(
		async (h) => {
			const ctx = BACKGROUND_CONTEXT;
			await createBot(h.bot.harness, { slug: "scout", name: "Scout" });
			const start = (title: string) =>
				h.bot.harness.commit(
					(tx) =>
						h.bot.jobs.ops.start(
							tx,
							h.bot.root.id,
							{ title, prompt: "Do the background work." },
							title,
						),
					ctx,
				);
			const first = await start("Research");
			const route = `/api/bots/pi/jobs/${first}`;
			await until(async () => {
				const job = await h.bot.jobs.ops.read(h.bot.root.id, first);
				const task = job && (await h.bot.harness.getTask(job.task as TaskId, ctx));
				return (
					task?.state.status === "running" &&
					(task.state.checkpoint as { phase: string }).phase === "await"
				);
			});
			const second = await start("Queued work");
			const follow = { message: "Include the dates.", requestId: "owner-1" };
			const active = await h.get("/api/jobs");
			const counted = active.json as { active: number; running: { id: string }[] };
			assert.equal(counted.active, 2);
			assert.deepEqual(counted.running.map((row) => row.id).sort(), ["j1", "j2"]);
			const panel = await h.get("/api/bots/pi/jobs");
			assert.deepEqual(
				panel.json.jobs.map((job: { status: string }) => job.status),
				["running", "queued"],
			);
			assert.ok(panel.json.jobs[0].cardEntry > 0);
			for (const suffix of ["", "/transcript", "/receipt"]) {
				assert.equal((await h.request("GET", route + suffix, { cookie: false })).status, 401);
				assert.equal((await h.get(`/api/bots/scout/jobs/${first}${suffix}`)).status, 404);
			}
			assert.equal((await h.request("GET", "/api/jobs", { cookie: false })).status, 401);
			assert.equal((await h.request("GET", "/api/bots/pi/jobs", { cookie: false })).status, 401);
			assert.equal((await h.get(`/api/bots/pi/jobs/${second}/transcript`)).status, 404);
			for (const suffix of ["/stop", "/follow-up"]) {
				assert.equal(
					(await h.request("POST", route + suffix, { body: follow, cookie: false })).status,
					401,
				);
				assert.equal(
					(await h.request("POST", route + suffix, { body: follow, proper: false })).status,
					403,
				);
				assert.equal(
					(
						await h.request("POST", route + suffix, {
							body: follow,
							headers: { Origin: "https://elsewhere.example" },
						})
					).status,
					403,
				);
				assert.equal((await h.post(`/api/bots/scout/jobs/${first}${suffix}`, follow)).status, 404);
				assert.equal(
					(
						await h.request("POST", route + suffix, {
							headers: { "Content-Type": "text/plain" },
							raw: "invalid",
						})
					).status,
					415,
				);
				assert.equal(
					(
						await h.request("POST", route + suffix, {
							headers: { "Sec-Fetch-Site": "cross-site" },
							body: follow,
						})
					).status,
					403,
				);
			}
			for (const invalid of [
				{ ...follow, message: " " },
				{ ...follow, message: 1 },
				{ ...follow, message: "a".repeat(16_001) },
				{ ...follow, requestId: "slash/id" },
				{ message: follow.message },
			])
				assert.equal((await h.post(`${route}/follow-up`, invalid)).status, 400);
			assert.equal((await h.post(`/api/bots/pi/jobs/${second}/follow-up`, follow)).status, 409);
			assert.equal((await h.post(`${route}/follow-up`, follow)).status, 200);
			assert.equal(
				(await h.post(`${route}/follow-up`, follow)).status,
				200,
				"an identical request is safe to retry",
			);
			assert.equal((await h.post(`/api/bots/pi/jobs/${second}/stop`)).json.job.status, "cancelled");
			await until(async () => (await h.get(route)).json.job.status === "done");
			const completed = await h.get(`${route}/transcript`);
			assert.equal(completed.status, 200);
			assert.equal(
				completed.json.entries.filter(
					(entry: { kind: string; text?: string }) =>
						entry.kind === "user" && entry.text === follow.message,
				).length,
				1,
			);
			assert.equal(
				(await h.post(`${route}/follow-up`, { ...follow, requestId: "owner-late" })).status,
				409,
			);
			assert.deepEqual((await h.get("/api/jobs")).json, { active: 0, running: [] });
			const unpaged = completed.json.entries;
			let before: number | undefined;
			const paged = [];
			do {
				const response = await h.get(
					`${route}/transcript?limit=2${before === undefined ? "" : `&before=${before}`}`,
				);
				assert.equal(response.status, 200);
				assert.ok(response.json.entries.length <= 2);
				const cutoff = before;
				if (cutoff !== undefined)
					assert.ok(response.json.entries.every((entry: { id: number }) => entry.id < cutoff));
				paged.unshift(...response.json.entries);
				before = response.json.nextBefore;
			} while (before !== undefined);
			assert.ok(unpaged.length > 2);
			assert.deepEqual(paged, unpaged);
			assert.equal((await h.get(`${route}/transcript?before=-1`)).status, 400);
		},
		{
			responses: [...scriptedFauxResponses(), fauxAssistantMessage("Dates included.")],
			slowToolMs: 500,
		},
	);
});

test("jobs with the same ID are scoped to the bot for transcript, receipt and Stop", async () => {
	await withServer(
		async (h) => {
			const ctx = BACKGROUND_CONTEXT;
			const { conversation } = await createBot(h.bot.harness, { slug: "scout", name: "Scout" });
			for (const [parent, label] of [
				[h.bot.root.id, "Pi job"],
				[conversation.id, "Scout job"],
			] as const) {
				const id = await h.bot.harness.commit(
					(tx) => h.bot.jobs.ops.start(tx, parent, { title: label, prompt: label }, "same-source"),
					ctx,
				);
				assert.equal(id, "j1");
				await until(async () => {
					const job = await h.bot.jobs.ops.read(parent, id);
					return job?.status === (label === "Pi job" ? "done" : "running");
				});
				if (label === "Pi job")
					await until(async () => {
						const wake = await h.bot.harness.commit(
							(tx) => tx.submissionByRequest(parent, `job:${id}:wake`),
							ctx,
						);
						return (
							wake?.status === "done" && !(await h.bot.harness.snapshot(LiveDoc, parent, ctx))?.run
						);
					});
			}
			const pi = "/api/bots/pi/jobs/j1";
			const scout = "/api/bots/scout/jobs/j1";
			await until(async () => (await h.get(`${scout}/transcript`)).text.includes("Scout job"));
			const piTranscript = await h.get(`${pi}/transcript`);
			const scoutTranscript = await h.get(`${scout}/transcript`);
			assert.match(piTranscript.text, /Pi job/);
			assert.doesNotMatch(piTranscript.text, /Scout job/);
			assert.match(scoutTranscript.text, /Scout job/);
			assert.doesNotMatch(scoutTranscript.text, /Pi job/);
			const piReceipt = await h.get(`${pi}/receipt`);
			assert.equal(piReceipt.status, 200);
			assert.deepEqual(piReceipt.json.receipt.commands, [
				{ name: "bash", preview: "printf pi-only" },
			]);
			const scoutReceipt = await h.get(`${scout}/receipt`);
			assert.equal(scoutReceipt.status, 200);
			assert.deepEqual(scoutReceipt.json.receipt.commands, []);
			assert.equal((await h.post(`${scout}/stop`)).json.job.status, "cancelled");
			assert.equal((await h.get(pi)).json.job.status, "done");
			for (const malformed of ["j0", "j01", "job1", "j1234567890123456", "j1%2Fextra"]) {
				const route = `/api/bots/pi/jobs/${malformed}`;
				for (const suffix of ["", "/receipt", "/transcript", "/stream"])
					assert.equal((await h.get(route + suffix)).status, 404, route + suffix);
				for (const suffix of ["/stop", "/follow-up"])
					assert.equal((await h.post(route + suffix)).status, 404, route + suffix);
			}
		},
		{
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: "printf pi-only" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Pi finished."),
				fauxAssistantMessage("Job reported."),
				...scriptedFauxResponses(),
			],
			slowToolMs: 1000,
		},
	);
});

test("Job stream SSE enforces auth/ownership/404, streams snapshot + update + Last-Event-ID, and honors stream cap", async () => {
	let releaseGate: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		releaseGate = resolve;
	});
	const gateExtension = defineExtension({
		name: "test-job-stream-gate",
		tools: [
			defineTool({
				name: "hold_job",
				description: "Block the test job until the test releases the gate.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => {
					await gate;
					return { output: [{ type: "text", text: "released" }] };
				},
			}),
		],
	});
	await withServer(
		async (h) => {
			let stream: SseClient | undefined;
			let resumed: SseClient | undefined;
			try {
				const ctx = BACKGROUND_CONTEXT;
				await createBot(h.bot.harness, { slug: "scout", name: "Scout" });
				const start = (title: string) =>
					h.bot.harness.commit(
						(tx) =>
							h.bot.jobs.ops.start(tx, h.bot.root.id, { title, prompt: "Stream job." }, title),
						ctx,
					);
				const id = await start("Streamed");
				const streamPath = `/api/bots/pi/jobs/${id}/stream`;

				assert.equal((await h.request("GET", streamPath, { cookie: false })).status, 401);
				assert.equal((await h.get(`/api/bots/scout/jobs/${id}/stream`)).status, 404);

				await until(
					async () => ((await h.bot.jobs.ops.read(h.bot.root.id, id))?.conversation ?? 0) > 0,
				);
				// Start a second job while `id` holds the gate so it stays queued with conversation === 0.
				const queuedId = await start("Still queued");
				const queuedJob = await h.bot.jobs.ops.read(h.bot.root.id, queuedId);
				assert.equal(queuedJob?.conversation, 0);
				assert.equal((await h.get(`/api/bots/pi/jobs/${queuedId}/stream`)).status, 404);
				assert.equal(
					(await h.post(`/api/bots/pi/jobs/${queuedId}/stop`)).json.job.status,
					"cancelled",
				);

				// Verify skipSessionRefresh: job stream responses must not emit Set-Cookie.
				const setCookie = await new Promise<unknown>((resolve, reject) => {
					const req = http.get(
						`${h.web.url}${streamPath}`,
						{ headers: { Cookie: h.cookie } },
						(res) => {
							const header = res.headers["set-cookie"];
							res.destroy();
							req.destroy();
							resolve(header);
						},
					);
					req.on("error", reject);
				});
				assert.equal(setCookie, undefined);
				await until(() => h.web.stats().streams === 0, 3000, "header check stream closed");

				stream = await h.sse(streamPath);
				assert.equal(stream.status, 200);
				await stream.waitFor((events) => events.some((e) => e.event === "snapshot"));
				// Second stream hits maxStreams: 1
				assert.equal((await h.get(streamPath)).status, 503);

				releaseGate?.();
				await stream.waitFor((events) =>
					events
						.flatMap((e) => e.data?.entries ?? [])
						.some(
							(entry: { kind: string; text?: string }) =>
								entry.kind === "assistant" && entry.text === "Live job answer.",
						),
				);
				const lastId = stream.events.findLast((e) => e.id !== undefined)?.id;
				assert.ok(lastId);
				stream.close();
				stream = undefined;
				await until(() => h.web.stats().streams === 0, 3000, "job stream closed");

				resumed = await h.sse(streamPath, { "Last-Event-ID": lastId });
				await resumed.waitFor((events) => events.some((e) => e.event === "snapshot"));
				assert.deepEqual(resumed.events[0]?.data.entries, []);
				assert.equal(resumed.events[0]?.id, lastId);
				resumed.close();
				resumed = undefined;
				await until(() => h.web.stats().streams === 0, 3000, "resumed stream closed");

				// PUT /api/bots/:slug/job-model enforces auth, 503 without subscriptions, and allows clearing
				assert.equal(
					(
						await h.request("PUT", "/api/bots/pi/job-model", {
							body: { model: null },
							cookie: false,
						})
					).status,
					401,
				);
				assert.equal(
					(
						await h.request("PUT", "/api/bots/pi/job-model", {
							body: { provider: "nope", modelId: "nope" },
						})
					).status,
					503,
				);
				const clearRes = await h.request("PUT", "/api/bots/pi/job-model", {
					body: { model: null },
				});
				assert.equal(clearRes.status, 200);
				assert.equal(clearRes.json.bot.jobModel, undefined);

				await until(async () => {
					const job = await h.bot.jobs.ops.read(h.bot.root.id, id);
					if (job?.status !== "done") return false;
					const wake = await h.bot.harness.commit(
						(tx) => tx.submissionByRequest(h.bot.root.id, `job:${id}:wake`),
						ctx,
					);
					return (
						wake?.status === "done" &&
						!(await h.bot.harness.snapshot(LiveDoc, h.bot.root.id, ctx))?.run
					);
				});
			} finally {
				releaseGate?.();
				stream?.close();
				resumed?.close();
			}
		},
		{
			maxStreams: 1,
			extensions: [gateExtension],
			responses: [
				fauxAssistantMessage([fauxToolCall("hold_job", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Live job answer."),
				fauxAssistantMessage("Job reported."),
				...scriptedFauxResponses(),
			],
		},
	);
});
