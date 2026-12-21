// The live stream of one bot (SSE). We close and reopen the EventSource ourselves instead of letting the browser
// retry, so every reconnect carries `?lastEventId=<cursor>` (only newer entries are sent). After an error we first
// ask the API whether the session is still valid: an EventSource error does not tell a 401 from a dropped network.
import { api, UnauthorizedError } from "./api.ts";
import type { RoomSnapshotEvent, RoomUpdateEvent } from "./rooms.ts";
import type { SnapshotEvent, UpdateEvent } from "./state.ts";

export type StreamStatus = "connecting" | "live" | "reconnecting";

/** The handlers of one stream; a bot's chat and a room's log differ only in the entries their frames carry. */
export type StreamHandlers<S = SnapshotEvent, U = UpdateEvent> = {
	/** The newest entry id the client holds (0 = none): where a reconnect resumes. */
	cursor(): number;
	/** Optional gate checked before reconnecting after `end` or error; false stops the stream permanently. */
	shouldReconnect?(): boolean;
	onSnapshot(event: S, eventId: string): void;
	onUpdate(event: U, eventId: string): void;
	onStatus(status: StreamStatus): void;
	onUnauthorized(): void;
};

const MAX_BACKOFF_MS = 15_000;
const WAKE_AWAY_MS = 20_000;

/** Optional injectable dependencies for deterministic unit tests. */
export type StreamDeps = {
	now?: () => number;
	probe?: () => Promise<unknown>;
};

/** Opens a bot's stream; returns the function that closes it for good. */
export function openStream(slug: string, handlers: StreamHandlers, deps?: StreamDeps): () => void {
	return openStreamAt(`/api/bots/${encodeURIComponent(slug)}/stream`, handlers, deps);
}

/** Opens a room's stream (`/api/rooms/:id/stream`) with the same reconnect and resume rules. */
export function openRoomStream(
	id: string,
	handlers: StreamHandlers<RoomSnapshotEvent, RoomUpdateEvent>,
	deps?: StreamDeps,
): () => void {
	return openStreamAt(`/api/rooms/${encodeURIComponent(id)}/stream`, handlers, deps);
}

/** Opens a background job's live transcript stream (`/api/bots/:slug/jobs/:id/stream`). */
export function openJobStream(
	slug: string,
	id: string,
	handlers: StreamHandlers,
	deps?: StreamDeps,
): () => void {
	return openStreamAt(
		`/api/bots/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(id)}/stream`,
		handlers,
		deps,
	);
}

type StreamEventLike = { data?: unknown; lastEventId?: string };

type StreamGlobals = {
	window?: {
		addEventListener(type: string, cb: () => void): void;
		removeEventListener(type: string, cb: () => void): void;
	};
	document?: {
		readonly visibilityState: string;
		addEventListener(type: string, cb: () => void): void;
		removeEventListener(type: string, cb: () => void): void;
	};
};

function streamGlobals(): StreamGlobals {
	return globalThis as unknown as StreamGlobals;
}

/** The one machine behind both: `path` is the stream's URL without the query. */
function openStreamAt<S, U>(
	path: string,
	handlers: StreamHandlers<S, U>,
	deps?: StreamDeps,
): () => void {
	const g = streamGlobals();
	const now = deps?.now ?? Date.now;
	const probeSession = deps?.probe ?? (() => api.bots());
	let source: EventSource | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let failures = 0;
	let epoch = 0;
	let hiddenAt: number | undefined;

	const clearTimer = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	const runProbe = (myEpoch: number): void => {
		probeSession().then(
			() => {
				if (stopped || myEpoch !== epoch) return;
				connect();
			},
			(error: unknown) => {
				if (stopped || myEpoch !== epoch) return;
				if (error instanceof UnauthorizedError) handlers.onUnauthorized();
				else reconnect();
			},
		);
	};

	const reconnect = (): void => {
		clearTimer();
		source?.close();
		source = undefined;
		if (stopped) return;
		if (handlers.shouldReconnect?.() === false) {
			stopped = true;
			return;
		}
		const myEpoch = ++epoch;
		handlers.onStatus("reconnecting");
		failures++;
		const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(failures, 5));
		timer = setTimeout(() => {
			timer = undefined;
			if (stopped || myEpoch !== epoch) return;
			runProbe(myEpoch);
		}, delay);
	};

	const wakeReconnect = (): void => {
		if (stopped) return;
		if (handlers.shouldReconnect?.() === false) {
			stopped = true;
			clearTimer();
			source?.close();
			source = undefined;
			return;
		}
		clearTimer();
		failures = 0;
		const myEpoch = ++epoch;
		handlers.onStatus("reconnecting");
		runProbe(myEpoch);
	};

	const connect = (): void => {
		if (stopped) return;
		clearTimer();
		source?.close();
		source = undefined;
		epoch += 1;
		const cursor = handlers.cursor();
		const query = cursor > 0 ? `?lastEventId=${cursor}` : "";
		const es = new EventSource(`${path}${query}`);
		source = es;
		const parse = (event: StreamEventLike): unknown => JSON.parse(String(event.data));
		es.addEventListener("snapshot", (rawEvent) => {
			if (stopped || source !== es) return;
			const event = rawEvent as unknown as StreamEventLike;
			failures = 0;
			handlers.onStatus("live");
			handlers.onSnapshot(parse(event) as S, event.lastEventId ?? "");
		});
		es.addEventListener("update", (rawEvent) => {
			if (stopped || source !== es) return;
			const event = rawEvent as unknown as StreamEventLike;
			handlers.onUpdate(parse(event) as U, event.lastEventId ?? "");
		});
		es.addEventListener("end", () => {
			if (stopped || source !== es) return;
			reconnect();
		});
		es.addEventListener("error", () => {
			if (stopped || source !== es) return;
			reconnect();
		});
	};

	const onOnline = (): void => {
		if (stopped) return;
		if (source?.readyState === EventSource.CONNECTING && timer === undefined) return;
		wakeReconnect();
	};

	const onVisibility = (): void => {
		const doc = g.document;
		if (stopped || !doc) return;
		if (doc.visibilityState === "hidden") {
			hiddenAt = now();
			return;
		}
		if (doc.visibilityState !== "visible") return;
		const awayMs = hiddenAt !== undefined ? Math.max(0, now() - hiddenAt) : 0;
		hiddenAt = undefined;
		if (
			source === undefined ||
			source.readyState === EventSource.CLOSED ||
			timer !== undefined ||
			awayMs >= WAKE_AWAY_MS
		) {
			wakeReconnect();
		}
	};

	g.window?.addEventListener("online", onOnline);
	g.document?.addEventListener("visibilitychange", onVisibility);

	handlers.onStatus("connecting");
	connect();
	return () => {
		stopped = true;
		epoch += 1;
		clearTimer();
		source?.close();
		source = undefined;
		g.window?.removeEventListener("online", onOnline);
		g.document?.removeEventListener("visibilitychange", onVisibility);
	};
}
