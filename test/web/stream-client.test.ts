// Unit tests for web/src/stream.ts: reconnect timer deduplication, stale EventSource/probe suppression,
// and mobile visibilitychange / online sleep-wake recovery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openJobStream, openStream, type StreamStatus } from "../../web/src/stream.ts";

class FakeEventSource {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	static instances: FakeEventSource[] = [];

	readonly url: string;
	readyState = FakeEventSource.OPEN;
	closed = false;
	private listeners = new Map<string, Array<(event: unknown) => void>>();

	constructor(url: string) {
		this.url = url;
		FakeEventSource.instances.push(this);
	}

	addEventListener(type: string, cb: (event: unknown) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(cb);
		this.listeners.set(type, list);
	}

	emit(type: string, event: unknown = {}): void {
		for (const cb of this.listeners.get(type) ?? []) cb(event);
	}

	close(): void {
		this.closed = true;
		this.readyState = FakeEventSource.CLOSED;
	}
}

test("openStream deduplicates reconnect timers, ignores stale EventSource events, and recovers cleanly on >20s visibility wake & online", async () => {
	FakeEventSource.instances = [];
	const g = globalThis as unknown as {
		EventSource?: unknown;
		window?: unknown;
		document?: unknown;
	};
	const prevEs = g.EventSource;
	const prevWin = g.window;
	const prevDoc = g.document;

	const winListeners = new Map<string, Set<() => void>>();
	const docListeners = new Map<string, Set<() => void>>();
	let visState: "visible" | "hidden" = "visible";
	let clock = 1_000_000;

	g.EventSource = FakeEventSource;
	g.window = {
		addEventListener: (t: string, cb: () => void) => {
			const s = winListeners.get(t) ?? new Set();
			s.add(cb);
			winListeners.set(t, s);
		},
		removeEventListener: (t: string, cb: () => void) => {
			winListeners.get(t)?.delete(cb);
		},
	};
	g.document = {
		get visibilityState() {
			return visState;
		},
		addEventListener: (t: string, cb: () => void) => {
			const s = docListeners.get(t) ?? new Set();
			s.add(cb);
			docListeners.set(t, s);
		},
		removeEventListener: (t: string, cb: () => void) => {
			docListeners.get(t)?.delete(cb);
		},
	};

	try {
		const statuses: StreamStatus[] = [];
		let probes = 0;
		const stop = openStream(
			"pi",
			{
				cursor: () => 42,
				onSnapshot: () => {},
				onUpdate: () => {},
				onStatus: (s) => statuses.push(s),
				onUnauthorized: () => {},
			},
			{
				now: () => clock,
				probe: async () => {
					probes += 1;
				},
			},
		);

		assert.equal(FakeEventSource.instances.length, 1);
		const first = FakeEventSource.instances[0];
		assert.ok(first);
		assert.equal(first.url, "/api/bots/pi/stream?lastEventId=42");

		// 1. Short 5s tab switch does NOT trigger a reconnect
		visState = "hidden";
		for (const cb of docListeners.get("visibilitychange") ?? []) cb();
		clock += 5_000;
		visState = "visible";
		for (const cb of docListeners.get("visibilitychange") ?? []) cb();
		assert.equal(probes, 0);
		assert.equal(FakeEventSource.instances.length, 1);

		// 2. Long >20s mobile background wake probes and opens a fresh EventSource
		visState = "hidden";
		for (const cb of docListeners.get("visibilitychange") ?? []) cb();
		clock += 25_000;
		visState = "visible";
		for (const cb of docListeners.get("visibilitychange") ?? []) cb();
		await Promise.resolve();
		assert.equal(probes, 1);
		assert.equal(FakeEventSource.instances.length, 2);
		assert.equal(first.closed, true);

		// 3. Stale events on the closed first EventSource are ignored
		first.emit("error");
		assert.equal(FakeEventSource.instances.length, 2);

		// 4. `online` event triggers probe & reconnect
		for (const cb of winListeners.get("online") ?? []) cb();
		await Promise.resolve();
		assert.equal(probes, 2);
		assert.equal(FakeEventSource.instances.length, 3);

		// 5. Cleanup removes listeners and closes active EventSource
		stop();
		assert.equal(FakeEventSource.instances[2]?.closed, true);
		assert.equal(winListeners.get("online")?.size ?? 0, 0);
		assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);
	} finally {
		if (prevEs === undefined) delete g.EventSource;
		else g.EventSource = prevEs;
		if (prevWin === undefined) delete g.window;
		else g.window = prevWin;
		if (prevDoc === undefined) delete g.document;
		else g.document = prevDoc;
	}
});

test("openJobStream stops permanently when shouldReconnect returns false on end, error, or wake", async () => {
	FakeEventSource.instances = [];
	const g = globalThis as unknown as {
		EventSource?: unknown;
		window?: unknown;
		document?: unknown;
	};
	const prevEs = g.EventSource;
	const prevWin = g.window;
	const prevDoc = g.document;
	const winListeners = new Map<string, Set<() => void>>();
	const docListeners = new Map<string, Set<() => void>>();
	let visState: "visible" | "hidden" = "visible";
	let clock = 1_000_000;
	g.EventSource = FakeEventSource;
	g.window = {
		addEventListener: (t: string, cb: () => void) => {
			const s = winListeners.get(t) ?? new Set();
			s.add(cb);
			winListeners.set(t, s);
		},
		removeEventListener: (t: string, cb: () => void) => {
			winListeners.get(t)?.delete(cb);
		},
	};
	g.document = {
		get visibilityState() {
			return visState;
		},
		addEventListener: (t: string, cb: () => void) => {
			const s = docListeners.get(t) ?? new Set();
			s.add(cb);
			docListeners.set(t, s);
		},
		removeEventListener: (t: string, cb: () => void) => {
			docListeners.get(t)?.delete(cb);
		},
	};
	try {
		for (const trigger of ["end", "error", "online", "visibility"] as const) {
			FakeEventSource.instances = [];
			let active = true;
			let probes = 0;
			const statuses: StreamStatus[] = [];
			const stop = openJobStream(
				"pi",
				"j1",
				{
					cursor: () => 10,
					shouldReconnect: () => active,
					onSnapshot: () => {},
					onUpdate: () => {},
					onStatus: (s) => statuses.push(s),
					onUnauthorized: () => {},
				},
				{
					now: () => clock,
					probe: async () => {
						probes += 1;
					},
				},
			);
			assert.equal(FakeEventSource.instances.length, 1);
			assert.equal(FakeEventSource.instances[0]?.url, "/api/bots/pi/jobs/j1/stream?lastEventId=10");
			active = false;
			if (trigger === "end" || trigger === "error") {
				FakeEventSource.instances[0]?.emit(trigger);
			} else if (trigger === "online") {
				for (const cb of winListeners.get("online") ?? []) cb();
			} else {
				visState = "hidden";
				for (const cb of docListeners.get("visibilitychange") ?? []) cb();
				clock += 25_000;
				visState = "visible";
				for (const cb of docListeners.get("visibilitychange") ?? []) cb();
			}
			await Promise.resolve();
			assert.equal(FakeEventSource.instances[0]?.closed, true, trigger);
			assert.equal(probes, 0, trigger);
			assert.deepEqual(statuses, ["connecting"], trigger);
			stop();
		}
	} finally {
		if (prevEs === undefined) delete g.EventSource;
		else g.EventSource = prevEs;
		if (prevWin === undefined) delete g.window;
		else g.window = prevWin;
		if (prevDoc === undefined) delete g.document;
		else g.document = prevDoc;
	}
});
