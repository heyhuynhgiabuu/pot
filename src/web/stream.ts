// SSE live stream of one bot (docs/history/plan-log.md "M2 design"/"Stream"): `Conversation.watch()` values → DTO events.
//
//   event: snapshot   first event: { entries, live, gap, nextBefore? }
//   event: update     later: { entries, live } — only when something changed
//   event: end        { reason } — shutdown, the watch ended, or the session was signed out (the client reconnects
//                     with Last-Event-ID)
//   id:               the newest transcript entry id the client has after this event
//   : hb              comment every `heartbeatMs`
//
// A fresh connection gets the newest ≤ 50 entries; a reconnect with `Last-Event-ID: N` (or `?lastEventId=N`) gets only
// entries with id > N. If more than the window (500 entries) happened meanwhile, `gap: true` tells the client to
// refetch through `GET …/messages`. Entries are never resent: each is sent once, by raising `lastSent`.
//
// pi-durable APIs (1.6.1): `Conversation.watch(context, window?)` → `ConversationWatch = WatchHandle<ConversationView>`
// (dist/harness/types.d.ts:914-916; `WatchHandle.start/stop/closed/value`: chord dist/watch.d.ts); `ConversationWindow`
// `{ from?, min?, max? }` and `ConversationView.before` (dist/harness/view.d.ts:6-34).
import type { IncomingMessage, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	Conversation,
	ConversationView,
	ConversationWatch,
	EntryId,
	EntryRecord,
} from "@earendil-works/pi-durable";
import { entryDtos, type LiveDto, viewLive } from "./dto.ts";

const ctx = BACKGROUND_CONTEXT;
const WINDOW_MIN = 50;
const WINDOW_MAX = 500;
export type StreamWindow = { min: number; max: number };
/** A client that lets this much output pile up is too slow: drop it (it reconnects with Last-Event-ID). */
const MAX_PENDING_BYTES = 1_000_000;

type ActiveStream = { close(reason: string): Promise<void> };

/** The open streams of a server: for shutdown, the stream cap, and tests (`stats()`). */
export class StreamRegistry {
	private readonly streams = new Set<ActiveStream>();
	private watches = 0;
	readonly maxStreams: number;

	constructor(maxStreams = 64) {
		this.maxStreams = maxStreams;
	}

	get full(): boolean {
		return this.streams.size >= this.maxStreams;
	}

	add(stream: ActiveStream): void {
		this.streams.add(stream);
	}

	remove(stream: ActiveStream): void {
		this.streams.delete(stream);
	}

	watchOpened(watch: ConversationWatch): void {
		this.watches++;
		void watch.closed.then(() => {
			this.watches--;
		});
	}

	/** `streams`: open SSE responses; `watches`: `conversation.watch()` handles not yet terminated. */
	stats(): { streams: number; watches: number } {
		return { streams: this.streams.size, watches: this.watches };
	}

	async closeAll(reason: string): Promise<void> {
		await Promise.all([...this.streams].map((stream) => stream.close(reason)));
	}
}

/** `Last-Event-ID` header, else `?lastEventId=`: a non-negative integer entry id, else undefined. */
export function parseLastEventId(req: IncomingMessage, url: URL): number | undefined {
	const header = req.headers["last-event-id"];
	const raw =
		(typeof header === "string" ? header : undefined) ?? url.searchParams.get("lastEventId");
	if (raw === null || raw === undefined || !/^\d{1,15}$/.test(raw)) return undefined;
	return Number(raw);
}

function frame(event: string, data: unknown, id?: number): string {
	return `event: ${event}\n${id !== undefined ? `id: ${id}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
}

export async function serveStream(options: {
	req: IncomingMessage;
	res: ServerResponse;
	conversation: Conversation;
	registry: StreamRegistry;
	heartbeatMs: number;
	resumeFrom?: number;
	/** Entries a stream window holds (default 50..500); small values only for tests. */
	window?: StreamWindow;
	/** Entry → wire DTOs; default `entryDtos` (a bot's chat). A room's log passes its own (`roomEntryDtos`). */
	toDtos?: (
		entries: readonly EntryRecord[],
		contextEntries?: readonly EntryRecord[],
	) => unknown[] | Promise<unknown[]>;
	/** Live → wire DTO, with the bot's connector catalog when streaming its chat. */
	toLive?: (view: ConversationView) => LiveDto;
	/** Asked at every heartbeat: false (logged out, signed out everywhere) ends the stream. */
	signedIn: () => boolean;
}): Promise<void> {
	const { req, res, conversation, registry, heartbeatMs, resumeFrom } = options;
	const toDtos = options.toDtos ?? ((items: readonly EntryRecord[]) => entryDtos(items));
	const toLive = options.toLive ?? viewLive;
	let closed = false;
	let watch: ConversationWatch | undefined;
	let heartbeat: NodeJS.Timeout | undefined;

	const stream: ActiveStream = { close: (reason) => finish(reason) };
	const finish = async (reason?: string): Promise<void> => {
		if (closed) return;
		closed = true;
		if (heartbeat) clearInterval(heartbeat);
		registry.remove(stream);
		if (reason && !res.writableEnded && !res.destroyed) res.write(frame("end", { reason }));
		if (!res.writableEnded) res.end();
		await watch?.stop(); // a watch that never gets stopped is a leak: stop on every way out
	};
	registry.add(stream);
	res.on("close", () => void finish());
	req.on("error", () => void finish());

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
		if (res.writableLength > MAX_PENDING_BYTES) void finish("slow client");
	};

	try {
		watch = await conversation.watch(ctx, {
			min: options.window?.min ?? WINDOW_MIN,
			max: options.window?.max ?? WINDOW_MAX,
			...(resumeFrom !== undefined ? { from: (resumeFrom + 1) as EntryId } : {}),
		});
	} catch (error) {
		write(
			frame("end", { reason: `watch failed: ${error instanceof Error ? error.message : error}` }),
		);
		await finish();
		return;
	}
	registry.watchOpened(watch);
	if (closed) {
		await watch.stop(); // the client left while the watch was being attached
		return;
	}

	// Entries the client already has are not resent: `lastSent` only grows.
	let lastSent = resumeFrom ?? 0;
	const first = watch.value;
	const newest = (first.entries.at(-1)?.id ?? first.before ?? 0) as number;
	// A resume id past the newest entry (another data dir, a client bug) would drop every later entry: clamp it to
	// the newest and report a gap, so the client refetches through /messages instead of silently missing output.
	const beyondNewest = resumeFrom !== undefined && resumeFrom > newest;
	if (beyondNewest) lastSent = newest;
	const firstNew = first.entries.filter((entry) => (entry.id as number) > lastSent);
	const gap =
		beyondNewest ||
		(resumeFrom !== undefined &&
			first.before !== undefined &&
			(first.before as number) > resumeFrom);
	if (firstNew.length > 0) lastSent = firstNew[firstNew.length - 1]?.id as number;
	const oldest = first.entries[0]?.id as number | undefined;
	const nextBefore =
		resumeFrom === undefined && first.before !== undefined
			? (oldest ?? (first.before as number) + 1)
			: undefined;
	const firstLive = toLive(first);
	let lastLive = JSON.stringify(firstLive);
	const firstDtos = await toDtos(firstNew, first.entries);
	if (closed) {
		await watch.stop();
		return;
	}
	write(
		frame(
			"snapshot",
			{
				entries: firstDtos,
				live: firstLive,
				gap,
				...(nextBefore !== undefined ? { nextBefore } : {}),
			},
			lastSent > 0 ? lastSent : undefined,
		),
	);

	watch.start(async (call) => {
		if (call.kind !== "value" || closed) return; // a `failed` call keeps the watch open; the next value is complete
		const fresh = call.value.entries.filter((entry) => (entry.id as number) > lastSent);
		const live = toLive(call.value);
		const liveText = JSON.stringify(live);
		const dtos = await toDtos(fresh, call.value.entries);
		if (closed) return;
		if (fresh.length > 0) lastSent = fresh[fresh.length - 1]?.id as number;
		if (dtos.length === 0 && liveText === lastLive) return;
		lastLive = liveText;
		write(frame("update", { entries: dtos, live }, fresh.length > 0 ? lastSent : undefined));
	});
	void watch.closed.then((end) => {
		if (end.kind !== "stopped") void finish(`watch ${end.kind}`);
	});
	heartbeat = setInterval(() => {
		if (options.signedIn()) write(": hb\n\n");
		else void finish("signed out");
	}, heartbeatMs);
	heartbeat.unref();
}
