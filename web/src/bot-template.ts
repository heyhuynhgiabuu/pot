// The template file, as the browser reads it (docs/share-plan.md D12, slice S1): the 64 KiB check, the guarded JSON
// parse, the plain sentences a refusal gets, and the text cleaning the server also applies — so the details dialog shows
// what the imported bot will actually get. The server re-parses every file (`src/core/bot-template.ts`) and is the only
// authority; this module never decides that a file is good, it only refuses early and shows the content.
//
// The cleaning mirrors src/core/bot-template.ts and src/core/memory.ts (a test keeps the three in step): the browser
// bundle must not import server code.

import type { ApprovalMode, ComputerRule, ConnectorServersInfo, ConnectorToolMode } from "./api.ts";
import { type StoredAvatar, storedAvatar } from "./avatar.ts";

export { importResultNotice } from "./import-notice.ts";

/** The server's cap on a template file (`BOT_TEMPLATE_MAX_BYTES`, src/core/bot-template.ts); a test keeps them equal. */
export const TEMPLATE_MAX_BYTES = 65_536;
/** The format string and version an importable file carries. */
export const TEMPLATE_FORMAT = "pibot.template";
export const TEMPLATE_VERSION = 1;

/** Why a file cannot be imported, in the words the dialog uses. */
export type TemplateProblem = "not-template" | "newer-version" | "invalid" | "too-big";

// Mirrors `hostMatches` in src/sandbox/lib.ts (a `*`-glob over an allowlist; the bundle cannot import server code):
// `*` alone matches everything, a `*` inside a pattern is a wildcard segment.
function hostMatches(pattern: string, hostname: string): boolean {
	const wanted = pattern.trim().toLowerCase().replace(/\.$/, "");
	const name = hostname.toLowerCase().replace(/\.$/, "");
	if (wanted === "*") return true;
	if (wanted === "" || name.length > 253) return false;
	const parts = wanted.split("*");
	if (parts.length === 1) return name === wanted;
	const first = parts[0] ?? "";
	const last = parts[parts.length - 1] ?? "";
	if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last))
		return false;
	let at = first.length;
	const end = name.length - last.length;
	for (const part of parts.slice(1, -1)) {
		if (part === "") continue;
		const found = name.indexOf(part, at);
		if (found < 0 || found + part.length > end) return false;
		at = found + part.length;
	}
	return true;
}

/** The server's cap on one bot's allowlist (`MAX_ALLOW_HOSTS`, src/sandbox/env.ts); a test keeps them equal. */
const MAX_ALLOW_HOSTS = 64;

/**
 * The file's `allowHosts` normalized EXACTLY as the server's `validateAllowHosts` does (a bad entry drops, the rest
 * stay; trimmed, lowercased, deduped; at most `MAX_ALLOW_HOSTS` entries): `*` or a host pattern `hostMatches`
 * understands — letters, digits, `-`, `.` and at most 4 wildcards, starting and ending with a letter, digit or `*`,
 * with at least one letter or digit, at most 253 characters. The same function the preview notes and the server run
 * (src/core/template-tighten.ts `cleanAskedHosts`), so the dialog and the import can never disagree.
 */
export function normalizeAskedHosts(allowHosts: readonly unknown[]): string[] {
	const hosts: string[] = [];
	for (const raw of allowHosts.slice(0, MAX_ALLOW_HOSTS)) {
		if (typeof raw !== "string") continue;
		const host = raw.trim().toLowerCase();
		if (host === "") continue;
		if (host !== "*") {
			if (host.length > 253) continue;
			if (!/^[a-z0-9*]([a-z0-9*.-]*[a-z0-9*])?$/.test(host)) continue;
			if (host.includes("..")) continue;
			if (!/[a-z0-9]/.test(host)) continue;
			if (host.split("*").length > 5) continue;
			if (!hostMatches(host, host.replaceAll("*", "a"))) continue;
		}
		if (!hosts.includes(host)) hosts.push(host);
	}
	return hosts;
}

/** One plain sentence per problem: what to tell the person, with nothing to look up. */
export const TEMPLATE_PROBLEM_TEXT: Record<TemplateProblem, string> = {
	"not-template": "This file isn't a Pi Bot template.",
	"newer-version": "This file was made by a newer version of Pi Bot.",
	invalid: "This file is damaged. Ask whoever shared it for a new copy.",
	"too-big": "This file is too big. A template can be at most 64 KB.",
};

/**
 * The file's permission asks as the dialog needs them (mirrors `TemplatePermissions` in src/core/bot-template.ts):
 * kept permissively — a key or value this build does not know is dropped, never a refusal. The server clamps these
 * against the owner's settings (`src/core/template-tighten.ts`); the dialog's notes say what will change.
 */
export type TemplatePermissions = {
	mode?: ApprovalMode;
	computer?: ComputerRule;
	allowHosts?: string[];
	connectors?: { server: string; tools: Record<string, ConnectorToolMode> }[];
	responsibility?: { goal: string; successCheck?: string; mayDo?: string; mustAsk?: string };
};

/** What the details dialog shows; `value` is the file's JSON exactly as read, and what the import posts. */
export type TemplatePreview = {
	value: Record<string, unknown>;
	name: string;
	description: string;
	instructions: string;
	/** Absent = the new bot gets the look the browser derives from its address. */
	avatar?: StoredAvatar;
	memories: { text: string }[];
	author?: string;
	/** As written in the file; only ever shown as text. */
	updatedAt?: string;
	/** The file's permission asks (clamped on import); absent = the file asked for nothing extra. */
	permissions?: TemplatePermissions;
	/** Present only on built-in starter presets (the details dialog adjusts its source wording). */
	source?: "preset";
};

export type TemplateRead =
	| { ok: true; template: TemplatePreview }
	| { ok: false; problem: TemplateProblem; message: string };

const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
/** The zero-width joiner: kept, so an emoji sequence stays whole (the same exception the server makes). */
const JOINER = "\u200D";

function stripInvisible(text: string, keep: readonly string[]): string {
	return text.replace(INVISIBLE, (character) => (keep.includes(character) ? character : ""));
}

/** One line, cleaned like the server's `cleanLine`: NFC, invisible characters out (U+200D kept), whitespace runs as one space. */
export function cleanLine(text: string): string {
	return stripInvisible(text.normalize("NFC"), [JOINER]).replace(/\s+/gu, " ").trim();
}

/** Several lines, cleaned like the server's `cleanBlock`: NFC, U+2028/9 as newlines, invisible characters out but \n, \t and U+200D. */
export function cleanBlock(text: string): string {
	return stripInvisible(text.normalize("NFC").replace(/[\u2028\u2029]/gu, "\n"), [
		"\n",
		"\t",
		JOINER,
	]).trim();
}

/** A memory line, cleaned like a saved note (`cleanText` in src/core/memory.ts): one line, every control and format character out. */
export function cleanNote(text: string): string {
	return text
		.replace(/\s+/gu, " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim();
}

function refuse(problem: TemplateProblem): TemplateRead {
	return { ok: false, problem, message: TEMPLATE_PROBLEM_TEXT[problem] };
}

/**
 * `value` (parsed JSON) as something the dialog can show, or the plain reason it is not a template: the format string
 * exact, the version 1 (> 1 = newer Pi Bot), the texts and the memories the shapes the server insists on, the avatar a
 * look this build can draw. The size caps are the server's job (its 400 is shown in the same words).
 */
export function readTemplate(value: unknown): TemplateRead {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return refuse("not-template");
	const input = value as Record<string, unknown>;
	if (input.format !== TEMPLATE_FORMAT) return refuse("not-template");
	if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1)
		return refuse("invalid");
	if (input.version > TEMPLATE_VERSION) return refuse("newer-version");
	if (
		typeof input.name !== "string" ||
		typeof input.description !== "string" ||
		typeof input.instructions !== "string"
	)
		return refuse("invalid");
	const name = cleanLine(input.name);
	const instructions = cleanBlock(input.instructions);
	if (name === "" || instructions === "") return refuse("invalid");
	let avatar: StoredAvatar | undefined;
	if (input.avatar !== undefined && input.avatar !== null) {
		avatar = storedAvatar(input.avatar);
		if (!avatar) return refuse("invalid");
	}
	if (!Array.isArray(input.memories)) return refuse("invalid");
	const memories: { text: string }[] = [];
	for (const item of input.memories) {
		const text = (item as { text?: unknown } | null)?.text;
		if (typeof text !== "string") return refuse("invalid");
		const clean = cleanNote(text);
		if (clean === "") return refuse("invalid");
		memories.push({ text: clean });
	}
	let author: string | undefined;
	if (input.author !== undefined && input.author !== null) {
		if (typeof input.author !== "string") return refuse("invalid");
		author = cleanLine(input.author) || undefined;
	}
	let updatedAt: string | undefined;
	if (input.updatedAt !== undefined && input.updatedAt !== null) {
		const raw = input.updatedAt;
		if (typeof raw !== "string" || !Number.isFinite(Date.parse(raw))) return refuse("invalid");
		updatedAt = raw;
	}
	const permissions = readPermissions(input.permissions);
	return {
		ok: true,
		template: {
			value: input,
			name,
			description: cleanLine(input.description),
			instructions,
			...(avatar ? { avatar } : {}),
			memories,
			...(author !== undefined ? { author } : {}),
			...(updatedAt !== undefined ? { updatedAt } : {}),
			...(permissions ? { permissions } : {}),
		},
	};
}

const APPROVAL_MODES: readonly string[] = ["ask", "auto", "allow-all"];
const COMPUTER_RULES: readonly string[] = ["allow", "ask", "never"];
const TOOL_MODES: readonly string[] = ["read", "allow", "review", "write", "off"];
const RESPONSIBILITY_FIELDS = ["goal", "successCheck", "mayDo", "mustAsk"] as const;

/**
 * `permissions` as the dialog needs it (mirrors `templatePermissions` in src/core/bot-template.ts): each known field
 * kept when well-formed, dropped when not, unknown fields dropped. `account` never travels. No length caps here —
 * the server is the authority; the preview only feeds the "what was tightened" lines.
 */
function readPermissions(value: unknown): TemplatePermissions | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	const out: TemplatePermissions = {};
	if (typeof input.mode === "string" && APPROVAL_MODES.includes(input.mode))
		out.mode = input.mode as ApprovalMode;
	if (typeof input.computer === "string" && COMPUTER_RULES.includes(input.computer))
		out.computer = input.computer as ComputerRule;
	if (Array.isArray(input.allowHosts))
		out.allowHosts = input.allowHosts.filter(
			(host): host is string => typeof host === "string" && host !== "",
		);
	if (Array.isArray(input.connectors)) {
		const connectors: NonNullable<TemplatePermissions["connectors"]> = [];
		for (const item of input.connectors) {
			if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
			const raw = item as Record<string, unknown>;
			if (typeof raw.server !== "string" || raw.server === "") continue;
			const tools: Record<string, ConnectorToolMode> = {};
			if (typeof raw.tools === "object" && raw.tools !== null && !Array.isArray(raw.tools))
				for (const [tool, mode] of Object.entries(raw.tools as Record<string, unknown>))
					if (typeof mode === "string" && TOOL_MODES.includes(mode))
						tools[tool] = mode as ConnectorToolMode;
			if (Object.keys(tools).length > 0) connectors.push({ server: raw.server, tools });
		}
		if (connectors.length > 0) out.connectors = connectors;
	}
	if (
		typeof input.responsibility === "object" &&
		input.responsibility !== null &&
		!Array.isArray(input.responsibility)
	) {
		const raw = input.responsibility as Record<string, unknown>;
		const responsibility: NonNullable<TemplatePermissions["responsibility"]> = { goal: "" };
		let ok = typeof raw.goal === "string" && raw.goal.trim() !== "";
		if (ok)
			for (const field of RESPONSIBILITY_FIELDS) {
				const text = raw[field];
				if (text === undefined && field !== "goal") continue;
				if (typeof text !== "string") {
					ok = false;
					break;
				}
				// Format characters never reach the prompt, matching the server's parseResponsibility.
				const trimmed = text.replace(/\p{Cf}/gu, "").trim();
				if (field !== "goal" && trimmed === "") continue;
				responsibility[field] = trimmed;
			}
		if (ok) out.responsibility = responsibility;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Read a chosen file as a template: the size first (never read a huge file), then the text, then the JSON. */
export async function readTemplateFile(file: {
	size: number;
	text: () => Promise<string>;
}): Promise<TemplateRead> {
	if (file.size > TEMPLATE_MAX_BYTES) return refuse("too-big");
	let text: string;
	try {
		text = await file.text();
	} catch {
		return refuse("invalid"); // the file went away or cannot be read: nothing to show, nothing to send
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return refuse("not-template"); // not even JSON: certainly not a template
	}
	return readTemplate(parsed);
}

/** "By Scout's author · Last updated 19 Nov 2026" — the line under the name; the parts that exist, in that order. */
export function templateByline(template: TemplatePreview, locale?: string): string {
	const parts: string[] = [];
	if (template.author) parts.push(`By ${template.author}`);
	if (template.updatedAt) {
		const at = new Date(template.updatedAt);
		const date = Number.isNaN(at.getTime())
			? template.updatedAt
			: at.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
		parts.push(`Last updated ${date}`);
	}
	return parts.join(" · ");
}

/**
 * What the import dialog tells a person about a file from elsewhere: what it is, that the bot will follow it, and exactly
 * what it starts with — no chats, no files and NO websites (`allowHosts: []`, which bot-envs.ts reads as no egress at
 * all), and the notes the user has told all their bots. Nothing else is created from a file.
 */
export function importWarning(name: string): string {
	return (
		`This file came from outside this computer. ${name} will follow these instructions — read them before ` +
		"you add it. It starts with no chats and no files, and, like every bot, it knows what " +
		"you've told all your bots about yourself."
	);
}

/**
 * What the import posts: the file's JSON as read, and the name only when the person typed one that differs (so a name the
 * server would clean or cut differently is never sent as a no-op change).
 */
export function importPayload(
	template: TemplatePreview,
	name: string,
): { template: unknown; name?: string } {
	const trimmed = name.trim();
	const same = trimmed === "" || trimmed === template.name;
	return { template: template.value, ...(same ? {} : { name: trimmed }) };
}

/** The owner's own settings the file's asks are clamped against (fetched live: permissions, connectors). */
export type ImportDefaults = {
	mode: ApprovalMode;
	computer: ComputerRule;
	/** The connector servers this install has (`api.connectorServers().servers`). */
	servers: readonly string[];
};

/**
 * The lines the import dialog lists under "Unverified template" — what the file asked for that will not apply
 * (mirrors `tightenTemplate` in src/core/template-tighten.ts, same words and order so the dialog and the created bot
 * cannot disagree): connector tools lowered to "ask each time", websites not on the owner's list dropped, connectors
 * this install does not have dropped, and approval/computer asks that keep the owner's settings.
 */
/** The note's word for `*` (open egress): the note lists what the file asked for, never the pattern itself. */
function askedHost(host: string): string {
	return host === "*" ? "any website" : host;
}

/**
 * Server names considered available for template import on this install: custom servers plus connected, non-colliding
 * catalog presets (`app-<id>`). Disconnected presets stay out so the import preview drops them just like the server
 * (`src/web/template-api.ts`); colliding custom servers are already in `connectors.servers`.
 */
export function importServerNames(
	connectors: Pick<ConnectorServersInfo, "servers" | "presets">,
): string[] {
	const names = new Set(connectors.servers.map((entry) => entry.name));
	for (const preset of connectors.presets) {
		if (preset.state !== "unavailable" && preset.connected) {
			names.add(`app-${preset.id}`);
		}
	}
	return [...names];
}

/**
 * The preview's line for a connector this install has (an ESTIMATE, not a promise). "Set up" is deliberately neutral: a
 * kept name is a catalog app that is connected, or a custom server whose key is not saved yet — which of the two, and
 * whether its real tools match the file, is only known when the bot is added (a file naming tools the app no longer
 * has gets nothing from it). The server's own line after the import (`tightenTemplate`, "Can use your …") is said only
 * about a connector that survived that check.
 */
export function connectorEstimate(server: string): string {
	return `${server} is set up here; whether the bot can use it is checked when you add it.`;
}

/** The preview's line for tools the file let run unsupervised (would, not will: see `connectorEstimate`). */
export function connectorLoweredEstimate(server: string): string {
	return `${server}: tools that were always allowed would ask each time.`;
}

/**
 * The lines the import dialog lists under "Unverified template" — what the file asked for that will not apply
 * (mirrors `tightenTemplate` in src/core/template-tighten.ts, same drops and order so the dialog and the created bot
 * cannot disagree): websites are never copied (the note names what was asked for and where the owner turns them on),
 * connector tools lowered to "ask each time" with a note naming the app, all-off and unconnected connectors dropped,
 * and approval/computer asks that keep the owner's settings. A connector this install HAS is only an estimate here
 * (`connectorEstimate`): the server's result is shown after the bot is added (`importResultNotice`).
 */
export function permissionNotes(template: TemplatePreview, defaults: ImportDefaults): string[] {
	const permissions = template.permissions;
	if (permissions === undefined) return [];
	const notes: string[] = [];
	// Mirrors the mode/computer notes in src/core/template-tighten.ts: a file's ask is never applied, so the line
	// always says the owner's own setting stays (or that the file's ask already matches it).
	if (permissions.mode !== undefined)
		notes.push(
			permissions.mode === defaults.mode
				? `Approvals: the file's "${permissions.mode}" is what you already use.`
				: `Approvals: the file asked for "${permissions.mode}"; your "${defaults.mode}" setting stays.`,
		);
	if (permissions.computer !== undefined)
		notes.push(
			permissions.computer === defaults.computer
				? `Computer access: the file's "${permissions.computer}" is what you already use.`
				: `Computer access: the file asked for "${permissions.computer}"; your "${defaults.computer}" setting stays.`,
		);
	if (permissions.allowHosts !== undefined) {
		const hosts = normalizeAskedHosts(permissions.allowHosts);
		if (hosts.length > 0)
			notes.push(
				`Websites it asked for: ${hosts.map(askedHost).join(", ")} — turn them on in the bot's Websites settings.`,
			);
	}
	if (permissions.connectors !== undefined) {
		const servers = new Set(defaults.servers);
		const kept: string[] = [];
		for (const connector of permissions.connectors) {
			// Mirrors the dedupe in tightenTemplate: a file may repeat a server; the later entries drop.
			if (kept.includes(connector.server)) continue;
			if (!servers.has(connector.server)) {
				notes.push(`${connector.server} isn't connected here — dropped.`);
				continue;
			}
			if (Object.values(connector.tools).every((mode) => mode === "off")) {
				notes.push(`${connector.server}: every tool was set to never — dropped.`);
				continue;
			}
			kept.push(connector.server);
			notes.push(connectorEstimate(connector.server));
			const lowered = Object.values(connector.tools).filter(
				(mode) => mode === "read" || mode === "allow" || mode === "review",
			);
			if (lowered.length > 0) notes.push(connectorLoweredEstimate(connector.server));
		}
	}
	return notes;
}
