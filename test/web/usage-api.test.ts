// Usage & Billing over HTTP (src/web/api.ts usageReportApi / spendLimitApi / setSpendLimitApi, submitApi's refusal):
// the week's report, the limit's validation and storage, and a message refused by the limit with its card in the chat.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { UnknownBotError } from "../../src/core/bots.ts";
import { getOwnerTimezone } from "../../src/core/routine-store.ts";
import { localDay } from "../../src/core/schedule.ts";
import { botSpendLimitApi } from "../../src/web/api.ts";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "../helpers/faux-bot.ts";
import { newScript, openRoomsBot } from "../helpers/rooms-bot.ts";
import { type Harnessed, httpRequest, signIn, tempDir, until, withServer } from "./helpers.ts";

/** Put one API-key call of `cost` dollars into today's ledger (the faux provider itself always reports $0). */
async function spend(h: Harnessed, cost: number, bot = "pi"): Promise<void> {
	const day = localDay(Date.now(), await getOwnerTimezone(h.bot.harness));
	h.bot.usage.ledger().append({
		day,
		bot,
		provider: FAUX_PROVIDER,
		model: FAUX_MODEL_ID,
		source: "chat",
		billing: "api",
		input: 100,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		cost,
		calls: 1,
	});
}

test("GET /api/usage/report: this week by bot and model, with names and the limit; another week by `from`; junk is 400", async () => {
	await withServer(async (h) => {
		await spend(h, 1.5);
		const report = await h.get("/api/usage/report");
		assert.equal(report.status, 200);
		assert.equal(report.json.total.cost, 1.5);
		assert.equal(report.json.byBot[0].slug, "pi");
		assert.equal(report.json.names.pi.length > 0, true);
		assert.equal(report.json.byModel[0].billing, "api");
		assert.equal(report.json.days.length, 7);
		assert.equal(report.json.limit.monthlyUsd, null);
		const earlier = await h.get(`/api/usage/report?from=2020-01-08`);
		assert.equal(earlier.json.from, "2020-01-06", "the Monday of that week");
		assert.equal(earlier.json.total.calls, 0);
		for (const from of ["2026-13-01", "yesterday", "2026-02-30"])
			assert.equal((await h.get(`/api/usage/report?from=${from}`)).status, 400, from);
	});
});

test("PUT /api/settings/spend-limit: a dollar amount or null; anything else is 400; the value is rounded to cents and kept", async () => {
	await withServer(async (h) => {
		const set = await h.request("PUT", "/api/settings/spend-limit", {
			body: { monthlyUsd: 12.345 },
		});
		assert.equal(set.status, 200);
		assert.equal(set.json.monthlyUsd, 12.35);
		assert.equal((await h.get("/api/settings/spend-limit")).json.monthlyUsd, 12.35);
		for (const monthlyUsd of [0, 0.001, -1, "10", 2_000_000, true])
			assert.equal(
				(await h.request("PUT", "/api/settings/spend-limit", { body: { monthlyUsd } })).status,
				400,
				String(monthlyUsd),
			);
		const off = await h.request("PUT", "/api/settings/spend-limit", { body: { monthlyUsd: null } });
		assert.equal(off.json.monthlyUsd, null);
		assert.equal(off.json.reached, false);
	});
});

test("a message while the limit is reached: 409 in plain words, nothing submitted, one spend-limit card in the chat", async () => {
	await withServer(async (h) => {
		await spend(h, 3);
		await h.request("PUT", "/api/settings/spend-limit", { body: { monthlyUsd: 2 } });
		const sent = await h.post("/api/bots/pi/messages", { text: "hello", requestId: "u-1" });
		assert.equal(sent.status, 409);
		assert.match(sent.json.error, /monthly spend limit/);
		assert.match(sent.json.error, /Settings › Usage/);
		await until(async () =>
			(await h.get("/api/bots/pi/messages")).json.entries.some(
				(entry: { kind: string }) => entry.kind === "spend-limit",
			),
		);
		const { entries } = (await h.get("/api/bots/pi/messages")).json;
		assert.equal(
			entries.filter((entry: { kind: string }) => entry.kind === "user").length,
			0,
			"the message was not submitted",
		);
		const card = entries.find((entry: { kind: string }) => entry.kind === "spend-limit");
		assert.equal(card.limitUsd, 2);
		assert.equal(card.spent, 3);
		assert.match(card.resetsOn, /^\d{4}-\d{2}-01$/);

		// A retry of a message accepted before the limit was reached is not new work: it finds its first submission.
		await h.request("PUT", "/api/settings/spend-limit", { body: { monthlyUsd: null } });
		const first = await h.post("/api/bots/pi/messages", { text: "earlier", requestId: "u-2" });
		assert.equal(first.status, 202);
		await h.request("PUT", "/api/settings/spend-limit", { body: { monthlyUsd: 2 } });
		const retry = await h.post("/api/bots/pi/messages", { text: "earlier", requestId: "u-2" });
		assert.equal(retry.status, 202);
		assert.equal(retry.json.submissionId, first.json.submissionId);
	});
});

test("PUT /api/bots/:slug/spend-limit: a dollar amount or null; anything else is 400; unknown bot is 404; value rounded to cents and kept", async () => {
	await withServer(async (h) => {
		const initial = await h.get("/api/bots/pi/spend-limit");
		assert.equal(initial.status, 200);
		assert.equal(initial.json.weeklyUsd, null);
		assert.equal(initial.json.warned, false);
		assert.equal(initial.json.reached, false);
		assert.equal((await h.get("/api/bots/ghost/spend-limit")).status, 404);
		assert.equal(
			(await h.request("PUT", "/api/bots/ghost/spend-limit", { body: { weeklyUsd: 5 } })).status,
			404,
		);

		const set = await h.request("PUT", "/api/bots/pi/spend-limit", {
			body: { weeklyUsd: 12.345 },
		});
		assert.equal(set.status, 200);
		assert.equal(set.json.weeklyUsd, 12.35);
		assert.equal((await h.get("/api/bots/pi/spend-limit")).json.weeklyUsd, 12.35);
		assert.equal((await h.get("/api/usage/report")).json.botLimits.pi.weeklyUsd, 12.35);

		for (const weeklyUsd of [0, 0.001, -1, "10", 2_000_000, true])
			assert.equal(
				(await h.request("PUT", "/api/bots/pi/spend-limit", { body: { weeklyUsd } })).status,
				400,
				String(weeklyUsd),
			);

		const off = await h.request("PUT", "/api/bots/pi/spend-limit", { body: { weeklyUsd: null } });
		assert.equal(off.status, 200);
		assert.equal(off.json.weeklyUsd, null);
		assert.equal(off.json.reached, false);
	});
});

test("a message while a bot's weekly limit is reached: 409 in plain words, nothing submitted, one weekly-limit card in the chat", async () => {
	await withServer(async (h) => {
		await spend(h, 3);
		await h.request("PUT", "/api/bots/pi/spend-limit", { body: { weeklyUsd: 2 } });
		const sent = await h.post("/api/bots/pi/messages", { text: "hello", requestId: "w-u-1" });
		assert.equal(sent.status, 409);
		assert.match(sent.json.error, /weekly spend limit/);
		assert.match(sent.json.error, /Usage settings/);
		await until(async () =>
			(await h.get("/api/bots/pi/messages")).json.entries.some(
				(entry: { kind: string }) => entry.kind === "weekly-limit",
			),
		);
		const { entries } = (await h.get("/api/bots/pi/messages")).json;
		assert.equal(
			entries.filter((entry: { kind: string }) => entry.kind === "user").length,
			0,
			"the message was not submitted",
		);
		const card = entries.find((entry: { kind: string }) => entry.kind === "weekly-limit");
		assert.equal(card.bot, "pi");
		assert.equal(card.limitUsd, 2);
		assert.equal(card.spent, 3);
		assert.match(card.resetsOn, /^\d{4}-\d{2}-\d{2}$/);

		// A retry of a message accepted before the weekly limit was reached is not new work: it finds its first submission.
		await h.request("PUT", "/api/bots/pi/spend-limit", { body: { weeklyUsd: null } });
		const first = await h.post("/api/bots/pi/messages", { text: "earlier", requestId: "w-u-2" });
		assert.equal(first.status, 202);
		await h.request("PUT", "/api/bots/pi/spend-limit", { body: { weeklyUsd: 2 } });
		const retry = await h.post("/api/bots/pi/messages", { text: "earlier", requestId: "w-u-2" });
		assert.equal(retry.status, 202);
		assert.equal(retry.json.submissionId, first.json.submissionId);
	});
});

test("group chat: POST /api/rooms/:id/messages refuses up front with 409 when monthly or addressed bot weekly limit is reached, and keeps idempotent retries", async () => {
	const dataDir = tempDir();
	const bot = await openRoomsBot(dataDir, { script: newScript() });
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		rooms: bot.rooms,
		auth,
		host: "127.0.0.1",
		port: 0,
		log: () => {},
	});
	const cookie = await signIn(web);
	const req = (method: string, reqPath: string, body?: unknown) => {
		const raw = body === undefined ? undefined : JSON.stringify(body);
		const headers: Record<string, string> = { Cookie: cookie };
		if (method !== "GET") {
			headers.Origin = web.url;
			headers["Content-Type"] = "application/json";
			if (raw !== undefined) headers["Content-Length"] = String(Buffer.byteLength(raw));
		}
		return httpRequest(`${web.url}${reqPath}`, method, headers, raw);
	};
	try {
		const created = await req("POST", "/api/bots", {
			slug: "scout",
			name: "Scout",
			role: "Scout.",
		});
		assert.equal(created.status, 201);
		const made = await req("POST", "/api/rooms", { title: "Team", members: ["pi", "scout"] });
		assert.equal(made.status, 201);
		const roomId = made.json.room.id as string;

		// Accept one message before setting a limit so we can verify idempotent retry after limit trips.
		const before = await req("POST", `/api/rooms/${roomId}/messages`, {
			text: "before limit",
			requestId: "r-u-1",
		});
		assert.equal(before.status, 202);

		// Monthly limit reached: new message refused with 409, nothing added to room log.
		const day = localDay(Date.now(), await getOwnerTimezone(bot.harness));
		bot.usage.ledger().append({
			day,
			bot: "pi",
			provider: FAUX_PROVIDER,
			model: FAUX_MODEL_ID,
			source: "chat",
			billing: "api",
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			cost: 3,
			calls: 1,
		});
		await req("PUT", "/api/settings/spend-limit", { monthlyUsd: 2 });
		const refusedMonthly = await req("POST", `/api/rooms/${roomId}/messages`, {
			text: "blocked monthly",
			requestId: "r-u-2",
		});
		assert.equal(refusedMonthly.status, 409);
		assert.match(refusedMonthly.json.error, /monthly spend limit/);
		const logAfterMonthly = (await req("GET", `/api/rooms/${roomId}/messages`)).json.entries;
		assert.equal(
			logAfterMonthly.some((e: { text?: string }) => e.text === "blocked monthly"),
			false,
			"refused message was not appended to room log",
		);

		// Retry of the already-accepted requestId still returns 202 duplicate: true.
		const retry = await req("POST", `/api/rooms/${roomId}/messages`, {
			text: "before limit",
			requestId: "r-u-1",
		});
		assert.equal(retry.status, 202);
		assert.equal(retry.json.duplicate, true);

		// Turn off monthly limit; set pi's weekly limit only.
		await req("PUT", "/api/settings/spend-limit", { monthlyUsd: null });
		await req("PUT", "/api/bots/pi/spend-limit", { weeklyUsd: 2 });
		const refusedWeekly = await req("POST", `/api/rooms/${roomId}/messages`, {
			text: "default goes to pi",
			requestId: "r-u-3",
		});
		assert.equal(refusedWeekly.status, 409);
		assert.match(refusedWeekly.json.error, /weekly spend limit/);

		// Addressing an unblocked bot (@Scout) is accepted even while pi is at its weekly limit.
		const allowedScout = await req("POST", `/api/rooms/${roomId}/messages`, {
			text: "@Scout can you check?",
			requestId: "r-u-4",
		});
		assert.equal(allowedScout.status, 202);
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("botSpendLimitApi maps UnknownBotError from usage.botLimit to 404", async () => {
	await withServer(async (h) => {
		const fakeBot = {
			...h.bot,
			usage: {
				...h.bot.usage,
				botLimit: async (slug: string) => {
					throw new UnknownBotError(slug);
				},
			},
		};
		await assert.rejects(
			botSpendLimitApi(fakeBot, "pi"),
			(error: Error & { status?: number }) => error.status === 404,
		);
	});
});
