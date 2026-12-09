// Server-side redaction of tool-call arguments before they cross the web API wire (docs/tech-layer-design.md Slice 1).
import { scrubCommand } from "./run-receipt.ts";
import { looksLikeSecret, redactSecretArgs } from "./secret-guard.ts";

const REDACTED = "[redacted]";
const SAVED_LOGIN = "[saved login]";
const QUOTED = /\$'(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|'[^']*'?/u.source;
const SHELL_VALUE = String.raw`(?:${QUOTED}|\\.|[^\s"'\\;|&<>])+`;
// Match curl/wget header and user credential flags with `=`, space, or attached short values.
const FLAG_WITH_SEP = new RegExp(
	String.raw`(^|[\s;|&(])(-[A-Za-z]*[HuU]|--(?:proxy-)?(?:header|user))(=|\s+)(${SHELL_VALUE})`,
	"gu",
);
const ATTACHED_SHORT_FLAG = new RegExp(
	String.raw`(^|[\s;|&(])(-[A-Za-z]*[HuU])(${SHELL_VALUE})`,
	"gu",
);
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@"'`<>]+@/giu;

/** Redact tool arguments for display on the wire while keeping hostnames and filenames intact for plain titles. */
export function redactToolArgs(name: string, rawArgs: unknown): unknown {
	if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
		return redactSecretArgs(rawArgs);
	}
	const out: Record<string, unknown> = { ...(rawArgs as Record<string, unknown>) };
	switch (name) {
		case "vault_login":
			if (typeof out.url === "string") out.url = stripUrl(out.url);
			if (typeof out.item === "string" && out.item !== "") out.item = SAVED_LOGIN;
			break;
		case "web_fetch":
			if (typeof out.url === "string") out.url = stripUrl(out.url);
			if (typeof out.login === "string" && out.login !== "" && out.login !== "auto")
				out.login = SAVED_LOGIN;
			break;
		case "browser":
			if (typeof out.url === "string") out.url = stripUrl(out.url);
			if (typeof out.text === "string") out.text = `[${out.text.length} characters]`;
			if (typeof out.item === "string" && out.item !== "" && out.item !== "auto")
				out.item = SAVED_LOGIN;
			break;
		case "write":
		case "edit":
			for (const field of ["content", "oldText", "newText"]) {
				const value = out[field];
				if (typeof value === "string") out[field] = `[${value.length} characters]`;
			}
			// pi-durable's `edit` tool takes `edits: { oldText, newText }[]` (`@earendil-works/pi-durable/dist/tools/edit.d.ts:3-9`).
			if (name === "edit" && Array.isArray(out.edits)) {
				out.edits = out.edits.map((item) => {
					if (!item || typeof item !== "object" || Array.isArray(item)) return item;
					const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) };
					for (const field of ["oldText", "newText"]) {
						const value = copy[field];
						if (typeof value === "string") copy[field] = `[${value.length} characters]`;
					}
					return copy;
				});
			}
			break;
		case "bash":
			for (const field of ["command", "cmd"]) {
				const value = out[field];
				if (typeof value === "string") out[field] = scrubBashCommand(value);
			}
			break;
		default:
			break;
	}
	return redactSecretArgs(out);
}

function stripUrl(raw: string): string {
	const parsed = URL.parse(raw);
	if (parsed) {
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return `${parsed.origin}${parsed.pathname}`;
		}
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	}
	const stripped = raw.replace(URL_USERINFO, "$1").split(/[?#]/u, 1)[0] ?? "";
	return looksLikeSecret(stripped) !== undefined ? REDACTED : stripped;
}

function scrubBashCommand(command: string): string {
	const masked = command
		.replace(/\\\r?\n/gu, "")
		.replace(URL_USERINFO, "$1")
		.replace(FLAG_WITH_SEP, `$1$2$3${REDACTED}`)
		.replace(ATTACHED_SHORT_FLAG, `$1$2${REDACTED}`);
	return scrubCommand(masked, true);
}
