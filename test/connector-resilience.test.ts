// Connector resilience tests (Slice A): parallel `restore()`, bounded backoff retry for `"unavailable"` only,
// timer cancellation on close/recovery/removal/manual retry, `Connectors.retry()`, and `POST /api/bots/:slug/connectors/retry`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { createBot, setBotConnectors, UnknownBotError } from "../src/core/bots.ts";
import { DEFAULT_RETRY_DELAYS_MS, UnknownConnectorError } from "../src/core/connectors.ts";
import type { ConnectorRecord } from "../src/core/connectors-store.ts";
import { CONNECTOR_PRESETS } from "../src/shared/connector-presets.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "pibot-connector-resilience-"));
}

type FakeTimerEntry = {
	id: number;
	ms: number;
	fn: () => void;
	cancelled: boolean;
	fired: boolean;
};

function createFakeTimerHarness() {
	let nextId = 1;
	const entries: FakeTimerEntry[] = [];
	const setTimer = (fn: () => void, ms: number) => {
		const entry: FakeTimerEntry = { id: nextId++, ms, fn, cancelled: false, fired: false };
		entries.push(entry);
		return () => {
			entry.cancelled = true;
		};
	};
	const pending = () => entries.filter((e) => !e.cancelled && !e.fired);
	const fireNext = async () => {
		const next = pending()[0];
		assert.ok(next, "expected a pending timer to fire");
		next.fired = true;
		next.fn();
		// Let the async `runRetry` promise chain settle cleanly.
		await new Promise((resolve) => setTimeout(resolve, 20));
	};
	return { entries, setTimer, pending, fireNext };
}

test("parallel restore() starts multiple connectors concurrently instead of serially", async () => {
	const dir = tempDir();
	const serverA = await startFakeMcpServer();
	const serverB = await startFakeMcpServer();
	try {
		// Seed a bot with two connectors across two servers.
		const first = await openFauxBot(dir, {
			connectors: {
				servers: [
					{ name: "alpha-srv", url: serverA.url },
					{ name: "beta-srv", url: serverB.url },
				],
				retryDelaysMs: [],
			},
		});
		try {
			await setBotConnectors(first, "pi", [
				{ server: "alpha-srv", tools: { lookup: "read" } },
				{ server: "beta-srv", tools: { lookup: "read" } },
			]);
		} finally {
			await first.close();
		}

		// On restart, block `alpha-srv`'s first request until `beta-srv` ALSO starts a request.
		// Serial `restore()` would deadlock here; parallel `restore()` opens both concurrently.
		const started: string[] = [];
		let releaseBarrier!: () => void;
		const barrier = new Promise<void>((resolve) => {
			releaseBarrier = resolve;
		});
		const gatedFetch: McpFetch = async (input, init) => {
			const url = input.toString();
			if (url.startsWith(serverA.url)) {
				if (!started.includes("alpha")) started.push("alpha");
				if (started.includes("alpha") && started.includes("beta")) releaseBarrier();
				await Promise.race([
					barrier,
					new Promise((_, reject) =>
						setTimeout(() => reject(new Error("serial restore deadlock")), 2_000),
					),
				]);
			} else if (url.startsWith(serverB.url)) {
				if (!started.includes("beta")) started.push("beta");
				if (started.includes("alpha") && started.includes("beta")) releaseBarrier();
				await Promise.race([
					barrier,
					new Promise((_, reject) =>
						setTimeout(() => reject(new Error("serial restore deadlock")), 2_000),
					),
				]);
			}
			return fetch(input, init);
		};

		const reopened = await openFauxBot(dir, {
			connectors: {
				servers: [
					{ name: "alpha-srv", url: serverA.url },
					{ name: "beta-srv", url: serverB.url },
				],
				fetch: gatedFetch,
				retryDelaysMs: [],
			},
		});
		try {
			assert.deepEqual(
				reopened.connectors
					.status("pi")
					.map((s) => ({ server: s.server, state: s.state }))
					.sort((a, b) => a.server.localeCompare(b.server)),
				[
					{ server: "alpha-srv", state: "ready" },
					{ server: "beta-srv", state: "ready" },
				],
			);
		} finally {
			await reopened.close();
		}
	} finally {
		await serverA.close();
		await serverB.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("backoff retry for unavailable retries with configured delays, recovers to ready, and cancels further retries", async () => {
	assert.deepEqual(DEFAULT_RETRY_DELAYS_MS, [15_000, 60_000, 300_000]);
	const dir = tempDir();
	const server = await startFakeMcpServer();
	try {
		const first = await openFauxBot(dir, {
			connectors: { servers: [{ name: "notes", url: server.url }], retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", [{ server: "notes", tools: { lookup: "read" } }]);
		} finally {
			await first.close();
		}

		// Break the server before restart so restore() lands on "unavailable".
		server.failWith = 503;
		const timers = createFakeTimerHarness();
		const reopened = await openFauxBot(dir, {
			connectors: {
				servers: [{ name: "notes", url: server.url }],
				retryDelaysMs: [100, 250, 500],
				setTimer: timers.setTimer,
			},
		});
		try {
			assert.equal(reopened.connectors.status("pi")[0]?.state, "unavailable");
			assert.equal(timers.pending().length, 1);
			assert.equal(timers.pending()[0]?.ms, 100);

			// 1st retry still fails -> schedules 2nd retry at 250ms.
			await timers.fireNext();
			assert.equal(reopened.connectors.status("pi")[0]?.state, "unavailable");
			assert.equal(timers.pending().length, 1);
			assert.equal(timers.pending()[0]?.ms, 250);

			// Server recovers before 2nd retry -> transitions to "ready" and schedules nothing further.
			server.failWith = undefined;
			await timers.fireNext();
			assert.equal(reopened.connectors.status("pi")[0]?.state, "ready");
			assert.equal(timers.pending().length, 0);
			const agent = await reopened.root.agent(ctx);
			assert.ok(agent.callable.some((tool) => tool.name === "mcp__notes__lookup"));
		} finally {
			await reopened.close();
		}
	} finally {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("backoff stops after 3 failed retry attempts (no 4th retry)", async () => {
	const dir = tempDir();
	const server = await startFakeMcpServer();
	try {
		const first = await openFauxBot(dir, {
			connectors: { servers: [{ name: "notes", url: server.url }], retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", [{ server: "notes", tools: { lookup: "read" } }]);
		} finally {
			await first.close();
		}

		server.failWith = 500;
		const timers = createFakeTimerHarness();
		const reopened = await openFauxBot(dir, {
			connectors: {
				servers: [{ name: "notes", url: server.url }],
				retryDelaysMs: [10, 20, 30, 40], // capped at max 3 retries
				setTimer: timers.setTimer,
			},
		});
		try {
			assert.deepEqual(
				timers.pending().map((t) => t.ms),
				[10],
			);
			await timers.fireNext();
			assert.deepEqual(
				timers.pending().map((t) => t.ms),
				[20],
			);
			await timers.fireNext();
			assert.deepEqual(
				timers.pending().map((t) => t.ms),
				[30],
			);
			await timers.fireNext();
			assert.equal(timers.pending().length, 0, "no 4th retry scheduled");
			assert.equal(timers.entries.length, 3);
			assert.equal(reopened.connectors.status("pi")[0]?.state, "unavailable");
		} finally {
			await reopened.close();
		}
	} finally {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("no automatic retry is scheduled for reconnect, needs-credential, needs-setup, or ready", async () => {
	const dir = tempDir();
	const healthy = await startFakeMcpServer();
	const locked = await startFakeMcpServer({ accepted: ["secret-tok"] });
	try {
		const todoist = CONNECTOR_PRESETS.find((p) => p.id === "todoist");
		const gmail = CONNECTOR_PRESETS.find((p) => p.id === "gmail");
		assert.ok(todoist && gmail);

		const servers = [
			{ name: "healthy", url: healthy.url },
			{ name: "locked", url: locked.url, auth: { kind: "bearer" as const } },
		];
		const connectorsList: ConnectorRecord[] = [
			{ server: "healthy", tools: { lookup: "read" } },
			{ server: "locked", tools: {} },
			{ server: "app-todoist", tools: {} },
			{ server: "app-gmail", tools: {} },
		];

		const first = await openFauxBot(dir, {
			connectors: { servers, presets: [todoist, gmail], retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", connectorsList);
		} finally {
			await first.close();
		}

		const timers = createFakeTimerHarness();
		const reopened = await openFauxBot(dir, {
			connectors: {
				servers,
				presets: [todoist, gmail],
				retryDelaysMs: [10, 20, 30],
				setTimer: timers.setTimer,
			},
		});
		try {
			const states = Object.fromEntries(
				reopened.connectors.status("pi").map((s) => [s.server, s.state]),
			);
			assert.deepEqual(states, {
				healthy: "ready",
				locked: "needs-credential",
				"app-todoist": "reconnect",
				"app-gmail": "needs-setup",
			});
			assert.equal(timers.entries.length, 0, "none of these states schedules a background retry");
		} finally {
			await reopened.close();
		}
	} finally {
		await healthy.close();
		await locked.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("close() and uninstall/remove cancel pending retry timers cleanly", async () => {
	const dir = tempDir();
	const server = await startFakeMcpServer();
	try {
		const first = await openFauxBot(dir, {
			connectors: { servers: [{ name: "notes", url: server.url }], retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", [{ server: "notes", tools: { lookup: "read" } }]);
		} finally {
			await first.close();
		}

		server.failWith = 503;
		const timers = createFakeTimerHarness();
		const second = await openFauxBot(dir, {
			connectors: {
				servers: [{ name: "notes", url: server.url }],
				retryDelaysMs: [100, 200, 300],
				setTimer: timers.setTimer,
			},
		});
		assert.equal(timers.pending().length, 1);
		const timerBeforeClose = timers.pending()[0];
		assert.ok(timerBeforeClose);
		await second.close();
		assert.equal(timerBeforeClose.cancelled, true, "close() cancels pending timer");
		assert.equal(timers.pending().length, 0);

		// Also verify removing the connector cancels pending retry timers.
		const timers2 = createFakeTimerHarness();
		const third = await openFauxBot(dir, {
			connectors: {
				servers: [{ name: "notes", url: server.url }],
				retryDelaysMs: [100, 200, 300],
				setTimer: timers2.setTimer,
			},
		});
		try {
			assert.equal(timers2.pending().length, 1);
			await setBotConnectors(third, "pi", []);
			assert.equal(timers2.pending().length, 0, "removing connector cancels pending timer");
		} finally {
			await third.close();
		}
	} finally {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Connectors.retry(slug, server?) retries single or all unavailable connectors and resets backoff", async () => {
	const dir = tempDir();
	const healthy = await startFakeMcpServer();
	const downA = await startFakeMcpServer();
	const downB = await startFakeMcpServer();
	const locked = await startFakeMcpServer({ accepted: ["tok"] });
	try {
		const servers = [
			{ name: "healthy", url: healthy.url },
			{ name: "down-a", url: downA.url },
			{ name: "down-b", url: downB.url },
			{ name: "locked", url: locked.url, auth: { kind: "bearer" as const } },
		];
		const first = await openFauxBot(dir, {
			connectors: { servers, retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", [
				{ server: "healthy", tools: { lookup: "read" } },
				{ server: "down-a", tools: { lookup: "read" } },
				{ server: "down-b", tools: { lookup: "read" } },
				{ server: "locked", tools: {} },
			]);
		} finally {
			await first.close();
		}

		downA.failWith = 503;
		downB.failWith = 503;
		const timers = createFakeTimerHarness();
		const reopened = await openFauxBot(dir, {
			connectors: {
				servers,
				retryDelaysMs: [100, 250, 500],
				setTimer: timers.setTimer,
			},
		});
		try {
			// Advance down-a to attempt 1 (250ms) before manual retry.
			await timers.fireNext(); // down-a -> 250ms
			await timers.fireNext(); // down-b -> 250ms
			assert.equal(timers.pending().length, 2);

			// Manual single-server retry while still failing cancels old timer and resets backoff to 100ms (attempt 0).
			const afterFailedSingle = await reopened.connectors.retry("pi", "down-a");
			assert.equal(afterFailedSingle.find((s) => s.server === "down-a")?.state, "unavailable");
			const downATimers = timers.pending().filter((t) => t.ms === 100);
			assert.equal(downATimers.length, 1, "manual retry reset backoff delay to attempt 0 (100ms)");

			// Recover down-a and retry only down-a -> becomes ready, down-b stays unavailable.
			downA.failWith = undefined;
			const afterSingleReady = await reopened.connectors.retry("pi", "down-a");
			assert.equal(afterSingleReady.find((s) => s.server === "down-a")?.state, "ready");
			assert.equal(afterSingleReady.find((s) => s.server === "down-b")?.state, "unavailable");
			assert.equal(timers.pending().length, 1, "only down-b timer remains");

			// Recover down-b and retry all unavailable (`retry("pi")`) -> down-b becomes ready, locked untouched.
			downB.failWith = undefined;
			const lockedHitsBefore = locked.hits.length;
			const afterAll = await reopened.connectors.retry("pi");
			const states = Object.fromEntries(afterAll.map((s) => [s.server, s.state]));
			assert.deepEqual(states, {
				healthy: "ready",
				"down-a": "ready",
				"down-b": "ready",
				locked: "needs-credential",
			});
			assert.equal(locked.hits.length, lockedHitsBefore);
			assert.equal(timers.pending().length, 0);

			// Error conventions for unknown bot or unattached connector.
			await assert.rejects(() => reopened.connectors.retry("nope"), UnknownBotError);
			await assert.rejects(() => reopened.connectors.retry("pi", "nope"), UnknownConnectorError);
			await createBot(reopened.harness, { slug: "other", role: "Helper." });
			await assert.rejects(
				() => reopened.connectors.retry("other", "down-a"),
				UnknownConnectorError,
			);
		} finally {
			await reopened.close();
		}
	} finally {
		await healthy.close();
		await downA.close();
		await downB.close();
		await locked.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("POST /api/bots/:slug/connectors/retry validates auth, body, 404s, single server, and all unavailable", async () => {
	const dir = tempDir();
	const serverA = await startFakeMcpServer();
	const serverB = await startFakeMcpServer();
	try {
		const seed = await openFauxBot(dir, {
			connectors: {
				servers: [
					{ name: "notes-a", url: serverA.url },
					{ name: "notes-b", url: serverB.url },
				],
				retryDelaysMs: [],
			},
		});
		try {
			await setBotConnectors(seed, "pi", [
				{ server: "notes-a", tools: { lookup: "read" } },
				{ server: "notes-b", tools: { lookup: "read" } },
			]);
		} finally {
			await seed.close();
		}

		serverA.failWith = 503;
		serverB.failWith = 503;
		await withServer(
			async (h) => {
				// Unauthenticated -> 401
				const unauth = await h.request("POST", "/api/bots/pi/connectors/retry", {
					cookie: false,
					body: {},
				});
				assert.equal(unauth.status, 401);

				// Unknown bot -> 404
				assert.equal((await h.post("/api/bots/unknown-bot/connectors/retry", {})).status, 404);

				// Unknown / unattached server -> 404
				assert.equal(
					(await h.post("/api/bots/pi/connectors/retry", { server: "not-attached" })).status,
					404,
				);

				// Strict body validation -> 400
				for (const badBody of [
					{ extra: 1 },
					{ server: "notes-a", extra: 1 },
					{ server: "" },
					{ server: "   " },
					{ server: 123 },
					{ server: null },
				]) {
					const bad = await h.post("/api/bots/pi/connectors/retry", badBody);
					assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(badBody)}`);
				}

				// Recover serverA and retry single server
				serverA.failWith = undefined;
				const single = await h.post("/api/bots/pi/connectors/retry", { server: "notes-a" });
				assert.equal(single.status, 200, single.text);
				assert.equal(
					single.json.statuses.find((s: { server: string }) => s.server === "notes-a")?.state,
					"ready",
				);
				assert.equal(
					single.json.statuses.find((s: { server: string }) => s.server === "notes-b")?.state,
					"unavailable",
				);

				// Recover serverB and retry all unavailable with empty raw body
				serverB.failWith = undefined;
				const allEmptyRaw = await h.request("POST", "/api/bots/pi/connectors/retry", { raw: "" });
				assert.equal(allEmptyRaw.status, 200, allEmptyRaw.text);
				assert.equal(
					allEmptyRaw.json.statuses.find((s: { server: string }) => s.server === "notes-b")?.state,
					"ready",
				);

				// Also accepts `{}` when nothing is unavailable
				const allOk = await h.post("/api/bots/pi/connectors/retry", {});
				assert.equal(allOk.status, 200, allOk.text);
				assert.equal(allOk.json.statuses.length, 2);
			},
			{
				dataDir: dir,
				connectors: {
					servers: [
						{ name: "notes-a", url: serverA.url },
						{ name: "notes-b", url: serverB.url },
					],
					retryDelaysMs: [],
				},
			},
		);
	} finally {
		await serverA.close();
		await serverB.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent catalog() and retry() share one handshake without catalog closing the client before install finishes", async () => {
	const dir = tempDir();
	const server = await startFakeMcpServer();
	try {
		const first = await openFauxBot(dir, {
			connectors: { servers: [{ name: "notes", url: server.url }], retryDelaysMs: [] },
		});
		try {
			await setBotConnectors(first, "pi", [{ server: "notes", tools: { lookup: "read" } }]);
		} finally {
			await first.close();
		}

		// Start with server down so `restore()` leaves `"notes"` unavailable with no open client.
		server.failWith = 503;
		let holdHandshake = false;
		let signalHandshakeStarted!: () => void;
		const handshakeStarted = new Promise<void>((resolve) => {
			signalHandshakeStarted = resolve;
		});
		let releaseHandshake!: () => void;
		const handshakeGate = new Promise<void>((resolve) => {
			releaseHandshake = resolve;
		});
		const gatedFetch: McpFetch = async (input, init) => {
			if (holdHandshake) {
				holdHandshake = false;
				signalHandshakeStarted();
				await handshakeGate;
			}
			return fetch(input, init);
		};

		const reopened = await openFauxBot(dir, {
			connectors: {
				servers: [{ name: "notes", url: server.url }],
				fetch: gatedFetch,
				retryDelaysMs: [],
			},
		});
		try {
			assert.equal(reopened.connectors.status("pi")[0]?.state, "unavailable");

			// Recover the server, delay `catalog()`'s handshake, and start `retry()` concurrently for the same (server, account).
			server.failWith = undefined;
			holdHandshake = true;
			const catalogPromise = reopened.connectors.catalog("notes");
			await handshakeStarted;
			const retryPromise = reopened.connectors.retry("pi", "notes");
			// Yield a microtask so `retry()` enters `installFor()` and acquires the build lease before handshake resolves.
			await new Promise((resolve) => setTimeout(resolve, 10));
			releaseHandshake();

			const [tools, statuses] = await Promise.all([catalogPromise, retryPromise]);
			assert.ok(tools.some((t) => t.name === "lookup"));
			assert.equal(statuses[0]?.state, "ready");
			assert.deepEqual(reopened.connectors.connected(), ["notes@default"]);

			// Calling a tool through the installed extension must succeed (proving `catalog()` did not close the client).
			server.notes.set("k1", ["hello resilience"]);
			reopened.faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: 'return await tools.mcp__notes__lookup({ key: "k1" })',
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			await (await reopened.root.submit({ type: "input", content: "check k1" }, ctx)).wait(ctx);
			assert.deepEqual(server.calls, [{ name: "lookup", arguments: { key: "k1" } }]);
		} finally {
			await reopened.close();
		}
	} finally {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
