// Shared wire types and cursor helpers for the ephemeral `/api/sync/stream` control-plane SSE channel (Continuity Stage 2).

/** Resource surfaces invalidated over `/api/sync/stream`; payloads are never pushed on the stream. */
export type SyncTopic = "bots" | "rooms" | "inbox" | "desk" | "jobs" | "browser";

/** Canonical topic order used when serializing coalesced invalidations and full resets. */
export const ALL_SYNC_TOPICS: readonly SyncTopic[] = [
	"bots",
	"rooms",
	"inbox",
	"desk",
	"jobs",
	"browser",
];

/** Initial frame sent on a fresh connection or a caught-up reconnect. */
export type SyncReadyEvent = { bootId: string; seq: number };

/** Coalesced topic invalidation frame emitted after commits or out-of-band mutations settle. */
export type SyncUpdateEvent = { bootId: string; seq: number; topics: SyncTopic[] };

/** Full refetch signal sent when the server restarted (`bootId` changed), a cursor overflowed, or a cursor was malformed. */
export type SyncResetEvent = { bootId: string; seq: number };

/** Parsed `(bootId, seq)` resume cursor carried in `Last-Event-ID` or `?bootId=&since=`. */
export type SyncCursor = { bootId: string; seq: number };

const BOOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SEQ_RE = /^\d{1,15}$/;

/** Format a `(bootId, seq)` cursor for the SSE `id:` field. */
export function formatSyncEventId(bootId: string, seq: number): string {
	return `${bootId}:${seq}`;
}

/** Parse a `<bootId>:<seq>` cursor string; returns `undefined` if malformed. */
export function parseSyncEventId(raw: string): SyncCursor | undefined {
	const colon = raw.indexOf(":");
	if (colon <= 0 || colon !== raw.lastIndexOf(":")) return undefined;
	const bootId = raw.slice(0, colon);
	const seqText = raw.slice(colon + 1);
	if (!BOOT_ID_RE.test(bootId) || !SEQ_RE.test(seqText)) return undefined;
	const seq = Number(seqText);
	if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
	return { bootId, seq };
}

/** Validate separate `bootId` and `since` query parameters; returns `undefined` if malformed. */
export function parseSyncCursorParts(
	bootId: string | null,
	since: string | null,
): SyncCursor | undefined {
	if (bootId === null || since === null) return undefined;
	if (!BOOT_ID_RE.test(bootId) || !SEQ_RE.test(since)) return undefined;
	const seq = Number(since);
	if (!Number.isSafeInteger(seq) || seq < 0) return undefined;
	return { bootId, seq };
}
