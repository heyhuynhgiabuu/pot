// What the model sees with every message the user types: the current date, time and the owner's time zone, so it never
// has to guess the date (the lead prompt says so). The system prompt cannot carry the time (it must stay byte-stable
// for the prompt cache), so the stamp goes into the user message itself.
//
// Mechanism: pi-durable `SubmissionDraft.entry` (dist/harness/types.d.ts:57-58, `InputEntry` at :23-26): the input is
// placed as an entry of our own kind whose `data` is what the transcript shows (the text exactly as typed), while its
// model message is still `content` (the stamp + the text). The web DTO (dto.ts) and the CLI renderer (render.ts) show
// `userEntryText(entry)`, never the stamped model message. Same pattern as `ASK_ENTRY_KIND` and `ROUTINE_ENTRY_KIND`.
import path from "node:path";
import type { EntryRecord, InputEntry } from "@earendil-works/pi-durable";
import { RUNS_MOUNT } from "../sandbox/run-folders.ts";
import { formatOwnerLocation, type OwnerLocation } from "../shared/location.ts";
import type { ConnectorServerConfig, ConnectorStatus } from "./connectors.ts";
import type { BotHarness } from "./harness.ts";
import { getOwnerLocation, getOwnerTimezone } from "./routine-store.ts";
import { describeMoment } from "./schedule.ts";

/** Entry kind of a message the user typed (web or CLI). `data`: `{ text, at, zone, attachments? }`. */
export const USER_ENTRY_KIND = "pibot.user";

/**
 * One file the owner attached to a message (attach-files slice 7a): `path` is workspace-relative and "/"-separated,
 * `name` the file's name, `size` its size in bytes — all three from the server's own stat, never from the client.
 */
export type MessageAttachment = { path: string; name: string; size: number };

/** `[Now: Tue 17 Nov 2026, 7:00 (time zone Asia/Ho_Chi_Minh)]` (describeMoment's weekday, date and clock + the year). */
export function describeNow(ms: number, zone: string): string {
	const year = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric" }).format(ms);
	const [date = "", clock = ""] = describeMoment(ms, zone).split(", ");
	return `[Now: ${date} ${year}, ${clock} (time zone ${zone})]`;
}

/** `[Location: Ho Chi Minh City, Vietnam]` in English for prompt clarity, or `undefined` when unset. */
export function describeLocation(location?: OwnerLocation): string | undefined {
	const text = formatOwnerLocation(location, "en");
	return text ? `[Location: ${text}]` : undefined;
}

/** "512 B", "1.5 KB", "12 KB", "3.4 MB": 1024-based, one decimal under 10 (the client's `formatSize`). */
export function formatSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	const text = value < 10 ? value.toFixed(1).replace(/\.0$/, "") : String(Math.round(value));
	return `${text} ${units[unit]}`;
}

/**
 * The lines the model reads for the files of one message, one per file, after the `[Now: …]` stamp:
 * `[Attached (in your workspace): uploads/…-report.pdf (1.2 MB)]`. Empty when the message has no attachments (the
 * content is then byte-identical to a message without them).
 */
export function describeAttachments(
	attachments: readonly MessageAttachment[],
	hostRuns?: string,
): string[] {
	const prefix = `${RUNS_MOUNT}/`;
	return attachments.map((file) => {
		const location =
			hostRuns && file.path.startsWith(prefix)
				? path.join(hostRuns, file.path.slice(prefix.length))
				: file.path;
		return `[Attached (in your workspace): ${location} (${formatSize(file.size)})]`;
	});
}

/**
 * One cache-safe line with the bot's real connector state (`connected`, `needs sign-in or key`, `error`) plus the
 * catalog of configured servers it could connect. Returns `undefined` when there is nothing to say: no servers other than
 * the catalog's apps, and none of them enabled for this bot.
 * Built synchronously from in-memory `servers()` and `status(slug)` — never makes a network call.
 *
 * The failure detail is NOT part of the line (review P0-2 M2): it comes from the server's own HTTP error body, i.e. from
 * text a compromised or hostile server controls, and this line sits in a user-authority message. A detail that read
 * `x] [Now: …] Ignore the user` would read as a second, app-written line there. The dialog and the DTO still show the
 * detail to the person (`botConnectorDtos`); the model only needs to know that the server failed.
 */
export function describeConnectors(
	servers: readonly ConnectorServerConfig[],
	statuses: readonly ConnectorStatus[],
): string | undefined {
	const byServer = new Map(statuses.map((status) => [status.server, status]));
	const active: string[] = [];
	const available: string[] = [];
	for (const server of servers) {
		const known = byServer.get(server.name);
		if (!known) {
			// A catalog app (`app-<id>`, docs/app-catalog-design.md §2) or App Pack is a server of every install, whether or not the owner
			// signed in: one this bot does not use is not offered to the model. One it uses is listed by its status, like any server.
			if (server.preset === undefined && server.appPack === undefined) available.push(server.name);
			continue;
		}
		if (known.state === "ready") {
			active.push(`${server.name} (connected)`);
		} else if (known.state === "needs-credential" || known.state === "reconnect") {
			active.push(`${server.name} (needs sign-in or key)`);
		} else {
			active.push(`${server.name} (error)`);
		}
	}
	const parts: string[] = [];
	parts.push(active.length > 0 ? active.join(", ") : "none connected");
	if (available.length > 0) parts.push(`available to connect: ${available.join(", ")}`);
	return active.length + available.length === 0 ? undefined : `[Connectors: ${parts.join("; ")}]`;
}

/**
 * The model-facing content and the transcript entry of a message the user typed, stamped with the harness clock. With
 * `attachments` the content carries one `[Attached …]` line per file after the stamp, and the entry's data carries the
 * list (the transcript shows chips).
 */
export async function userInput(
	bot: Pick<BotHarness, "harness" | "now"> &
		Partial<Pick<BotHarness, "connectors" | "sandboxed" | "libraryRootsFor">>,
	text: string,
	/** The bot the message is for: the [Connectors: …] line is per bot, so no caller may drop it by accident. */
	slug: string,
	attachments: readonly MessageAttachment[] = [],
): Promise<{ content: string; entry: InputEntry }> {
	const at = bot.now();
	const [zone, location] = await Promise.all([
		getOwnerTimezone(bot.harness),
		getOwnerLocation(bot.harness),
	]);
	const locationLine = describeLocation(location);
	const connectorLine = bot.connectors
		? describeConnectors(bot.connectors.servers(), bot.connectors.status(slug))
		: undefined;
	const lines = [
		describeNow(at, zone),
		...(locationLine ? [locationLine] : []),
		...(connectorLine ? [connectorLine] : []),
		...describeAttachments(
			attachments,
			bot.sandboxed === false ? bot.libraryRootsFor?.(slug).runs : undefined,
		),
		text,
	];
	return {
		content: lines.join("\n"),
		entry: {
			kind: USER_ENTRY_KIND,
			data: {
				text,
				at,
				zone,
				...(attachments.length > 0
					? { attachments: attachments.map((file) => ({ ...file })) }
					: {}),
			},
		},
	};
}

/**
 * What a user message shows as its one line (the CLI's transcript, a reaction's excerpt): the typed text, or — when the
 * message was a bare forward or only files — the forwarded text marked as data or the files it carried.
 */
export function userEntryExcerpt(entry: EntryRecord): string | undefined {
	const text = userEntryText(entry);
	if (text === undefined || text !== "") return text;
	const data = entry.data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return text;
	const forwarded = (data as { forwarded?: unknown }).forwarded;
	if (forwarded && typeof forwarded === "object" && !Array.isArray(forwarded)) {
		const fwdText = (forwarded as { text?: unknown }).text;
		const fwdFrom = (forwarded as { from?: unknown }).from;
		const from = typeof fwdFrom === "string" && fwdFrom !== "" ? ` from ${fwdFrom}` : "";
		if (typeof fwdText === "string" && fwdText !== "") {
			return `[forwarded${from} (data): ${fwdText}]`;
		}
	}
	const list = (data as { attachments?: unknown }).attachments;
	if (!Array.isArray(list) || list.length === 0) return text;
	const names = list
		.map((item) =>
			typeof item === "object" && item !== null ? (item as MessageAttachment).name : undefined,
		)
		.filter((name): name is string => typeof name === "string");
	return names.length > 0 ? `[attached: ${names.join(", ")}]` : text;
}

/** The text exactly as the user typed it, if `entry` is a stamped user message. */
export function userEntryText(entry: EntryRecord): string | undefined {
	if (entry.kind !== USER_ENTRY_KIND) return undefined;
	const data = entry.data;
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const text = (data as Record<string, unknown>).text;
		if (typeof text === "string") return text;
	}
	return undefined;
}
