// Native Rex OSC 7501 emitter tests: wire formatting, sanitization, SeenStore subscriptions,
// commit-driven BotHarness lifecycle, lazy approval expiry, and real SQLite restart hydration.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type {
	CommitObservation,
	CommitPublication,
	ConversationId,
	Harness,
	Seq,
	TaskId,
} from "@earendil-works/pi-durable";
import { addApproval } from "../src/core/approval-store.ts";
import {
	botBySlug,
	createBot,
	deleteBot,
	ensureRoomConversation,
	updateBot,
} from "../src/core/bots.ts";
import { BrowserHandoffDoc } from "../src/core/browser.ts";
import type { BotHarness } from "../src/core/harness.ts";
import { JobDoc, JobIndexDoc } from "../src/core/job-store.ts";
import {
	attachOscStatus,
	formatOsc7501,
	type Osc7501Report,
	sanitizeOscText,
	shouldEmitOsc7501,
} from "../src/core/osc-7501.ts";
import { QUIET_SENTINEL } from "../src/core/routine-store.ts";
import { openSeenStore } from "../src/core/seen-store.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { tempDir, until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function parseOsc7501(seq: string): Record<string, string> {
	assert.ok(seq.startsWith("\x1b]7501;"), `expected OSC 7501 prefix: ${JSON.stringify(seq)}`);
	assert.ok(seq.endsWith("\x1b\\"), `expected ST suffix: ${JSON.stringify(seq)}`);
	const body = seq.slice("\x1b]7501;".length, -"\x1b\\".length);
	const out: Record<string, string> = {};
	for (const part of body.split(":")) {
		const eq = part.indexOf("=");
		assert.ok(eq > 0, `expected k=v pair, got ${JSON.stringify(part)}`);
		const key = part.slice(0, eq);
		const value = part.slice(eq + 1);
		out[key] =
			key === "title" || key === "msg" ? Buffer.from(value, "base64").toString("utf8") : value;
	}
	return out;
}

function makeFakeStream(isTTY = true) {
	const writes: string[] = [];
	const parsed = (): Record<string, string>[] => writes.map(parseOsc7501);
	return {
		stream: {
			isTTY,
			write(chunk: string) {
				writes.push(chunk);
				return true;
			},
		},
		writes,
		parsed,
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
}

test("shouldEmitOsc7501 obeys TTY, TERM=dumb, and PI_BOT_OSC_STATUS=0|1", () => {
	assert.equal(shouldEmitOsc7501({ isTTY: true }, {}), true);
	assert.equal(shouldEmitOsc7501({ isTTY: false }, {}), false);
	assert.equal(shouldEmitOsc7501({}, {}), false);
	assert.equal(shouldEmitOsc7501({ isTTY: true }, { TERM: "dumb" }), false);
	assert.equal(shouldEmitOsc7501({ isTTY: true }, { PI_BOT_OSC_STATUS: "0" }), false);
	assert.equal(shouldEmitOsc7501({ isTTY: false }, { PI_BOT_OSC_STATUS: "1" }), true);
	assert.equal(shouldEmitOsc7501({ isTTY: false }, { TERM: "dumb", PI_BOT_OSC_STATUS: "1" }), true);
});

test("sanitizeOscText strips control/format characters and truncates safely on UTF-8 boundaries", () => {
	assert.equal(sanitizeOscText("  \x1b[31mhello\x07\n\u202eworld\t  ", 100), "[31mhello world");
	assert.equal(sanitizeOscText("a\u200db", 100), "a b");

	// "a😀b" = 1 + 4 + 1 = 6 UTF-8 bytes; limit 4 keeps "a" without splitting the surrogate pair.
	const emoji = sanitizeOscText("a😀b", 4);
	assert.equal(emoji, "a");
	assert.ok(Buffer.byteLength(emoji, "utf8") <= 4);

	// Exact 5 bytes fits "a😀".
	assert.equal(sanitizeOscText("a😀b", 5), "a😀");

	// 3-byte UTF-8 chars ("é" = 2B, "中" = 3B).
	const cjk = sanitizeOscText("中文测试", 7);
	assert.equal(cjk, "中文");
	assert.ok(Buffer.byteLength(cjk, "utf8") <= 7);
	assert.equal(sanitizeOscText("hello", 0), "");
});

test("formatOsc7501 validates syntax, id/app/state, blocked-only kind, never emits progress, and bounds bytes", () => {
	const ok = formatOsc7501({
		state: "blocked",
		id: "scout",
		app: "pot",
		kind: "auth",
		title: "Scout\nBot",
		msg: "Needs sign-in",
	});
	assert.ok(ok);
	assert.deepEqual(parseOsc7501(ok), {
		state: "blocked",
		id: "scout",
		app: "pot",
		kind: "auth",
		title: "Scout Bot",
		msg: "Needs sign-in",
	});

	// Never emits kind unless state === "blocked", and never emits progress.
	const nonBlocked = formatOsc7501({
		state: "working",
		kind: "permission",
		progress: 50,
	} as Osc7501Report & { progress: number });
	assert.ok(nonBlocked);
	assert.deepEqual(parseOsc7501(nonBlocked), { state: "working" });
	assert.equal(nonBlocked.includes("progress"), false);

	// Invalid ids return undefined and never fall back to root.
	for (const badId of [
		"",
		"bad:id",
		"bad;id",
		"bad space",
		"a".repeat(33),
		"a/b/c/d/e/f/g/h/i",
		`${"a".repeat(30)}/${"b".repeat(30)}/${"c".repeat(30)}/${"d".repeat(30)}/${"e".repeat(10)}`,
	]) {
		assert.equal(formatOsc7501({ state: "working", id: badId }), undefined, badId);
	}

	assert.equal(formatOsc7501({ state: "working", app: "bad:app" }), undefined);
	assert.equal(formatOsc7501({ state: "working", app: "a".repeat(33) }), undefined);
	assert.equal(formatOsc7501({ state: "bogus" as Osc7501Report["state"] }), undefined);

	// Title clamped to 192 UTF-8 bytes, msg clamped to 2048 UTF-8 bytes, total <= 4096 bytes.
	const oversized = formatOsc7501({
		state: "working",
		id: "pi",
		app: "pot",
		title: "中".repeat(100),
		msg: "😀".repeat(700),
	});
	assert.ok(oversized);
	assert.ok(Buffer.byteLength(oversized, "utf8") <= 4096);
	const decoded = parseOsc7501(oversized);
	assert.ok(Buffer.byteLength(decoded.title ?? "", "utf8") <= 192);
	assert.ok(Buffer.byteLength(decoded.msg ?? "", "utf8") <= 2048);
});

test("SeenStore.subscribe fires on advance/drop, ignores stale advances, and catches listener errors", () => {
	const dir = tempDir();
	const store = openSeenStore(dir);
	try {
		const seen: { target: string; entryId: number | undefined }[] = [];
		const unsubBad = store.subscribe(() => {
			throw new Error("boom");
		});
		const unsub = store.subscribe((target, entryId) => {
			seen.push({ target, entryId });
		});

		assert.equal(store.advance("pi", 5), true);
		assert.equal(store.advance("pi", 5), false);
		assert.equal(store.advance("pi", 3), false);
		store.drop("missing");
		store.drop("pi");
		unsub();
		unsubBad();
		assert.equal(store.advance("pi", 10), true);

		assert.deepEqual(seen, [
			{ target: "pi", entryId: 5 },
			{ target: "pi", entryId: undefined },
		]);
	} finally {
		store.close?.();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus returns a silent no-op handle when shouldEmitOsc7501 is false", async () => {
	const dir = tempDir();
	try {
		const bot = await openFauxBot(dir, { responses: [fauxAssistantMessage("ok")] });
		try {
			const fake = makeFakeStream(false);
			const osc = await attachOscStatus(bot, { stream: fake.stream, env: {} });
			const sub = await bot.root.submit({ type: "input", content: "hi" }, ctx);
			await sub.wait(ctx);
			await flushMicrotasks();
			osc.markSeen("pi");
			osc.fail("Server failed");
			osc.clear();
			osc.close();
			assert.deepEqual(fake.writes, []);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus tracks working -> done, error, ignored abort, SeenStore clearing, dedupe, clear, and fail", async () => {
	const dir = tempDir();
	try {
		const fake = makeFakeStream(true);
		const bot = await openFauxBot(dir, {
			slowToolMs: 50,
			responses: [
				fauxAssistantMessage([fauxToolCall("slow", { ms: "50" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done text"),
			],
		});
		try {
			const osc = await attachOscStatus(bot, {
				stream: fake.stream,
				env: { PI_BOT_OSC_STATUS: "1" },
			});
			try {
				// Root idle on attach.
				assert.deepEqual(fake.parsed(), [{ state: "idle", app: "pot", title: "Pot", msg: "Idle" }]);

				// 1. Working (Thinking -> Running tool) -> done (Finished), deduped.
				const s1 = await bot.root.submit(
					{ type: "input", content: "run tool", requestId: "t:1" },
					ctx,
				);
				await s1.wait(ctx);
				await flushMicrotasks();

				const states = fake.parsed();
				assert.ok(
					states.some((r) => r.id === "pi" && r.state === "working" && r.msg === "Running tool"),
					`missing Running tool: ${JSON.stringify(states)}`,
				);
				assert.deepEqual(states.slice(-2), [
					{ state: "done", id: "pi", title: "Pi Bot", msg: "Finished" },
					{ state: "done", app: "pot", title: "Pot", msg: "Finished" },
				]);

				// Dedupe: no duplicate identical sequences adjacent to each other.
				for (let i = 1; i < fake.writes.length; i++) {
					assert.notEqual(fake.writes[i], fake.writes[i - 1]);
				}

				// 2. SeenStore.advance clears done -> idle (child clear, root idle).
				const countBeforeSeen = fake.writes.length;
				bot.notifications.seen.advance("pi", 1);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().slice(countBeforeSeen), [
					{ state: "clear", id: "pi" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);

				// 3. Model error -> unseen error ("Didn't finish"), cleared by markSeen.
				bot.faux.setResponses([
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "secret api_key=12345" }),
				]);
				const countBeforeErr = fake.writes.length;
				const s2 = await bot.root.submit({ type: "input", content: "fail", requestId: "t:2" }, ctx);
				await s2.wait(ctx);
				await flushMicrotasks();
				const errEvents = fake.parsed().slice(countBeforeErr);
				assert.deepEqual(errEvents.slice(-2), [
					{ state: "error", id: "pi", title: "Pi Bot", msg: "Didn't finish" },
					{ state: "error", app: "pot", title: "Pot", msg: "Didn't finish" },
				]);
				assert.equal(fake.writes.join("").includes("api_key"), false);

				osc.markSeen("pi");
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "idle",
					app: "pot",
					title: "Pot",
					msg: "Idle",
				});

				// 4. Aborted run is ignored (returns to idle, not error).
				bot.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("slow", { ms: "2000" })], { stopReason: "toolUse" }),
				]);
				const s3 = await bot.root.submit(
					{ type: "input", content: "abort me", requestId: "t:3" },
					ctx,
				);
				await until(
					() => fake.parsed().some((r) => r.state === "working" && r.msg === "Running tool"),
					5000,
					"working before abort",
				);
				await bot.root.abort(ctx);
				await s3.wait(ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "idle",
					app: "pot",
					title: "Pot",
					msg: "Idle",
				});

				// 5. fail() emits closed-vocabulary root error; clear() clears children then root.
				bot.faux.setResponses([fauxAssistantMessage("ok")]);
				const s4 = await bot.root.submit({ type: "input", content: "ok", requestId: "t:4" }, ctx);
				await s4.wait(ctx);
				await flushMicrotasks();

				const beforeClear = fake.writes.length;
				osc.clear();
				assert.deepEqual(fake.parsed().slice(beforeClear), [
					{ state: "clear", id: "pi" },
					{ state: "clear", app: "pot" },
				]);

				osc.fail("Server failed");
				assert.deepEqual(fake.parsed().at(-1), {
					state: "error",
					app: "pot",
					title: "Pot",
					msg: "Server failed",
				});
			} finally {
				osc.close();
			}
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus tracks blocked (permission, auth, browser handoff), lazy expiry timer, jobs, and deleteBot", async () => {
	const dir = tempDir();
	const timers = new FakeTimers();
	timers.now = 1_000_000;
	try {
		const fake = makeFakeStream(true);
		const bot = await openFauxBot(dir, { now: () => timers.now });
		try {
			const osc = await attachOscStatus(bot, {
				stream: fake.stream,
				env: { PI_BOT_OSC_STATUS: "1" },
				now: () => timers.now,
				setTimer: timers.setTimer,
			});
			try {
				const { bot: scout } = await createBot(bot.harness, {
					slug: "scout",
					name: "Scout",
					role: "Researcher",
					dataDir: bot.dataDir,
				});
				await flushMicrotasks();

				// 1. Expiring egress approval -> blocked(permission) -> lazy timer expires -> idle.
				await bot.harness.commit(
					(tx) =>
						addApproval(tx, scout.conversationId, {
							bot: "scout",
							origin: "bot",
							kind: "egress",
							host: "api.example.com",
							method: "POST",
							pathPreview: "/secret-path",
							argsHash: "",
							expiresAt: timers.now + 5000,
							at: timers.now,
							task: 1,
							callId: "c1",
						}),
					ctx,
				);
				await flushMicrotasks();
				assert.equal(timers.pending, 1);
				assert.deepEqual(fake.parsed().slice(-2), [
					{
						state: "blocked",
						id: "scout",
						title: "Scout",
						kind: "permission",
						msg: "Waiting for approval",
					},
					{
						state: "blocked",
						app: "pot",
						title: "Pot",
						kind: "permission",
						msg: "Waiting for approval",
					},
				]);
				assert.equal(fake.writes.join("").includes("example.com"), false);

				// 2. Login approval on pi outranks permission on scout at root (auth > permission).
				await bot.harness.commit(
					(tx) =>
						addApproval(tx, bot.root.id, {
							bot: "pi",
							origin: "chat",
							kind: "login",
							host: "mail.example.com",
							method: "LOGIN",
							pathPreview: "mail.example.com",
							argsHash: "item-1",
							expiresAt: 0,
							at: timers.now,
							task: 2,
							callId: "c2",
						}),
					ctx,
				);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "blocked",
					app: "pot",
					title: "Pot",
					kind: "auth",
					msg: "Needs sign-in",
				});

				// Cancel pi's login card -> root drops back to scout's permission card.
				await bot.approvals.cancelFor("pi", bot.root.id);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "blocked",
					app: "pot",
					title: "Pot",
					kind: "permission",
					msg: "Waiting for approval",
				});

				// Advance fake timer past scout's approval expiry -> clears blocked -> idle without polling.
				await timers.advance(5000);
				assert.equal(timers.pending, 0);
				assert.deepEqual(fake.parsed().slice(-2), [
					{ state: "clear", id: "scout" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);

				// 3. BrowserHandoffDoc ("2fa" -> auth, "captcha" -> permission).
				await bot.harness.commit(async (tx) => {
					const doc = await tx.doc(BrowserHandoffDoc);
					doc.pending.scout = {
						botKey: "scout",
						conversationId: String(scout.conversationId),
						reason: "2fa",
						message: "Enter secret 2FA code",
						url: "https://bank.example.com",
						at: timers.now,
					};
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "blocked",
					app: "pot",
					title: "Pot",
					kind: "auth",
					msg: "Needs sign-in",
				});
				assert.equal(fake.writes.join("").includes("bank.example.com"), false);

				await bot.harness.commit(async (tx) => {
					const doc = await tx.doc(BrowserHandoffDoc);
					delete doc.pending.scout;
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "idle",
					app: "pot",
					title: "Pot",
					msg: "Idle",
				});

				// 4. Job transitions: running -> needs-you -> quiet done (idle) -> non-quiet done -> seen -> deleted bot.
				await bot.harness.commit(async (tx) => {
					const index = await tx.doc(JobIndexDoc, scout.conversationId);
					index.ids.push("j1");
					index.activeIds.push("j1");
					const job = await tx.doc(JobDoc, scout.conversationId, "j1", "j1");
					job.bot = "scout";
					job.kind = "routine";
					job.status = "running";
					job.title = "Secret job title";
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "working",
					app: "pot",
					title: "Pot",
					msg: "Running background job",
				});
				assert.equal(fake.writes.join("").includes("Secret job title"), false);

				await bot.harness.commit(async (tx) => {
					const job = await tx.doc(JobDoc, scout.conversationId, "j1", "j1");
					job.status = "done";
					job.summary = QUIET_SENTINEL;
					const index = await tx.doc(JobIndexDoc, scout.conversationId);
					index.activeIds = [];
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "idle",
					app: "pot",
					title: "Pot",
					msg: "Idle",
				});

				// Bot rename updates child title when non-idle; deleteBot emits state=clear:id=scout.
				await updateBot(bot.harness, "scout", { name: "Scout Two" });
				await bot.harness.commit(async (tx) => {
					const index = await tx.doc(JobIndexDoc, scout.conversationId);
					index.ids.push("j2");
					index.activeIds.push("j2");
					const job = await tx.doc(JobDoc, scout.conversationId, "j2", "j2");
					job.bot = "scout";
					job.kind = "user";
					job.status = "done";
					job.summary = "Real report";
					index.activeIds = [];
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-2), {
					state: "done",
					id: "scout",
					title: "Scout Two",
					msg: "Finished",
				});

				const beforeDelete = fake.writes.length;
				await deleteBot(bot, "scout");
				await flushMicrotasks();
				assert.equal(await botBySlug(bot.harness, "scout"), undefined);
				assert.deepEqual(fake.parsed().slice(beforeDelete), [
					{ state: "clear", id: "scout" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);
			} finally {
				osc.close();
			}
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus hydrates pending approvals across a real SQLite close and reopen", async () => {
	const dir = tempDir();
	const now = 2_000_000;
	try {
		const first = await openFauxBot(dir, { now: () => now });
		try {
			await first.harness.commit(
				(tx) =>
					addApproval(tx, first.root.id, {
						bot: "pi",
						origin: "chat",
						kind: "egress",
						host: "api.example.com",
						method: "POST",
						pathPreview: "/submit",
						argsHash: "",
						expiresAt: 0,
						at: now,
						task: 9,
						callId: "c9",
					}),
				ctx,
			);
		} finally {
			await first.close();
		}

		const second = await openFauxBot(dir, { now: () => now });
		try {
			const fake = makeFakeStream(true);
			const osc = await attachOscStatus(second, {
				stream: fake.stream,
				env: { PI_BOT_OSC_STATUS: "1" },
				now: () => now,
			});
			try {
				assert.deepEqual(fake.parsed(), [
					{
						state: "blocked",
						id: "pi",
						title: "Pi Bot",
						kind: "permission",
						msg: "Waiting for approval",
					},
					{
						state: "blocked",
						app: "pot",
						title: "Pot",
						kind: "permission",
						msg: "Waiting for approval",
					},
				]);
			} finally {
				osc.close();
			}
		} finally {
			await second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi-bot trace CLI subcommand skips OSC 7501 emission even when PI_BOT_OSC_STATUS=1", async () => {
	const dir = tempDir();
	try {
		const seed = await openFauxBot(dir);
		await seed.close();
		const cli = path.resolve("src/cli.ts");
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
			(resolve) => {
				const child = spawn(process.execPath, [cli, "trace", dir], {
					env: {
						PATH: process.env.PATH ?? "",
						PI_BOT_OSC_STATUS: "1",
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => {
					stdout += chunk;
				});
				child.stderr.on("data", (chunk) => {
					stderr += chunk;
				});
				child.on("exit", (code) => resolve({ code, stdout, stderr }));
			},
		);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(result.stdout.includes("\x1b]7501;"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus defers queueConvLookup out of advance and avoids stale replay", async () => {
	const dir = tempDir();
	try {
		const bot = await openFauxBot(dir);
		try {
			const fake = makeFakeStream(true);
			let observer:
				| { advance: (pub: CommitPublication, context: typeof ctx) => void; end: () => void }
				| undefined;
			let inAdvance = false;
			let syncSnapshotsDuringAdvance = 0;
			let resolveLookup: ((val: { slug: string } | undefined) => void) | undefined;

			const origSnapshot = bot.harness.snapshot.bind(bot.harness);
			const wrappedHarness = {
				...bot.harness,
				observeCommits(obs: NonNullable<typeof observer>): CommitObservation {
					observer = obs;
					return { detach: () => {} };
				},
				snapshot(token: unknown, ...rest: unknown[]) {
					if (inAdvance) syncSnapshotsDuringAdvance++;
					if (
						typeof token === "object" &&
						token !== null &&
						"kind" in token &&
						(token as { kind: string }).kind === "pibot.binding"
					) {
						return new Promise<{ slug: string } | undefined>((resolve) => {
							resolveLookup = resolve;
						});
					}
					return (origSnapshot as (...args: unknown[]) => Promise<unknown>)(token, ...rest);
				},
			} as unknown as Harness;

			const wrappedBot: BotHarness = {
				...bot,
				harness: wrappedHarness,
			};

			const osc = await attachOscStatus(wrappedBot, {
				stream: fake.stream,
				env: { PI_BOT_OSC_STATUS: "1" },
			});
			try {
				assert.ok(observer);
				const unknownConv = 999 as unknown as ConversationId;
				const taskId = 77 as unknown as TaskId;

				// 1. Commit with pi.live for unknown conversation must NOT call snapshot synchronously in advance.
				inAdvance = true;
				observer.advance(
					{
						seq: 1 as unknown as Seq,
						changes: [
							{
								type: "document",
								kind: "change",
								record: {
									id: "d1" as never,
									kind: "pi.live",
									createdAt: 1 as unknown as Seq,
									scope: { kind: "conversation", conversationId: unknownConv },
									history: "latest",
									fork: "initial",
								},
								conversationId: unknownConv,
								version: 1,
								value: { run: { taskId, inputs: [], turns: 0 } },
								ops: [],
							},
						],
					},
					ctx,
				);
				inAdvance = false;
				assert.equal(syncSnapshotsDuringAdvance, 0);

				// 2. Before async lookup finishes, a second commit binds unknownConv -> pi (Pass 1) and
				// finishes the run (Pass 2): queued callback drains before Pass 2, so final state is done, not working!
				const beforeSecond = fake.writes.length;
				inAdvance = true;
				observer.advance(
					{
						seq: 2 as unknown as Seq,
						changes: [
							{
								type: "document",
								kind: "change",
								record: {
									id: "d2" as never,
									kind: "pi.live",
									createdAt: 1 as unknown as Seq,
									scope: { kind: "conversation", conversationId: unknownConv },
									history: "latest",
									fork: "initial",
								},
								conversationId: unknownConv,
								version: 1,
								value: {},
								ops: [],
							},
							{
								type: "document",
								kind: "change",
								record: {
									id: "d3" as never,
									kind: "pibot.binding",
									createdAt: 1 as unknown as Seq,
									scope: { kind: "conversation", conversationId: unknownConv },
									history: "latest",
									fork: "initial",
								},
								conversationId: unknownConv,
								version: 1,
								value: { slug: "pi" },
								ops: [],
							},
						],
					},
					ctx,
				);
				inAdvance = false;
				assert.equal(syncSnapshotsDuringAdvance, 0);

				// Even if a late async snapshot resolves afterwards, it must not replay stale state.
				resolveLookup?.({ slug: "pi" });
				await flushMicrotasks();

				assert.deepEqual(fake.parsed().slice(beforeSecond), [
					{ state: "done", id: "pi", title: "Pi Bot", msg: "Finished" },
					{ state: "done", app: "pot", title: "Pot", msg: "Finished" },
				]);
			} finally {
				osc.close();
			}
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("attachOscStatus handles routineNotify always/silent, room seen clearing, and idle deleteBot", async () => {
	const dir = tempDir();
	try {
		const fake = makeFakeStream(true);
		const bot = await openFauxBot(dir, {
			responses: [fauxAssistantMessage("direct answer"), fauxAssistantMessage("room answer")],
		});
		try {
			const osc = await attachOscStatus(bot, {
				stream: fake.stream,
				env: { PI_BOT_OSC_STATUS: "1" },
			});
			try {
				// 1. Routine with quiet: true + routineNotify: "always" emits done ("Finished").
				await bot.harness.commit(async (tx) => {
					const index = await tx.doc(JobIndexDoc, bot.root.id);
					index.ids.push("r-always");
					index.activeIds.push("r-always");
					const job = await tx.doc(JobDoc, bot.root.id, "r-always", "r-always");
					job.bot = "pi";
					job.kind = "routine";
					job.quiet = true;
					job.routineNotify = "always";
					job.source = "routine:r1";
					job.status = "done";
					job.summary = "Report ready";
					index.activeIds = [];
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().slice(-2), [
					{ state: "done", id: "pi", title: "Pi Bot", msg: "Finished" },
					{ state: "done", app: "pot", title: "Pot", msg: "Finished" },
				]);
				osc.markSeen("pi");
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "idle",
					app: "pot",
					title: "Pot",
					msg: "Idle",
				});

				// 2. Failed silent scheduled routine transitions working -> idle without emitting error.
				await bot.harness.commit(async (tx) => {
					const index = await tx.doc(JobIndexDoc, bot.root.id);
					index.ids.push("r-silent");
					index.activeIds.push("r-silent");
					const job = await tx.doc(JobDoc, bot.root.id, "r-silent", "r-silent");
					job.bot = "pi";
					job.kind = "routine";
					job.quiet = true;
					job.routineNotify = "silent";
					job.source = "routine:r2";
					job.status = "running";
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().at(-1), {
					state: "working",
					app: "pot",
					title: "Pot",
					msg: "Running background job",
				});

				const beforeSilentFail = fake.writes.length;
				await bot.harness.commit(async (tx) => {
					const job = await tx.doc(JobDoc, bot.root.id, "r-silent", "r-silent");
					job.status = "failed";
					job.error = "model_error";
					const index = await tx.doc(JobIndexDoc, bot.root.id);
					index.activeIds = [];
				}, ctx);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().slice(beforeSilentFail), [
					{ state: "clear", id: "pi" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);

				// 3. Group chat room outcome vs 1:1 outcome cleared independently by seen.advance.
				const roomConvId = await bot.harness.commit(
					(tx) => ensureRoomConversation(tx, "pi", "r1"),
					ctx,
				);
				assert.ok(roomConvId);
				const roomConv = await bot.harness.conversation(roomConvId, ctx);
				assert.ok(roomConv);

				const sDirect = await bot.root.submit(
					{ type: "input", content: "1:1 msg", requestId: "d:1" },
					ctx,
				);
				await sDirect.wait(ctx);
				const sRoom = await roomConv.submit(
					{ type: "input", content: "room msg", requestId: "rm:1" },
					ctx,
				);
				await sRoom.wait(ctx);
				await flushMicrotasks();
				assert.equal(fake.parsed().at(-1)?.state, "done");

				// Viewing room:r1 clears room:r1 only; 1:1 "pi" remains done!
				const beforeRoomSeen = fake.writes.length;
				bot.notifications.seen.advance("room:r1", 1);
				await flushMicrotasks();
				assert.equal(fake.writes.length, beforeRoomSeen);

				// Viewing 1:1 "pi" now clears "pi" -> idle.
				bot.notifications.seen.advance("pi", 1);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().slice(-2), [
					{ state: "clear", id: "pi" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);

				// Room-only outcome clears completely when seen.advance("room:r1", ...) fires.
				bot.faux.setResponses([fauxAssistantMessage("room again")]);
				const sRoom2 = await roomConv.submit(
					{ type: "input", content: "room msg 2", requestId: "rm:2" },
					ctx,
				);
				await sRoom2.wait(ctx);
				await flushMicrotasks();
				assert.equal(fake.parsed().at(-1)?.state, "done");

				bot.notifications.seen.advance("room:r1", 2);
				await flushMicrotasks();
				assert.deepEqual(fake.parsed().slice(-2), [
					{ state: "clear", id: "pi" },
					{ state: "idle", app: "pot", title: "Pot", msg: "Idle" },
				]);

				// 4. Deleting a never-emitted idle bot emits NO state=clear:id=ghost.
				await createBot(bot.harness, {
					slug: "ghost",
					name: "Ghost",
					role: "Idle bot",
					dataDir: bot.dataDir,
				});
				await flushMicrotasks();
				const beforeGhostDelete = fake.writes.length;
				await deleteBot(bot, "ghost");
				await flushMicrotasks();
				assert.equal(fake.writes.length, beforeGhostDelete);
			} finally {
				osc.close();
			}
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
