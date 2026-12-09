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
	onSnapshot(event: S, eventId: string): void;
	onUpdate(event: U, eventId: string): void;
	onStatus(status: StreamStatus): void;
	onUnauthorized(): void;
};

const MAX_BACKOFF_MS = 15_000;

/** Opens a bot's stream; returns the function that closes it for good. */
export function openStream(slug: string, handlers: StreamHandlers): () => void {
	return openStreamAt(`/api/bots/${encodeURIComponent(slug)}/stream`, handlers);
}

/** Opens a room's stream (`/api/rooms/:id/stream`) with the same reconnect and resume rules. */
export function openRoomStream(
	id: string,
	handlers: StreamHandlers<RoomSnapshotEvent, RoomUpdateEvent>,
): () => void {
	return openStreamAt(`/api/rooms/${encodeURIComponent(id)}/stream`, handlers);
}

/** The one machine behind both: `path` is the stream's URL without the query. */
function openStreamAt<S, U>(path: string, handlers: StreamHandlers<S, U>): () => void {
	let source: EventSource | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let failures = 0;

	const reconnect = (): void => {
		source?.close();
		source = undefined;
		if (stopped) return;
		handlers.onStatus("reconnecting");
		failures++;
		const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(failures, 5));
		timer = setTimeout(() => {
			api.bots().then(connect, (error: unknown) => {
				if (error instanceof UnauthorizedError) handlers.onUnauthorized();
				else reconnect();
			});
		}, delay);
	};

	const connect = (): void => {
		if (stopped) return;
		const cursor = handlers.cursor();
		const query = cursor > 0 ? `?lastEventId=${cursor}` : "";
		const es = new EventSource(`${path}${query}`);
		source = es;
		const parse = (event: MessageEvent): unknown => JSON.parse(String(event.data));
		es.addEventListener("snapshot", (event) => {
			failures = 0;
			handlers.onStatus("live");
			handlers.onSnapshot(parse(event) as S, event.lastEventId);
		});
		es.addEventListener("update", (event) => {
			handlers.onUpdate(parse(event) as U, event.lastEventId);
		});
		es.addEventListener("end", () => reconnect());
		es.addEventListener("error", () => reconnect());
	};

	handlers.onStatus("connecting");
	connect();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		source?.close();
	};
}
