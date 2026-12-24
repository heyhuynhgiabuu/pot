// Shared Hybrid Widgets v2 bridge constants, sidecar path mapping, sanitization, and postMessage validation (no node:* imports).
import { isHtmlWidgetPath } from "./media-limits.ts";

/** Protocol version exposed as `window.pi.version` inside bridged HTML widgets. */
export const WIDGET_BRIDGE_VERSION = 1;
/** Maximum sanitized character length accepted by `window.pi.send(text)`. */
export const WIDGET_SEND_MAX_CHARS = 4000;
/** Maximum distinct runtime errors collected in one widget preview banner. */
export const WIDGET_ERROR_MAX_ITEMS = 5;
/** Maximum sanitized character length retained for a single widget error message. */
export const WIDGET_ERROR_MAX_MESSAGE_CHARS = 500;
/** Maximum sanitized character length retained for a single widget error source URL/name. */
export const WIDGET_ERROR_MAX_SOURCE_CHARS = 120;
/** Maximum `pot:save` requests allowed per widget rate-limit window. */
export const WIDGET_SAVE_RATE_MAX = 10;
/** Sliding window length (ms) for widget `pot:save` rate limiting. */
export const WIDGET_SAVE_RATE_WINDOW_MS = 10_000;

const RUNS_SEGMENT = "runs";
const MSG_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// Strips C0/C1 control chars (optionally keeping \t and \n), line/paragraph separators, and Unicode bidi overrides.
const CONTROL_AND_BIDI_MULTILINE_RE =
	/(?!\t|\n)[\p{Cc}\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\u2028\u2029]/gu;
const CONTROL_AND_BIDI_SINGLE_LINE_RE =
	/[\p{Cc}\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069\u2028\u2029]/gu;

/** Messages sent from a sandboxed HTML widget iframe to the authenticated host modal. */
export type WidgetToHostMessage =
	| { type: "pot:load"; id: string }
	| { type: "pot:save"; id: string; data: unknown }
	| { type: "pot:send"; id: string; text: string }
	| { type: "pot:error"; message: string; source?: string; line?: number; col?: number };

/** Messages sent from the authenticated host modal back to the sandboxed HTML widget iframe. */
export type HostToWidgetMessage =
	| { type: "pot:reply"; id: string; ok: true; value: unknown }
	| { type: "pot:reply"; id: string; ok: false; error: string };

/**
 * Map a workspace-relative `.html`/`.htm` widget path to its lowercase `.json` sidecar path (`<dir>/<stem>.json`).
 * Returns `undefined` for non-HTML paths, `runs/`, dot segments, empty segments, traversal, backslashes, or NULs.
 */
export function widgetSidecarRelativePath(htmlRelativePath: string): string | undefined {
	if (htmlRelativePath === "") return undefined;
	if (htmlRelativePath.includes("\0") || htmlRelativePath.includes("\\")) return undefined;
	if (htmlRelativePath.startsWith("/") || htmlRelativePath.endsWith("/")) return undefined;
	const segments = htmlRelativePath.split("/");
	if (segments.some((segment) => segment === "" || segment.startsWith("."))) return undefined;
	if (segments[0] === RUNS_SEGMENT) return undefined;
	if (!isHtmlWidgetPath(htmlRelativePath)) return undefined;
	const leaf = segments[segments.length - 1] as string;
	const stem = leaf.replace(/\.html?$/i, "");
	if (stem === "") return undefined;
	segments[segments.length - 1] = `${stem}.json`;
	return segments.join("/");
}

/**
 * Strip C0/C1 control characters and Unicode bidi overrides from untrusted widget text, trim whitespace, and cap
 * length at `maxChars`. Set `singleLine: true` to collapse tabs/newlines into spaces for source names or labels.
 */
export function sanitizeWidgetText(
	raw: string,
	maxChars: number,
	options?: { singleLine?: boolean },
): string {
	const singleLine = options?.singleLine === true;
	const normalized = raw.replace(/\r\n?/g, singleLine ? " " : "\n");
	const cleaned = singleLine
		? normalized.replace(CONTROL_AND_BIDI_SINGLE_LINE_RE, " ").replace(/\s+/g, " ")
		: normalized.replace(CONTROL_AND_BIDI_MULTILINE_RE, "");
	return cleaned.trim().slice(0, maxChars);
}

/** Parse and validate an untrusted `postMessage` payload from a sandboxed widget iframe. */
export function parseWidgetToHostMessage(raw: unknown): WidgetToHostMessage | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	const type = record.type;
	if (type === "pot:load") {
		if (!isValidMsgId(record.id)) return undefined;
		return { type: "pot:load", id: record.id };
	}
	if (type === "pot:save") {
		if (!isValidMsgId(record.id)) return undefined;
		if (!Object.hasOwn(record, "data") || record.data === undefined) return undefined;
		return { type: "pot:save", id: record.id, data: record.data };
	}
	if (type === "pot:send") {
		if (!isValidMsgId(record.id)) return undefined;
		if (typeof record.text !== "string") return undefined;
		return { type: "pot:send", id: record.id, text: record.text };
	}
	if (type === "pot:error") {
		if (typeof record.message !== "string") return undefined;
		const message = sanitizeWidgetText(record.message, WIDGET_ERROR_MAX_MESSAGE_CHARS);
		if (message === "") return undefined;
		const source =
			typeof record.source === "string"
				? sanitizeWidgetText(record.source, WIDGET_ERROR_MAX_SOURCE_CHARS, { singleLine: true })
				: "";
		const line =
			typeof record.line === "number" && Number.isSafeInteger(record.line) && record.line >= 0
				? record.line
				: undefined;
		const col =
			typeof record.col === "number" && Number.isSafeInteger(record.col) && record.col >= 0
				? record.col
				: undefined;
		return {
			type: "pot:error",
			message,
			...(source !== "" ? { source } : {}),
			...(line !== undefined ? { line } : {}),
			...(col !== undefined ? { col } : {}),
		};
	}
	return undefined;
}

function isValidMsgId(value: unknown): value is string {
	return typeof value === "string" && MSG_ID_RE.test(value);
}
