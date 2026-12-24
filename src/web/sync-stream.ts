// Ephemeral control-plane SSE invalidation hub for `GET /api/sync/stream` (Continuity Stage 2, docs/apple-continuity-architecture.md §4 item 2).
// Emits only `{ bootId, seq, topics }` invalidations (never payloads) with a bounded ring buffer and fixed trailing coalescing window.
//
// pi-durable APIs (1.6.1): `Session.observeCommits()` emits `CommitPublication { seq, changes }` synchronously with no
// Session API calls allowed inside `advance` (node_modules/@earendil-works/pi-durable/dist/types.d.ts:862-935, 1124-1135).
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
	AssistantEntry,
	type CommitChange,
	type CommitObservation,
	type CommitPublication,
	type LiveState,
	ResetEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { APPROVAL_REF_ENTRY_KIND } from "../core/approval-store.ts";
import { ASK_CANCELLED_ENTRY_KIND } from "../core/ask-cancel.ts";
import type { BotHarness } from "../core/harness.ts";
import { ROOM_MSG_KIND, ROOM_NOTE_KIND, ROOM_TASK_KIND } from "../core/rooms-store.ts";
import { suggestionFromEntry } from "../core/routine-feedback.ts";
import {
	ROUTINE_ENTRY_KIND,
	ROUTINE_MISSED_ENTRY_KIND,
	ROUTINE_PAUSED_ENTRY_KIND,
} from "../core/routine-store.ts";
import { STOPPED_ENTRY_KIND } from "../core/stopped.ts";
import { ASK_ENTRY_KIND, ASK_REPLY_ENTRY_KIND } from "../core/team.ts";
import {
	MONTHLY_WARNING_ENTRY_KIND,
	SPEND_LIMIT_ENTRY_KIND,
	WEEKLY_LIMIT_ENTRY_KIND,
	WEEKLY_WARNING_ENTRY_KIND,
} from "../core/usage.ts";
import { USER_ENTRY_KIND } from "../core/user-input.ts";
import {
	ALL_SYNC_TOPICS,
	formatSyncEventId,
	parseSyncCursorParts,
	parseSyncEventId,
	type SyncCursor,
	type SyncReadyEvent,
	type SyncResetEvent,
	type SyncTopic,
	type SyncUpdateEvent,
} from "../shared/sync.ts";
import type { StreamRegistry } from "./stream.ts";

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_RING_SIZE = 256;
const MAX_PENDING_BYTES = 1_000_000;

const BOT_DOC_KINDS = new Set([
	"pibot.bots",
	"pibot.primary",
	"pibot.order",
	"pibot.binding",
	"pibot.routine",
	"pibot.routine-index",
	"pibot.owner",
	"pi.agent",
]);
const ROOM_DOC_KINDS = new Set(["pibot.room", "pibot.rooms", "pibot.room-run"]);
const INBOX_DOC_KINDS = new Set(["pibot.approval", "pibot.approval-index", "pibot.snoozes"]);
const JOB_DOC_KINDS = new Set(["pibot.job", "pibot.job-index"]);
const BOT_ENTRY_KINDS = new Set([
	USER_ENTRY_KIND,
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_CANCELLED_ENTRY_KIND,
	ROUTINE_ENTRY_KIND,
	ROUTINE_MISSED_ENTRY_KIND,
	ROUTINE_PAUSED_ENTRY_KIND,
	STOPPED_ENTRY_KIND,
	SPEND_LIMIT_ENTRY_KIND,
	MONTHLY_WARNING_ENTRY_KIND,
	WEEKLY_LIMIT_ENTRY_KIND,
	WEEKLY_WARNING_ENTRY_KIND,
	"pibot.job-wake",
]);
const ROOM_ENTRY_KINDS = new Set([ROOM_MSG_KIND, ROOM_NOTE_KIND, APPROVAL_REF_ENTRY_KIND]);

/** Options for creating the server's ephemeral `SyncHub`. */
export type SyncHubOptions = {
	bot: BotHarness;
	/** Fixed trailing coalescing window in ms (default 150). */
	debounceMs?: number;
	/** Bounded invalidation ring buffer length (default 256). */
	ringSize?: number;
};

/** Parsed cursor request from `Last-Event-ID` or `?bootId=&since=`. */
export type ParsedSyncCursor =
	{ kind: "fresh" } | { kind: "invalid" } | { kind: "cursor"; cursor: SyncCursor };

/** Initial frame computed synchronously when attaching an SSE subscriber. */
export type SyncInitialFrame =
	| { event: "ready"; data: SyncReadyEvent }
	| { event: "sync"; data: SyncUpdateEvent }
	| { event: "reset"; data: SyncResetEvent };

/** Ephemeral invalidation hub shared across all `/api/sync/stream` clients of one web server. */
export type SyncHub = {
	readonly bootId: string;
	/** Queue one or more topics for the current fixed trailing flush window. */
	emit(...topics: SyncTopic[]): void;
	/** Notify subscribers after an unread override changed or cleared without advancing `seen_markers`. */
	emitUnread(target: string): void;
	/** Compute the initial SSE frame for a fresh, resumed, or invalid cursor and subscribe to future flushes. */
	connect(
		cursor: ParsedSyncCursor,
		listener: (event: SyncUpdateEvent) => void,
	): { initial: SyncInitialFrame; unsubscribe: () => void };
	/** Stop timers and detach all commit, seen, browser, and connector observers. */
	close(): void;
};

function orderTopics(set: ReadonlySet<SyncTopic>): SyncTopic[] {
	return ALL_SYNC_TOPICS.filter((topic) => set.has(topic));
}

function frame(event: string, data: SyncReadyEvent | SyncUpdateEvent | SyncResetEvent): string {
	return `event: ${event}\nid: ${formatSyncEventId(data.bootId, data.seq)}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Parse resume state from `Last-Event-ID` (preferred) or `?bootId=&since=`, failing closed to `invalid` on malformed input. */
export function parseSyncCursor(req: IncomingMessage, url: URL): ParsedSyncCursor {
	const header = req.headers["last-event-id"];
	if (typeof header === "string" && header.length > 0) {
		const parsed = parseSyncEventId(header);
		return parsed ? { kind: "cursor", cursor: parsed } : { kind: "invalid" };
	}
	if (url.searchParams.has("bootId") || url.searchParams.has("since")) {
		const parsed = parseSyncCursorParts(
			url.searchParams.get("bootId"),
			url.searchParams.get("since"),
		);
		return parsed ? { kind: "cursor", cursor: parsed } : { kind: "invalid" };
	}
	return { kind: "fresh" };
}

/** Create the ephemeral server-side `SyncHub` backed by `observeCommits` and out-of-band listeners. */
export function createSyncHub(options: SyncHubOptions): SyncHub {
	const { bot } = options;
	const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
	const ringSize = Math.max(1, options.ringSize ?? DEFAULT_RING_SIZE);
	const bootId = randomUUID();
	let seq = 0;
	const ring: { seq: number; topics: readonly SyncTopic[] }[] = [];
	const pending = new Set<SyncTopic>();
	const listeners = new Set<(event: SyncUpdateEvent) => void>();
	const liveKeys = new Map<number, string>();
	let flushTimer: NodeJS.Timeout | undefined;
	let closed = false;

	const flush = (): void => {
		flushTimer = undefined;
		if (closed || pending.size === 0) return;
		const topics = orderTopics(pending);
		pending.clear();
		seq += 1;
		ring.push({ seq, topics });
		if (ring.length > ringSize) ring.shift();
		const event: SyncUpdateEvent = { bootId, seq, topics };
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// Subscriber failures never disrupt other clients or hub state.
			}
		}
	};

	const emit = (...topics: SyncTopic[]): void => {
		if (closed || topics.length === 0) return;
		for (const topic of topics) pending.add(topic);
		// Fixed trailing window so continuous commits never starve invalidations.
		if (!flushTimer) {
			flushTimer = setTimeout(flush, debounceMs);
			flushTimer.unref();
		}
	};

	const collectChange = (change: CommitChange, out: Set<SyncTopic>): void => {
		if (change.type === "document") {
			const kind = change.record.kind;
			if (kind === "pi.live" && change.conversationId !== undefined) {
				const convId = Number(change.conversationId);
				if (change.kind === "retire") {
					liveKeys.delete(convId);
					out.add("bots");
					return;
				}
				if (change.kind !== "change") return;
				const live = change.value as LiveState | undefined;
				const key = `${live?.run !== undefined ? 1 : 0}:${live?.runFailure?.taskId ?? ""}:${live?.runFailure?.reason ?? ""}`;
				if (liveKeys.get(convId) === key) return;
				liveKeys.set(convId, key);
				out.add("bots");
				return;
			}
			if (kind === "pibot.bot") {
				out.add("bots");
				out.add("rooms");
				out.add("inbox");
				out.add("desk");
				out.add("jobs");
			} else if (BOT_DOC_KINDS.has(kind)) {
				out.add("bots");
			} else if (ROOM_DOC_KINDS.has(kind)) {
				out.add("rooms");
			} else if (INBOX_DOC_KINDS.has(kind)) {
				out.add("inbox");
			} else if (JOB_DOC_KINDS.has(kind)) {
				out.add("jobs");
				out.add("inbox");
				out.add("desk");
			} else if (kind === "pibot.browser-handoff") {
				out.add("browser");
			}
			return;
		}
		if (change.type === "entry") {
			const entry = change.value;
			if (ROOM_ENTRY_KINDS.has(entry.kind)) {
				out.add("rooms");
			} else if (entry.kind === "pibot.job-result") {
				out.add("bots");
				out.add("desk");
			} else if (
				BOT_ENTRY_KINDS.has(entry.kind) ||
				UserEntry.is(entry) ||
				AssistantEntry.is(entry) ||
				ResetEntry.is(entry) ||
				suggestionFromEntry(entry) !== undefined
			) {
				out.add("bots");
			}
			return;
		}
		if (change.type === "task" && change.value.kind === ROOM_TASK_KIND) {
			out.add("rooms");
		}
	};

	const onPublication = (publication: CommitPublication): void => {
		if (closed) return;
		try {
			const touched = new Set<SyncTopic>();
			for (const change of publication.changes) collectChange(change, touched);
			if (touched.size > 0) emit(...touched);
		} catch {
			// Never throw out of observeCommits.advance, or pi-durable detaches it permanently.
		}
	};

	const observation: CommitObservation = bot.harness.observeCommits({
		advance: onPublication,
		end: () => {},
	});
	const offSeen = bot.notifications.seen.subscribe((target) => {
		if (target.startsWith("room:")) emit("rooms");
		else emit("bots", "desk");
	});
	const offBrowser = bot.browser.subscribeAnyStatus(() => emit("browser"));
	const offConnectors = bot.connectors.subscribeStatus(() => emit("bots"));

	const initialFrame = (parsed: ParsedSyncCursor): SyncInitialFrame => {
		if (parsed.kind === "fresh") {
			return { event: "ready", data: { bootId, seq } };
		}
		if (parsed.kind === "invalid") {
			return { event: "reset", data: { bootId, seq } };
		}
		const { cursor } = parsed;
		if (cursor.bootId !== bootId || cursor.seq > seq) {
			return { event: "reset", data: { bootId, seq } };
		}
		if (cursor.seq === seq) {
			return { event: "ready", data: { bootId, seq } };
		}
		const oldestSeq = ring[0]?.seq;
		if (oldestSeq === undefined || cursor.seq < oldestSeq - 1) {
			return { event: "reset", data: { bootId, seq } };
		}
		const missed = new Set<SyncTopic>();
		for (const item of ring) {
			if (item.seq > cursor.seq) {
				for (const topic of item.topics) missed.add(topic);
			}
		}
		return missed.size > 0
			? { event: "sync", data: { bootId, seq, topics: orderTopics(missed) } }
			: { event: "ready", data: { bootId, seq } };
	};

	return {
		bootId,
		emit,
		emitUnread(target) {
			emit(target.startsWith("room:") ? "rooms" : "bots");
		},
		connect(cursor, listener) {
			const initial = initialFrame(cursor);
			listeners.add(listener);
			return {
				initial,
				unsubscribe: () => {
					listeners.delete(listener);
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = undefined;
			}
			pending.clear();
			listeners.clear();
			liveKeys.clear();
			observation.detach();
			offSeen();
			offBrowser();
			offConnectors();
		},
	};
}

/** Stream ephemeral topic invalidations over SSE until client close, sign-out, or shutdown. */
export function serveSyncStream(options: {
	req: IncomingMessage;
	res: ServerResponse;
	url: URL;
	hub: SyncHub;
	registry: StreamRegistry;
	heartbeatMs: number;
	signedIn: () => boolean;
}): void {
	const { req, res, url, hub, registry, heartbeatMs } = options;
	let closed = false;
	let heartbeat: NodeJS.Timeout | undefined;
	let unsubscribe: (() => void) | undefined;

	const finish = (reason?: string): void => {
		if (closed) return;
		closed = true;
		if (heartbeat) clearInterval(heartbeat);
		unsubscribe?.();
		unsubscribe = undefined;
		registry.remove(stream);
		if (reason && !res.writableEnded && !res.destroyed) {
			res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
		}
		if (!res.writableEnded) res.end();
	};
	const stream = {
		close: async (reason: string) => {
			finish(reason);
		},
	};

	registry.add(stream);
	res.on("close", () => finish());
	req.on("error", () => finish());

	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-store",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.write("retry: 3000\n\n");
	res.flushHeaders();

	const write = (text: string): void => {
		if (closed) return;
		res.write(text);
		if (res.writableLength > MAX_PENDING_BYTES) finish("slow client");
	};

	const attached = hub.connect(parseSyncCursor(req, url), (event) => {
		write(frame("sync", event));
	});
	unsubscribe = attached.unsubscribe;
	write(frame(attached.initial.event, attached.initial.data));

	heartbeat = setInterval(() => {
		if (options.signedIn()) write(": hb\n\n");
		else finish("signed out");
	}, heartbeatMs);
	heartbeat.unref();
}
