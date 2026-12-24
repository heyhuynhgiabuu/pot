// Client unit tests for `openSyncStream`: leader election, BroadcastChannel relay, failover, wake, and direct fallback.
import assert from "node:assert/strict";
import test from "node:test";
import { UnauthorizedError } from "../../web/src/api.ts";
import { openSyncStream, type SyncDeps } from "../../web/src/sync-stream.ts";

class FakeEventSource {
	static all: FakeEventSource[] = [];
	readyState = 0;
	closed = false;
	readonly url: string;
	private listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

	constructor(url: string) {
		this.url = url;
		FakeEventSource.all.push(this);
	}

	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		const list = this.listeners.get(type) ?? [];
		list.push(listener);
		this.listeners.set(type, list);
	}

	emit(type: string, data?: unknown): void {
		if (this.closed) return;
		if (type === "ready" || type === "sync" || type === "reset") this.readyState = 1;
		for (const listener of this.listeners.get(type) ?? []) {
			listener({ data: data === undefined ? undefined : JSON.stringify(data) });
		}
	}

	close(): void {
		this.closed = true;
		this.readyState = 2;
	}
}

function createFakeChannelHub() {
	const channels = new Set<{
		onmessage: ((ev: { data: unknown }) => void) | null;
		closed: boolean;
	}>();
	return () => {
		const ch = {
			onmessage: null as ((ev: { data: unknown }) => void) | null,
			closed: false,
			postMessage(message: unknown) {
				for (const other of channels) {
					if (other === ch || other.closed) continue;
					other.onmessage?.({ data: message });
				}
			},
			close() {
				ch.closed = true;
				channels.delete(ch);
			},
		};
		channels.add(ch);
		return ch;
	};
}

function createFakeLocks() {
	let held = false;
	const queue: {
		ac: AbortSignal;
		run: () => Promise<void>;
		resolve: () => void;
		reject: (e: unknown) => void;
	}[] = [];
	const pump = (): void => {
		if (held) return;
		while (queue.length > 0) {
			const next = queue.shift();
			if (!next) continue;
			if (next.ac.aborted) {
				next.reject(new DOMException("aborted", "AbortError"));
				continue;
			}
			held = true;
			void next
				.run()
				.then(() => {
					held = false;
					next.resolve();
					pump();
				})
				.catch((error) => {
					held = false;
					next.reject(error);
					pump();
				});
			return;
		}
	};
	return {
		request(_name: string, options: { signal: AbortSignal }, callback: () => Promise<void>) {
			return new Promise<void>((resolve, reject) => {
				const entry = { ac: options.signal, run: callback, resolve, reject };
				if (options.signal.aborted) {
					reject(new DOMException("aborted", "AbortError"));
					return;
				}
				options.signal.addEventListener(
					"abort",
					() => {
						const idx = queue.indexOf(entry);
						if (idx >= 0) {
							queue.splice(idx, 1);
							reject(new DOMException("aborted", "AbortError"));
						}
					},
					{ once: true },
				);
				queue.push(entry);
				pump();
			});
		},
	};
}

function createFakeTab() {
	let hidden = false;
	const docListeners = new Map<string, Set<() => void>>();
	const winListeners = new Map<string, Set<(ev?: { persisted?: boolean }) => void>>();
	return {
		doc: {
			get hidden() {
				return hidden;
			},
			addEventListener(type: string, cb: () => void) {
				const set = docListeners.get(type) ?? new Set();
				set.add(cb);
				docListeners.set(type, set);
			},
			removeEventListener(type: string, cb: () => void) {
				docListeners.get(type)?.delete(cb);
			},
		},
		win: {
			addEventListener(type: string, cb: (ev?: { persisted?: boolean }) => void) {
				const set = winListeners.get(type) ?? new Set();
				set.add(cb);
				winListeners.set(type, set);
			},
			removeEventListener(type: string, cb: (ev?: { persisted?: boolean }) => void) {
				winListeners.get(type)?.delete(cb);
			},
		},
		setHidden(next: boolean) {
			hidden = next;
			for (const cb of docListeners.get("visibilitychange") ?? []) cb();
		},
		fireWin(type: string, ev?: { persisted?: boolean }) {
			for (const cb of winListeners.get(type) ?? []) cb(ev);
		},
	};
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

test("leader election: one SSE stream, hello/state handshake, sync/reset relay, hidden failover with cursor, wake reset, and 401 broadcast", async () => {
	FakeEventSource.all = [];
	const createChannel = createFakeChannelHub();
	const locks = createFakeLocks();
	const tabA = createFakeTab();
	const tabB = createFakeTab();

	const logA = { topics: [] as string[][], resets: 0, live: [] as boolean[], unauth: 0 };
	const logB = { topics: [] as string[][], resets: 0, live: [] as boolean[], unauth: 0 };
	let probeResult: "ok" | "401" = "ok";

	const deps = (tab: ReturnType<typeof createFakeTab>): SyncDeps => ({
		createChannel,
		locks: () => locks,
		createEventSource: (url) => new FakeEventSource(url),
		probe: () =>
			probeResult === "401" ? Promise.reject(new UnauthorizedError()) : Promise.resolve({}),
		doc: tab.doc,
		win: tab.win,
	});

	const stopA = openSyncStream(
		{
			onTopics: (t) => logA.topics.push([...t]),
			onReset: () => logA.resets++,
			onLiveChange: (v) => logA.live.push(v),
			onUnauthorized: () => logA.unauth++,
		},
		deps(tabA),
	);
	await flush();
	assert.equal(FakeEventSource.all.length, 1, "tab A becomes leader and opens 1 SSE");
	const esA = FakeEventSource.all[0];
	assert.ok(esA);
	assert.equal(esA.url, "/api/sync/stream");
	esA.emit("ready", { bootId: "boot-1", seq: 3 });

	// Tab B mounts after A is already live: hello -> state handshake sets B live with 0 extra SSE.
	const stopB = openSyncStream(
		{
			onTopics: (t) => logB.topics.push([...t]),
			onReset: () => logB.resets++,
			onLiveChange: (v) => logB.live.push(v),
			onUnauthorized: () => logB.unauth++,
		},
		deps(tabB),
	);
	await flush();
	assert.equal(FakeEventSource.all.length, 1, "follower opens zero SSE streams");
	assert.equal(logB.live.at(-1), true, "hello handshake marks follower live immediately");

	// sync & reset relay to both tabs.
	esA.emit("sync", { bootId: "boot-1", seq: 4, topics: ["bots", "desk"] });
	assert.deepEqual(logA.topics, [["bots", "desk"]]);
	assert.deepEqual(logB.topics, [["bots", "desk"]]);

	esA.emit("reset", { bootId: "boot-1", seq: 5 });
	assert.equal(logA.resets, 1);
	assert.equal(logB.resets, 1);

	// pageshow persisted=false does not reset; persisted=true does.
	tabB.fireWin("pageshow", { persisted: false });
	assert.equal(logB.resets, 1);
	tabB.fireWin("pageshow", { persisted: true });
	assert.equal(logB.resets, 2);

	// Hiding leader A closes its SSE synchronously and releases the lock; B takes over with ?bootId=boot-1&since=5.
	tabA.setHidden(true);
	assert.equal(esA.closed, true);
	await flush();
	assert.equal(FakeEventSource.all.length, 2, "tab B acquires lock and opens SSE");
	const esB = FakeEventSource.all[1];
	assert.ok(esB);
	assert.equal(esB.url, "/api/sync/stream?bootId=boot-1&since=5");
	esB.emit("ready", { bootId: "boot-1", seq: 5 });

	// While A is hidden, B's sync updates A's cursor without invoking A's handlers or flipping live=true.
	const hiddenTopicsA = logA.topics.length;
	const hiddenLiveA = logA.live.at(-1);
	assert.equal(hiddenLiveA, false);
	esB.emit("sync", { bootId: "boot-1", seq: 6, topics: ["inbox"] });
	assert.equal(logA.topics.length, hiddenTopicsA, "hidden tab ignores broadcast dispatch");
	assert.equal(logA.live.at(-1), false, "hidden tab stays non-live");

	// Rapid hide/show on leader B must not let the old lock finally close the newly acquired stream.
	tabB.setHidden(true);
	tabB.setHidden(false);
	await flush();
	assert.ok(FakeEventSource.all.length >= 3);
	const esB2 = FakeEventSource.all.at(-1);
	assert.ok(esB2);
	assert.equal(esB2.url, "/api/sync/stream?bootId=boot-1&since=6");
	assert.equal(esB2.closed, false, "newly acquired lock stream survives old lock finally");

	// Visible wake on A triggers one local reset.
	tabA.setHidden(false);
	await flush();
	assert.equal(logA.resets, 2, "waking tab triggers local reset");

	// 401 on reconnect probe broadcasts unauthorized to all tabs.
	probeResult = "401";
	esB2.emit("error");
	await new Promise<void>((resolve) => setTimeout(resolve, 1_150));
	assert.equal(logB.unauth, 1);
	assert.equal(logA.unauth, 1);

	stopA();
	stopB();
});

test("direct fallback when BroadcastChannel/locks are absent and pagehide releases leader", async () => {
	FakeEventSource.all = [];
	const tab = createFakeTab();
	let resets = 0;
	const stop = openSyncStream(
		{
			onTopics: () => {},
			onReset: () => resets++,
			onLiveChange: () => {},
			onUnauthorized: () => {},
		},
		{
			createChannel: () => undefined,
			locks: () => undefined,
			createEventSource: (url) => new FakeEventSource(url),
			probe: () => Promise.resolve({}),
			doc: tab.doc,
			win: tab.win,
		},
	);
	assert.equal(FakeEventSource.all.length, 1);
	const es = FakeEventSource.all[0];
	assert.ok(es);
	es.emit("ready", { bootId: "b2", seq: 9 });
	tab.fireWin("pagehide");
	assert.equal(es.closed, true);
	tab.fireWin("pageshow", { persisted: true });
	assert.equal(resets, 1);
	assert.equal(FakeEventSource.all.length, 2);
	assert.equal(FakeEventSource.all[1]?.url, "/api/sync/stream?bootId=b2&since=9");
	stop();
});
