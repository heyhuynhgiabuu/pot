// Always-on runtime evals (Stage 2A & 2B): MCP schema guardrails, ToolNamespace.pending non-blocking behavior,
// compact task API discovery, non-blocking connectorRestoreWaitMs, pi-images fit/idle-release, SQLite notify/seen
// durability, push outbox retry/shutdown/backup secrecy, signal-driven job slot wakeups, and voice bridge idempotency.
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	AgentDoc,
	defineExtension,
	defineTool,
	type TaskId,
	ToolResultEntry,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createBackup } from "../src/core/backup.ts";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import { compactTaskApiCatalog } from "../src/core/connectors.ts";
import {
	connectorExtensionName,
	normalizeConnectorToolSchema,
} from "../src/core/connectors-store.ts";
import { readJob } from "../src/core/job-store.ts";
import { openNotifyDb } from "../src/core/notify-db.ts";
import {
	createNotifyPolicy,
	DEFAULT_REPLY_COOLDOWN_MS,
	type NotifyEvent,
} from "../src/core/notify-policy.ts";
import { openNotifyStore } from "../src/core/notify-store.ts";
import { createPush } from "../src/core/push.ts";
import { runBotHarnessBridge, voiceBridgeRequestId } from "../src/core/voice-live.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const MINIMAL_JPEG_B64 =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

function tempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Eval 2A-1: undeclarable MCP schema guarded; pending namespace does not block unrelated tools; unavailable settles cleanly; compactTaskApiCatalog handles pending", async () => {
	const badSchema = {
		type: "object",
		properties: {
			$vectorSearch: { type: "string" },
			"StartTime<": { type: "string" },
		},
	};
	const normalized = normalizeConnectorToolSchema(badSchema, ["model", "tools"]);
	assert.deepEqual(normalized.callers, ["tools"]);
	assert.equal(normalized.declarable, false);

	const goodSchema = {
		type: "object",
		properties: { query: { type: "string" } },
	};
	const declarable = normalizeConnectorToolSchema(goodSchema, ["model", "tools"]);
	assert.deepEqual(declarable.callers, ["model", "tools"]);
	assert.equal(declarable.declarable, true);

	let releaseMcp!: () => void;
	const mcpGate = new Promise<void>((resolve) => {
		releaseMcp = resolve;
	});
	const slowServer = http.createServer((_req, res) => {
		void mcpGate.then(() => {
			res.writeHead(503, { "Content-Type": "text/plain" });
			res.end("unavailable");
		});
	});
	await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
	const addr = slowServer.address();
	assert.ok(addr && typeof addr === "object");
	const slowUrl = `http://127.0.0.1:${addr.port}/mcp`;

	const dir = tempDir("pibot-eval-2a1-");
	const bot = await openFauxBot(dir, {
		connectors: {
			servers: [{ name: "slow-mcp", url: slowUrl }],
			retryDelaysMs: [60_000],
		},
	});
	try {
		const installPromise = bot.connectors
			.install("pi", { server: "slow-mcp", tools: { ping: "read" } })
			.catch(() => {});
		await new Promise((r) => setTimeout(r, 40));

		const extName = connectorExtensionName("slow-mcp", "pi");
		await bot.harness.commit(async (tx) => {
			const agent = await tx.doc(AgentDoc, bot.root.id);
			if (Array.isArray(agent.extensions)) {
				if (!agent.extensions.includes(extName)) agent.extensions.push(extName);
			} else {
				const added = new Set(agent.extensions?.add ?? []);
				added.add(extName);
				agent.extensions = { ...(agent.extensions ?? {}), add: [...added] };
			}
		}, ctx);

		// compactTaskApiCatalog must handle a pending namespace cleanly within maxChars.
		const agent = await bot.root.agent(ctx);
		const catalog = compactTaskApiCatalog(agent, undefined, 1_500);
		assert.ok(catalog === undefined || catalog.length <= 1_500);

		// Unrelated tool (`memory`) runs immediately while `slow-mcp` is connecting.
		bot.faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("memory", { action: "add", scope: "bot", text: "pending-ok" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Unrelated tool finished."),
		]);
		await (await bot.root.submit({ type: "input", content: "Save a note" }, ctx)).wait(ctx);

		releaseMcp();
		await installPromise;
		const status = bot.connectors.status("pi").find((s) => s.server === "slow-mcp");
		assert.equal(
			status?.state,
			"unavailable",
			"failed connector must record unavailable state, not stay pending",
		);
	} finally {
		releaseMcp();
		await bot.close();
		await new Promise<void>((resolve) => slowServer.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Eval 2A-2: non-blocking connectorRestoreWaitMs avoids head-of-line blocking, deadlock on setBotConnectors, and hung close()", async () => {
	const connDir = tempDir("pibot-eval-2a2-");
	let hangMcp = false;
	const makeMcpHandler = (name: string, shouldHang: () => boolean) =>
		http.createServer((req, res) => {
			if (shouldHang()) return;
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(chunk as Buffer));
			req.on("end", () => {
				let body: { id?: unknown; method?: string } = {};
				try {
					body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
						id?: unknown;
						method?: string;
					};
				} catch {
					// ignore
				}
				res.writeHead(200, { "content-type": "application/json" });
				if (body.method === "initialize") {
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								protocolVersion: "2025-03-26",
								capabilities: { tools: {} },
								serverInfo: { name, version: "1" },
							},
						}),
					);
				} else if (body.method === "tools/list") {
					res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
				} else {
					res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
				}
			});
		});
	const hungServer = makeMcpHandler("hung-mcp", () => hangMcp);
	const healthyServer = makeMcpHandler("healthy-mcp", () => false);
	await new Promise<void>((resolve) => hungServer.listen(0, "127.0.0.1", resolve));
	await new Promise<void>((resolve) => healthyServer.listen(0, "127.0.0.1", resolve));
	const hungAddr = hungServer.address();
	const healthyAddr = healthyServer.address();
	assert.ok(hungAddr && typeof hungAddr === "object");
	assert.ok(healthyAddr && typeof healthyAddr === "object");
	const servers = [
		{ name: "hung-mcp", url: `http://127.0.0.1:${hungAddr.port}/mcp` },
		{ name: "healthy-mcp", url: `http://127.0.0.1:${healthyAddr.port}/mcp` },
	];
	try {
		const setup = await openFauxBot(connDir, {
			connectors: { servers, requestTimeoutMs: 2_000, retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(setup, "pi", [
				{ server: "hung-mcp", tools: {} },
				{ server: "healthy-mcp", tools: {} },
			]);
		} finally {
			await setup.close();
		}
		hangMcp = true;

		const startMs = Date.now();
		const bot = await openFauxBot(connDir, {
			connectorRestoreWaitMs: 250,
			connectors: { servers, requestTimeoutMs: 5_000, retryDelaysMs: [] },
			responses: [
				fauxAssistantMessage(
					[fauxToolCall("memory", { action: "add", scope: "bot", text: "fast-start" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Unrelated tool ran immediately."),
			],
		});
		const openElapsedMs = Date.now() - startMs;
		try {
			assert.ok(
				openElapsedMs < 1_500,
				`openBotHarness with connectorRestoreWaitMs: 250 must not wait for hung MCP (took ${openElapsedMs}ms)`,
			);
			const healthyStatus = bot.connectors.status("pi").find((s) => s.server === "healthy-mcp");
			assert.equal(
				healthyStatus?.state,
				"ready",
				"healthy-mcp must not be head-of-line blocked by hung-mcp on the same bot",
			);
			await (await bot.root.submit({ type: "input", content: "Save note" }, ctx)).wait(ctx);

			// Removing hung-mcp via setBotConnectors must succeed immediately (withBotLock not held across handshake).
			const mutateStart = Date.now();
			await setBotConnectors(bot, "pi", [{ server: "healthy-mcp", tools: {} }]);
			const mutateElapsed = Date.now() - mutateStart;
			assert.ok(
				mutateElapsed < 1_000,
				`setBotConnectors must not block behind hung restore (took ${mutateElapsed}ms)`,
			);
		} finally {
			const closeStartMs = Date.now();
			await bot.close();
			const closeElapsedMs = Date.now() - closeStartMs;
			assert.ok(
				closeElapsedMs < 2_500,
				`bot.close() must abort in-flight MCP restore without hanging (took ${closeElapsedMs}ms)`,
			);
		}
	} finally {
		hungServer.closeAllConnections?.();
		hungServer.close();
		healthyServer.closeAllConnections?.();
		healthyServer.close();
		rmSync(connDir, { recursive: true, force: true });
	}
});

test("Eval 2A-3: pi-images fits top-level tool images via createFitImagesExtension and fires onImagesDropped after idle", async () => {
	const dir = tempDir("pibot-eval-2a3-");
	let droppedCount = 0;
	const imgTool = defineExtension({
		name: "test-img-tool",
		tools: [
			defineTool({
				name: "emit_test_images",
				description: "Emit one valid JPEG and one corrupt image.",
				parameters: obj({}),
				replay: "safe",
				execute: async () => ({
					output: [
						{ type: "image", mimeType: "image/jpeg", data: MINIMAL_JPEG_B64 },
						{
							type: "image",
							mimeType: "image/png",
							data: Buffer.from("not-a-valid-png").toString("base64"),
						},
					],
				}),
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		extensions: [imgTool],
		onImagesDropped: () => {
			droppedCount += 1;
		},
		responses: [
			fauxAssistantMessage([fauxToolCall("emit_test_images", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("Processed images."),
		],
	});
	try {
		await (await bot.root.submit({ type: "input", content: "Emit images" }, ctx)).wait(ctx);
		const entries = (await bot.root.entries({ order: "descending" }, 10, undefined, ctx)).items;
		const toolEntry = entries.find((e) => ToolResultEntry.is(e));
		assert.ok(toolEntry && ToolResultEntry.is(toolEntry), "expected tool result entry");
		const rawContent = toolEntry.model?.[0]?.content;
		assert.ok(Array.isArray(rawContent), "expected array content on tool result");
		const images = rawContent.filter((c) => c.type === "image");
		const texts = rawContent.filter((c) => c.type === "text");
		assert.equal(images.length, 1, "valid JPEG survives createFitImagesExtension");
		assert.equal(images[0]?.mimeType, "image/jpeg");
		assert.ok(texts.length >= 1, "corrupt image must be replaced with an omission note");

		// Wait past idleMs (1_000ms) for `pi-images` WASM instance release callback.
		const deadline = Date.now() + 3_500;
		while (droppedCount === 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 100));
		}
		assert.ok(droppedCount >= 1, "expected onImagesDropped to fire after idle timeout");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeSubscriber() {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return {
		p256dh: ecdh.getPublicKey().toString("base64url"),
		auth: randomBytes(16).toString("base64url"),
	};
}

test("Eval 2B-1: notify-db handles cross-thread lock contention, tie-breaks equal-timestamp eviction deterministically, and persists dedupe/cooldowns", async () => {
	const dir = tempDir("pibot-eval-2b1-");
	try {
		const stateDir = path.join(dir, "state");
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });

		// Concurrent fresh-dir WAL opens across worker threads must succeed via busy_timeout instead of SQLITE_BUSY.
		const openOutboxWorker = () =>
			new Promise<void>((resolve, reject) => {
				const worker = new Worker(
					`
					import { workerData, parentPort } from "node:worker_threads";
					import { openPushOutboxDb } from workerData.modUrl;
					const db = openPushOutboxDb(workerData.stateDir);
					db.close();
					parentPort.postMessage("ok");
					`.replace(
						"from workerData.modUrl;",
						`from ${JSON.stringify(new URL("../src/core/notify-db.ts", import.meta.url).href)};`,
					),
					{ eval: true, workerData: { stateDir } },
				);
				worker.once("error", reject);
				worker.once("exit", (code) => {
					if (code === 0) resolve();
					else reject(new Error(`worker exited ${code}`));
				});
			});
		await Promise.all([openOutboxWorker(), openOutboxWorker()]);

		// Hold BEGIN IMMEDIATE on notify.sqlite in a worker for 150ms while the main thread opens & sets WAL via busy_timeout.
		const seedDb = openNotifyDb(stateDir);
		seedDb.close();
		let lockerReady!: () => void;
		const locked = new Promise<void>((resolve) => {
			lockerReady = resolve;
		});
		const lockerDone = new Promise<void>((resolve, reject) => {
			const worker = new Worker(
				`
				import { DatabaseSync } from "node:sqlite";
				import { parentPort, workerData } from "node:worker_threads";
				const db = new DatabaseSync(workerData.dbPath);
				db.exec("BEGIN IMMEDIATE");
				parentPort.postMessage("locked");
				await new Promise((r) => setTimeout(r, 150));
				db.exec("COMMIT");
				db.close();
				`,
				{ eval: true, workerData: { dbPath: path.join(stateDir, "notify.sqlite") } },
			);
			worker.on("message", (msg) => {
				if (msg === "locked") lockerReady();
			});
			worker.once("error", reject);
			worker.once("exit", (code) => {
				if (code === 0) resolve();
				else reject(new Error(`locker exited ${code}`));
			});
		});
		await locked;
		const contendedDb = openNotifyDb(stateDir);
		contendedDb.setSeen("pi", 1, 1_800_000_000_000);
		contendedDb.close();
		await lockerDone;

		// Over 500 markNotified calls at a single fake-clock timestamp must evict the oldest and keep the newest.
		const fixedTs = 1_800_000_000_000;
		const db = openNotifyDb(stateDir, () => fixedTs);
		try {
			for (let i = 1; i <= 505; i++) {
				db.markNotified(`reply:pi:${i}`, "pi", fixedTs, 500);
			}
			assert.equal(db.hasNotified("reply:pi:1"), false, "oldest key must be evicted");
			assert.equal(db.hasNotified("reply:pi:5"), false, "5th oldest key must be evicted");
			assert.equal(db.hasNotified("reply:pi:6"), true, "500th newest key must remain");
			assert.equal(db.hasNotified("reply:pi:505"), true, "newest key must remain");
		} finally {
			db.close();
		}

		// Legacy pending-notify.json must not resurrect after draining pending_notifies.
		writeFileSync(
			path.join(stateDir, "pending-notify.json"),
			JSON.stringify([{ kind: "reply", target: "pi", entryId: "7", deadline: fixedTs + 1_000 }]),
		);
		const ndb1 = openNotifyDb(stateDir, () => fixedTs);
		ndb1.replacePending([]);
		ndb1.close();
		const ndb2 = openNotifyDb(stateDir, () => fixedTs);
		assert.equal(ndb2.loadPending().length, 0);
		ndb2.close();

		// Persisted notified_keys and reply_cooldowns survive policy restart.
		const timers1 = new FakeTimers();
		timers1.now = fixedTs;
		const events1: NotifyEvent[] = [];
		const policy1 = createNotifyPolicy({
			delayMs: 1_000,
			replyCooldownMs: DEFAULT_REPLY_COOLDOWN_MS,
			notifier: { notify: (e) => events1.push(e) },
			seen: () => 0,
			enabled: () => true,
			store: openNotifyStore(stateDir),
			now: () => timers1.now,
			setTimer: timers1.setTimer,
		});
		policy1.schedule({ kind: "reply", target: "pi", entryId: "900" });
		await timers1.advance(1_000);
		assert.equal(events1.length, 1);
		policy1.close();

		const timers2 = new FakeTimers();
		timers2.now = fixedTs + 60_000;
		const events2: NotifyEvent[] = [];
		const policy2 = createNotifyPolicy({
			delayMs: 1_000,
			replyCooldownMs: DEFAULT_REPLY_COOLDOWN_MS,
			notifier: { notify: (e) => events2.push(e) },
			seen: () => 0,
			enabled: () => true,
			store: openNotifyStore(stateDir),
			now: () => timers2.now,
			setTimer: timers2.setTimer,
		});
		try {
			policy2.schedule({ kind: "reply", target: "pi", entryId: "900" });
			policy2.schedule({ kind: "reply", target: "pi", entryId: "901" });
			await timers2.advance(1_000);
			assert.deepEqual(
				events2,
				[],
				"restarted policy must remember both notified key (900) and reply cooldown (901)",
			);
		} finally {
			policy2.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Eval 2B-2: push outbox survives mid-flight and slow-badge close, retries 503, dead-letters 400, and keeps backups secret-safe", async () => {
	const dir = tempDir("pibot-eval-2b2-");
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	const endpoint = "https://fcm.googleapis.com/fcm/send/secret-eval-2b-token";
	const sub = { endpoint, ...makeSubscriber() };
	let clock = 1_800_000_000_000;
	let delivered = 0;

	try {
		// 1. Mid-flight `push.close()` waits for in-flight HTTP 201 and persists delivered (0 duplicates on restart).
		let releaseFetch!: () => void;
		const pushMid = createPush({
			stateDir,
			fetch: async () => {
				await new Promise<void>((resolve) => {
					releaseFetch = resolve;
				});
				delivered += 1;
				return new Response("", { status: 201 });
			},
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		pushMid.subscribe(sub);
		pushMid.notifier.notify({ kind: "reply", target: "pi", entryId: "10" });
		await until(() => typeof releaseFetch === "function");
		const closing = pushMid.close();
		releaseFetch();
		await closing;
		assert.equal(delivered, 1);

		const pushAfterClose = createPush({
			stateDir,
			fetch: async () => {
				delivered += 1;
				return new Response("", { status: 201 });
			},
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		await pushAfterClose.drainOutbox();
		assert.equal(delivered, 1, "mid-flight close must persist delivered status and not duplicate");
		await pushAfterClose.close();

		// 2. `push.close()` during in-flight `getBadgeCount()` sends 0 HTTP requests, leaves row pending, delivers once on reopen.
		let slowBadgeSends = 0;
		let enteredBadge!: () => void;
		let releaseBadge!: () => void;
		const badgeEntered = new Promise<void>((resolve) => {
			enteredBadge = resolve;
		});
		const badgeGate = new Promise<void>((resolve) => {
			releaseBadge = resolve;
		});
		const pushSlowBadge = createPush({
			stateDir,
			fetch: async () => {
				slowBadgeSends += 1;
				delivered += 1;
				return new Response("", { status: 201 });
			},
			getBadgeCount: async () => {
				enteredBadge();
				await badgeGate;
				return 3;
			},
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		pushSlowBadge.notifier.notify({ kind: "reply", target: "pi", entryId: "11" });
		await badgeEntered;
		const slowClose = pushSlowBadge.close();
		releaseBadge();
		await slowClose;
		assert.equal(
			slowBadgeSends,
			0,
			"close during in-flight getBadgeCount must not start HTTP send",
		);

		const pushAfterBadge = createPush({
			stateDir,
			fetch: async () => {
				delivered += 1;
				return new Response("", { status: 201 });
			},
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		assert.equal(pushAfterBadge.outboxStats().pending, 1);
		await pushAfterBadge.drainOutbox();
		assert.equal(delivered, 2);
		await pushAfterBadge.close();

		// 2b. `unsubscribe(endpoint)` during in-flight `getBadgeCount()` must NOT send an HTTP POST.
		let unsubSends = 0;
		let unsubBadgeEntered!: () => void;
		let releaseUnsubBadge!: () => void;
		const unsubEnteredPromise = new Promise<void>((resolve) => {
			unsubBadgeEntered = resolve;
		});
		const unsubGate = new Promise<void>((resolve) => {
			releaseUnsubBadge = resolve;
		});
		const pushUnsub = createPush({
			stateDir,
			fetch: async () => {
				unsubSends += 1;
				return new Response("", { status: 201 });
			},
			getBadgeCount: async () => {
				unsubBadgeEntered();
				await unsubGate;
				return 1;
			},
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		pushUnsub.notifier.notify({ kind: "reply", target: "pi", entryId: "12" });
		await unsubEnteredPromise;
		assert.equal(pushUnsub.unsubscribe(endpoint), true);
		releaseUnsubBadge();
		await pushUnsub.idle();
		assert.equal(unsubSends, 0, "unsubscribe during getBadgeCount must suppress HTTP send");
		pushUnsub.subscribe(sub);
		await pushUnsub.close();

		// 3. Transient 503 retries across restart; permanent HTTP 400 dead-letters immediately.
		let failTransient = true;
		const pushRetry1 = createPush({
			stateDir,
			fetch: async (_url, _init) => {
				if (failTransient) return new Response("unavailable", { status: 503 });
				delivered += 1;
				return new Response("", { status: 201 });
			},
			now: () => clock,
			retryDelaysMs: [5_000, 15_000],
			log: () => {},
		});
		pushRetry1.notifier.notify({ kind: "reply", target: "pi", entryId: "42" });
		await pushRetry1.idle();
		assert.equal(pushRetry1.outboxStats().pending, 1);
		await pushRetry1.close();

		failTransient = false;
		clock += 6_000;
		const pushRetry2 = createPush({
			stateDir,
			fetch: async () => {
				delivered += 1;
				return new Response("", { status: 201 });
			},
			now: () => clock,
			retryDelaysMs: [5_000, 15_000],
			log: () => {},
		});
		await pushRetry2.drainOutbox();
		assert.equal(delivered, 3);
		assert.equal(pushRetry2.outboxStats().pending, 0);
		await pushRetry2.close();

		const pushDead = createPush({
			stateDir,
			fetch: async () => new Response("bad request", { status: 400 }),
			now: () => clock,
			retryDelaysMs: [5_000],
			log: () => {},
		});
		pushDead.notifier.notify({ kind: "reply", target: "pi", entryId: "43" });
		await pushDead.idle();
		assert.equal(pushDead.outboxStats().dead, 1);
		assert.equal(pushDead.listDeadLetters()[0]?.lastError, "HTTP 400");
		await pushDead.close();

		// 4. Unencrypted backup excludes push-outbox.sqlite and never leaks endpoint tokens in notify.sqlite.
		const bot = await openFauxBot(dir, { now: () => clock });
		const backupDest = path.join(tempDir("pibot-eval-2b2-bak-"), "snap");
		try {
			await createBackup({ dataDir: dir, destDir: backupDest, includeSecrets: false });
			assert.equal(existsSync(path.join(backupDest, "state", "push-outbox.sqlite")), false);
			const notifyBytes = readFileSync(path.join(backupDest, "state", "notify.sqlite"));
			assert.equal(notifyBytes.includes(Buffer.from("secret-eval-2b-token")), false);
		} finally {
			await bot.close();
			rmSync(path.dirname(backupDest), { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Eval 2B-3: JobSlotFreedSignal wakes idle queued job immediately without waiting for busy bot ahead of it", async () => {
	const dir = tempDir("pibot-eval-2b3-");
	const releaseA1 = { fn: () => {} };
	const releaseB1 = { fn: () => {} };
	const bot = await openFauxBot(dir, {
		maxRunningVms: 3, // globalCap = 2
		jobQueuePollMs: 30_000,
	});
	try {
		const beta = await createBot(bot.harness, { slug: "beta", role: "Beta" });
		const gamma = await createBot(bot.harness, { slug: "gamma", role: "Gamma" });

		bot.faux.setResponses([
			async () => {
				await new Promise<void>((resolve) => {
					releaseA1.fn = resolve;
				});
				return fauxAssistantMessage("A1 done");
			},
			async () => {
				await new Promise<void>((resolve) => {
					releaseB1.fn = resolve;
				});
				return fauxAssistantMessage("B1 done");
			},
			fauxAssistantMessage("C1 done"),
			fauxAssistantMessage("A2 done"),
		]);

		const startJob = async (convId: typeof bot.root.id, title: string, source: string) =>
			bot.harness.commit(
				(tx) => bot.jobs.ops.start(tx, convId, { title, prompt: title, quiet: true }, source),
				ctx,
			);

		const a1 = await startJob(bot.root.id, "A1", "eval:a1");
		const b1 = await startJob(beta.conversation.id, "B1", "eval:b1");
		await until(async () => {
			const jA = await readJob(bot.harness, bot.root.id, a1);
			const jB = await readJob(bot.harness, beta.conversation.id, b1);
			return jA?.status === "running" && jB?.status === "running";
		});

		// Queue A2 on busy `pi` AHEAD of C1 on idle `gamma`.
		const a2 = await startJob(bot.root.id, "A2", "eval:a2");
		const c1 = await startJob(gamma.conversation.id, "C1", "eval:c1");
		await until(async () => {
			const jA2 = await readJob(bot.harness, bot.root.id, a2);
			const jC1 = await readJob(bot.harness, gamma.conversation.id, c1);
			if (!jA2 || !jC1) return false;
			const tA2 = await bot.harness.getTask(jA2.task as TaskId, ctx);
			const tC1 = await bot.harness.getTask(jC1.task as TaskId, ctx);
			return tA2?.state.status === "sleeping" && tC1?.state.status === "sleeping";
		});

		const jA2Before = await readJob(bot.harness, bot.root.id, a2);
		assert.ok(jA2Before);
		const tA2Before = await bot.harness.getTask(jA2Before.task as TaskId, ctx);
		const a2SeqBefore =
			tA2Before && "checkpoint" in tA2Before.state
				? (tA2Before.state.checkpoint as { waitSeq?: number }).waitSeq
				: undefined;
		assert.equal(a2SeqBefore, 1);

		// Free B1's slot; C1 must wake immediately (< 3s, well before 30s fallback) while A2 stays asleep at waitSeq 1.
		const freedAt = Date.now();
		releaseB1.fn();
		await until(async () => {
			const jC1 = await readJob(bot.harness, gamma.conversation.id, c1);
			return jC1?.status === "done";
		}, 4_000);
		assert.ok(Date.now() - freedAt < 4_000, "idle queued job must wake via signal, not 30s poll");

		const tA2After = await bot.harness.getTask(jA2Before.task as TaskId, ctx);
		const a2SeqAfter =
			tA2After && "checkpoint" in tA2After.state
				? (tA2After.state.checkpoint as { waitSeq?: number }).waitSeq
				: undefined;
		assert.equal(a2SeqAfter, 1, "busy bot's queued job must not be woken needlessly");

		releaseA1.fn();
		await until(async () => {
			const jA1 = await readJob(bot.harness, bot.root.id, a1);
			const jA2 = await readJob(bot.harness, bot.root.id, a2);
			return jA1?.status === "done" && jA2?.status === "done";
		}, 5_000);
	} finally {
		releaseA1.fn();
		releaseB1.fn();
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Eval 2B-4: voice bridge idempotency, multi-turn answer order, exact replay across later entries, and unanswered error", async () => {
	const dir = tempDir("pibot-eval-2b4-");
	let enteredGateTool!: () => void;
	const gateToolStarted = new Promise<void>((resolve) => {
		enteredGateTool = resolve;
	});
	const gateTool = defineExtension({
		name: "test-voice-abort-gate",
		tools: [
			defineTool({
				name: "voice_abort_gate",
				description: "Hold turn open after a toolUse entry until aborted.",
				parameters: obj({}),
				replay: "safe",
				execute: async (_args, _api, context) => {
					enteredGateTool();
					await new Promise<void>((_resolve, reject) => {
						if (context.abortSignal?.aborted) {
							reject(new Error("aborted"));
							return;
						}
						context.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
							once: true,
						});
					});
					return { output: [{ type: "text", text: "never" }] };
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, { extensions: [gateTool] });
	try {
		assert.notEqual(
			voiceBridgeRequestId("pi", "Check my email"),
			voiceBridgeRequestId("pi", "Check my email"),
			"omitted callId/turnId must mint distinct requestIds",
		);
		assert.equal(
			voiceBridgeRequestId("pi", "Check my email", { sessionId: "s1", callId: "c1" }),
			voiceBridgeRequestId("pi", "Check my email", { sessionId: "s1", callId: "c1" }),
		);
		assert.equal(
			voiceBridgeRequestId("pi", "Check my email", {
				sessionId: "s1",
				turnId: "   ",
				callId: "c1",
			}),
			voiceBridgeRequestId("pi", "Check my email", { sessionId: "s1", callId: "c1" }),
			"whitespace-only turnId must fall back to callId",
		);
		assert.notEqual(
			voiceBridgeRequestId("pi", "Check my email", { sessionId: "s1", turnId: "1" }),
			voiceBridgeRequestId("pi", "Check my email", { sessionId: "s1", callId: "1" }),
			"turnId and callId must occupy distinct hash namespaces",
		);

		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("memory", { action: "list" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Final multi-turn answer after tool call."),
			fauxAssistantMessage("Later unrelated answer."),
		]);

		const first = await runBotHarnessBridge(bot, "pi", "Check my notes", {
			sessionId: "s1",
			callId: "c1",
		});
		assert.deepEqual(first, { ok: true, reply: "Final multi-turn answer after tool call." });

		// Advance conversation history past the original answer, then replay identical (sessionId, callId).
		await (await bot.root.submit({ type: "input", content: "Follow-up unrelated turn" }, ctx)).wait(
			ctx,
		);
		const replay = await runBotHarnessBridge(bot, "pi", "Check my notes", {
			sessionId: "s1",
			callId: "c1",
		});
		assert.deepEqual(
			replay,
			{ ok: true, reply: "Final multi-turn answer after tool call." },
			"duplicate replay after newer entries must return the exact original record.answer",
		);

		// Aborting an in-flight bridge submission before any assistant entry settles as unanswered -> ok: false.
		let enteredModel!: () => void;
		const modelStarted = new Promise<void>((resolve) => {
			enteredModel = resolve;
		});
		bot.faux.setResponses([
			async (_transcript, options) => {
				enteredModel();
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) {
						resolve();
						return;
					}
					options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return fauxAssistantMessage("aborted", { stopReason: "aborted" });
			},
		]);
		const abortedPromise = runBotHarnessBridge(bot, "pi", "Abort me", {
			sessionId: "s1",
			callId: "c-abort",
		});
		await modelStarted;
		await bot.root.abort(ctx);
		const abortedRes = await abortedPromise;
		assert.equal(abortedRes.ok, false, "unanswered submission must return ok: false, not Done.");

		// Aborting AFTER a toolUse AssistantEntry is already written must still return ok: false, never "Done.".
		bot.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("voice_abort_gate", {})], { stopReason: "toolUse" }),
		]);
		const toolAbortPromise = runBotHarnessBridge(bot, "pi", "Abort after toolUse", {
			sessionId: "s1",
			callId: "c-abort-tool",
		});
		await gateToolStarted;
		await bot.root.abort(ctx);
		const toolAbortRes = await toolAbortPromise;
		assert.equal(
			toolAbortRes.ok,
			false,
			"abort after toolUse AssistantEntry must return ok: false, not Done.",
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
