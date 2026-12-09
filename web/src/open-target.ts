// Opening a chat from a notification (M7b2): the service worker opens `/#/open/<target>` or posts `{type: "pot-open",
// target}` to a window that is already open. A target is a bot's address or `room:r<number>`; anything else is ignored
// (the hash and the message are untrusted input).
export type OpenTarget =
	| { kind: "bot"; slug: string; entryId?: number }
	| { kind: "room"; id: string };

const BOT = /^[a-z][a-z0-9-]{0,31}$/;
const ROOM = /^room:(r[0-9]{1,12})$/;

/** The chat a target names, or undefined for anything that is not exactly a bot address or a group chat. */
export function parseOpenTarget(target: unknown): OpenTarget | undefined {
	if (typeof target !== "string") return undefined;
	const room = ROOM.exec(target);
	if (room) return { kind: "room", id: room[1] as string };
	return BOT.test(target) ? { kind: "bot", slug: target } : undefined;
}

const PREFIX = "#/open/";

/** Link to a question in a bot's chat. */
export function botEntryHref(slug: string, entryId: number): string {
	return `${PREFIX}${encodeURIComponent(slug)}/${entryId}`;
}

/** The target in a location hash (`#/open/scout`, `#/open/room%3Ar1`). */
export function openTargetInHash(hash: string): OpenTarget | undefined {
	if (!hash.startsWith(PREFIX)) return undefined;
	try {
		const parts = hash.slice(PREFIX.length).split("/");
		const target = parseOpenTarget(decodeURIComponent(parts[0] ?? ""));
		if (parts.length === 1) return target;
		if (parts.length !== 2 || target?.kind !== "bot" || !/^[1-9]\d*$/.test(parts[1] ?? ""))
			return undefined;
		const entryId = Number(parts[1]);
		return Number.isSafeInteger(entryId) ? { ...target, entryId } : undefined;
	} catch {
		return undefined;
	}
}

/** The target in a message from the worker. */
export function openTargetInMessage(data: unknown): OpenTarget | undefined {
	if (data === null || typeof data !== "object") return undefined;
	const message = data as { type?: unknown; target?: unknown };
	return message.type === "pot-open" ? parseOpenTarget(message.target) : undefined;
}
