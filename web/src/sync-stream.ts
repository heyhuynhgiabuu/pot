// Client controller for `/api/sync/stream` with `navigator.locks` + `BroadcastChannel` leader election (Continuity Stage 2).
// One visible tab holds the single SSE stream and relays topic invalidations; hiding or unloading releases the lock so another tab takes over.
import type {
	SyncReadyEvent,
	SyncResetEvent,
	SyncTopic,
	SyncUpdateEvent,
} from "../../src/shared/sync.ts";
import { api, UnauthorizedError } from "./api.ts";

const SYNC_PATH = "/api/sync/stream";
const CHANNEL_NAME = "pot-sync";
const LOCK_NAME = "pot-sync-leader";
const MAX_BACKOFF_MS = 15_000;

/** Callbacks driven by `/api/sync/stream` invalidations and leadership state. */
export type SyncHandlers = {
	onTopics(topics: readonly SyncTopic[]): void;
	onReset(): void;
	onLiveChange(live: boolean): void;
	onUnauthorized(): void;
};

type SyncChannelMessage =
	| { type: "hello" }
	| { type: "state"; live: boolean; bootId?: string; seq?: number }
	| { type: "sync"; bootId: string; seq: number; topics: SyncTopic[] }
	| { type: "reset"; bootId: string; seq: number }
	| { type: "unauthorized" };

type ChannelLike = {
	onmessage: ((event: { data: unknown }) => void) | null;
	postMessage(message: SyncChannelMessage): void;
	close(): void;
};

type LocksLike = {
	request(
		name: string,
		options: { signal: AbortSignal },
		callback: () => Promise<void>,
	): Promise<unknown>;
};

type EventSourceLike = {
	readonly readyState: number;
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
	close(): void;
};

type EventLike = { persisted?: boolean };

/** Injectable browser primitives for deterministic unit tests. */
export type SyncDeps = {
	probe?: () => Promise<unknown>;
	createEventSource?: (url: string) => EventSourceLike;
	createChannel?: (name: string) => ChannelLike | undefined;
	locks?: () => LocksLike | undefined;
	win?: {
		addEventListener(type: string, cb: (event?: EventLike) => void): void;
		removeEventListener(type: string, cb: (event?: EventLike) => void): void;
	};
	doc?: {
		readonly hidden: boolean;
		addEventListener(type: string, cb: () => void): void;
		removeEventListener(type: string, cb: () => void): void;
	};
};

function defaultChannel(name: string): ChannelLike | undefined {
	return typeof BroadcastChannel === "function"
		? (new BroadcastChannel(name) as unknown as ChannelLike)
		: undefined;
}

function defaultLocks(): LocksLike | undefined {
	const nav = (globalThis as { navigator?: { locks?: LocksLike } }).navigator;
	return typeof nav?.locks?.request === "function" ? nav.locks : undefined;
}

function syncUrl(bootId: string | undefined, seq: number | undefined): string {
	if (!bootId || seq === undefined) return SYNC_PATH;
	const params = new URLSearchParams({ bootId, since: String(seq) });
	return `${SYNC_PATH}?${params.toString()}`;
}

function parseJson<T>(event: { data?: unknown }): T | undefined {
	try {
		return JSON.parse(String(event.data)) as T;
	} catch {
		return undefined;
	}
}

/** Open the shared control-plane sync stream and return its cleanup function. */
export function openSyncStream(handlers: SyncHandlers, deps?: SyncDeps): () => void {
	const g = globalThis as {
		window?: SyncDeps["win"];
		document?: SyncDeps["doc"];
		EventSource?: new (url: string) => EventSourceLike;
	};
	const win = deps?.win ?? g.window;
	const doc = deps?.doc ?? g.document;
	const probe = deps?.probe ?? (() => api.server());
	const makeSource =
		deps?.createEventSource ??
		((url: string) => new (g.EventSource as new (url: string) => EventSourceLike)(url));
	const channel = (deps?.createChannel ?? defaultChannel)(CHANNEL_NAME);
	const locks = (deps?.locks ?? defaultLocks)();
	const useLeader = channel !== undefined && locks !== undefined;

	let stopped = false;
	let isLeader = false;
	let leaderLive = false;
	let live = false;
	let bootId: string | undefined;
	let seq: number | undefined;
	let source: EventSourceLike | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let failures = 0;
	let epoch = 0;
	let wasDisconnected = false;
	let lockAbort: AbortController | undefined;
	let releaseLock: (() => void) | undefined;
	let activeLock: symbol | undefined;

	const isHidden = (): boolean => doc?.hidden === true;

	const setLive = (next: boolean): void => {
		if (live === next) return;
		live = next;
		handlers.onLiveChange(next);
	};

	const post = (message: SyncChannelMessage): void => {
		try {
			channel?.postMessage(message);
		} catch {
			// Ignore closed or unavailable BroadcastChannel errors.
		}
	};

	const recordCursor = (nextBootId: string | undefined, nextSeq: number | undefined): void => {
		if (nextBootId !== undefined && nextSeq !== undefined) {
			bootId = nextBootId;
			seq = nextSeq;
		}
	};

	const clearTimer = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	const closeSource = (): void => {
		epoch += 1;
		clearTimer();
		source?.close();
		source = undefined;
	};

	const broadcastState = (stateLive: boolean): void => {
		if (bootId !== undefined && seq !== undefined) {
			post({ type: "state", live: stateLive, bootId, seq });
		} else {
			post({ type: "state", live: stateLive });
		}
	};

	const stopForUnauthorized = (broadcast: boolean): void => {
		if (stopped) return;
		if (broadcast) post({ type: "unauthorized" });
		stop();
		handlers.onUnauthorized();
	};

	const runProbe = (myEpoch: number): void => {
		probe().then(
			() => {
				if (stopped || myEpoch !== epoch || !isLeader || isHidden()) return;
				connect();
			},
			(error: unknown) => {
				if (stopped || myEpoch !== epoch || !isLeader || isHidden()) return;
				if (error instanceof UnauthorizedError) stopForUnauthorized(true);
				else scheduleReconnect();
			},
		);
	};

	const scheduleReconnect = (): void => {
		closeSource();
		if (stopped || !isLeader || isHidden()) return;
		wasDisconnected = true;
		leaderLive = false;
		setLive(false);
		broadcastState(false);
		const myEpoch = epoch;
		failures += 1;
		const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(failures, 5));
		timer = setTimeout(() => {
			timer = undefined;
			if (stopped || myEpoch !== epoch || !isLeader || isHidden()) return;
			runProbe(myEpoch);
		}, delay);
	};

	const wakeReconnect = (): void => {
		if (stopped || !isLeader || isHidden()) return;
		closeSource();
		failures = 0;
		runProbe(epoch);
	};

	const connect = (): void => {
		if (stopped || !isLeader || isHidden()) return;
		closeSource();
		const myEpoch = epoch;
		const sentCursor = bootId !== undefined && seq !== undefined;
		const es = makeSource(syncUrl(bootId, seq));
		source = es;

		es.addEventListener("ready", (event) => {
			if (stopped || myEpoch !== epoch || source !== es) return;
			const data = parseJson<SyncReadyEvent>(event);
			if (!data) return;
			recordCursor(data.bootId, data.seq);
			failures = 0;
			leaderLive = true;
			setLive(true);
			broadcastState(true);
			// If we reconnected without sending a cursor after a drop, force a refetch to close the gap.
			if (wasDisconnected && !sentCursor) {
				wasDisconnected = false;
				handlers.onReset();
				post({ type: "reset", bootId: data.bootId, seq: data.seq });
				return;
			}
			wasDisconnected = false;
		});

		es.addEventListener("sync", (event) => {
			if (stopped || myEpoch !== epoch || source !== es) return;
			const data = parseJson<SyncUpdateEvent>(event);
			if (!data || !Array.isArray(data.topics)) return;
			recordCursor(data.bootId, data.seq);
			failures = 0;
			wasDisconnected = false;
			leaderLive = true;
			setLive(true);
			handlers.onTopics(data.topics);
			post({ type: "sync", bootId: data.bootId, seq: data.seq, topics: data.topics });
		});

		es.addEventListener("reset", (event) => {
			if (stopped || myEpoch !== epoch || source !== es) return;
			const data = parseJson<SyncResetEvent>(event);
			if (!data) return;
			recordCursor(data.bootId, data.seq);
			failures = 0;
			wasDisconnected = false;
			leaderLive = true;
			setLive(true);
			handlers.onReset();
			post({ type: "reset", bootId: data.bootId, seq: data.seq });
		});

		es.addEventListener("end", () => {
			if (stopped || myEpoch !== epoch || source !== es) return;
			scheduleReconnect();
		});

		es.addEventListener("error", () => {
			if (stopped || myEpoch !== epoch || source !== es) return;
			scheduleReconnect();
		});
	};

	const startDirect = (): void => {
		if (stopped || isHidden() || isLeader) return;
		isLeader = true;
		connect();
	};

	const releaseIfHeld = (): void => {
		lockAbort?.abort();
		lockAbort = undefined;
		activeLock = undefined;
		const wasLeader = isLeader;
		closeSource();
		if (wasLeader) {
			leaderLive = false;
			isLeader = false;
			if (useLeader) broadcastState(false);
		}
		const release = releaseLock;
		releaseLock = undefined;
		release?.();
	};

	const acquireLock = (): void => {
		if (stopped || isHidden()) return;
		if (!useLeader) {
			startDirect();
			return;
		}
		if (isLeader || lockAbort !== undefined) return;
		const ac = new AbortController();
		lockAbort = ac;
		void locks
			.request(LOCK_NAME, { signal: ac.signal }, async () => {
				if (lockAbort === ac) lockAbort = undefined;
				if (ac.signal.aborted || stopped || isHidden()) return;
				const token = Symbol();
				activeLock = token;
				isLeader = true;
				let resolve: () => void = () => {};
				const promise = new Promise<void>((res) => {
					resolve = res;
				});
				releaseLock = resolve;
				try {
					connect();
					await promise;
				} catch {
					resolve();
				} finally {
					if (activeLock === token) {
						activeLock = undefined;
						closeSource();
						isLeader = false;
						leaderLive = false;
					}
					if (releaseLock === resolve) releaseLock = undefined;
				}
			})
			.catch((error: unknown) => {
				if (lockAbort === ac) lockAbort = undefined;
				if (stopped || isHidden()) return;
				if (error instanceof DOMException && error.name === "AbortError") return;
				if (error instanceof Error && error.name === "AbortError") return;
				startDirect();
			});
	};

	if (channel) {
		channel.onmessage = (event) => {
			if (stopped) return;
			const msg = event.data as SyncChannelMessage | null | undefined;
			if (!msg || typeof msg !== "object") return;
			switch (msg.type) {
				case "hello":
					if (isLeader) broadcastState(leaderLive);
					break;
				case "state":
					recordCursor(msg.bootId, msg.seq);
					if (!isLeader && !isHidden()) setLive(msg.live);
					break;
				case "sync":
					recordCursor(msg.bootId, msg.seq);
					if (isHidden()) return;
					setLive(true);
					handlers.onTopics(msg.topics);
					break;
				case "reset":
					recordCursor(msg.bootId, msg.seq);
					if (isHidden()) return;
					setLive(true);
					handlers.onReset();
					break;
				case "unauthorized":
					stopForUnauthorized(false);
					break;
			}
		};
	}

	const onVisibility = (): void => {
		if (stopped) return;
		if (isHidden()) {
			releaseIfHeld();
			setLive(false);
			return;
		}
		// Refresh once on wake whether this tab becomes leader or stays follower.
		handlers.onReset();
		if (useLeader) post({ type: "hello" });
		acquireLock();
	};

	const onPageHide = (): void => {
		if (stopped) return;
		releaseIfHeld();
		setLive(false);
	};

	const onPageShow = (event?: EventLike): void => {
		if (stopped || isHidden() || event?.persisted !== true) return;
		handlers.onReset();
		if (useLeader) post({ type: "hello" });
		acquireLock();
	};

	const onOnline = (): void => {
		if (stopped || !isLeader || isHidden()) return;
		if (source?.readyState === 0 && timer === undefined) return;
		wakeReconnect();
	};

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		releaseIfHeld();
		doc?.removeEventListener("visibilitychange", onVisibility);
		win?.removeEventListener("pagehide", onPageHide);
		win?.removeEventListener("pageshow", onPageShow);
		win?.removeEventListener("online", onOnline);
		if (channel) {
			channel.onmessage = null;
			channel.close();
		}
	};

	doc?.addEventListener("visibilitychange", onVisibility);
	win?.addEventListener("pagehide", onPageHide);
	win?.addEventListener("pageshow", onPageShow);
	win?.addEventListener("online", onOnline);

	if (!isHidden()) {
		if (useLeader) post({ type: "hello" });
		acquireLock();
	}

	return stop;
}
