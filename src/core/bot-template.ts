// The bot template file (docs/share-plan.md D12, slice S1): one bot's name, role, look and notes as strict JSON. Pure — no
// I/O, no clock: `parseTemplate` is the only way a file becomes a template, and what it returns is exactly what a bot is
// made from, so the dialog a recipient reads and the bot they get cannot disagree. Refusals are tag-shaped, never thrown:
// any hostile input is one of three reasons, and a 4xx upstream.
import { MAX_ALLOW_HOSTS, validateAllowHosts } from "../sandbox/env.ts";
import type { BotAvatar } from "./bots.ts";
import { BOT_NAME_MAX, BOT_ROLE_MAX, BotAvatarError, parseAvatar } from "./bots.ts";
import {
	type ConnectorRecord,
	type ConnectorToolMode,
	isConnectorToolMode,
} from "./connectors-store.ts";
import { cleanText, MAX_NOTE_CHARS, MAX_NOTES } from "./memory.ts";
import {
	type ApprovalMode,
	type ComputerRule,
	isApprovalMode,
	isComputerRule,
} from "./permissions-store.ts";
import { type BotResponsibility, parseResponsibility } from "./responsibility.ts";

/** What a template file says it is (the first field every reader checks). */
export const BOT_TEMPLATE_FORMAT = "pibot.template";
/** The format version this build writes and reads; a higher one was made by a newer Pi Bot. */
export const BOT_TEMPLATE_VERSION = 1;
/** Cap on the serialized template (and on the request body that carries it): 64 KiB. */
export const BOT_TEMPLATE_MAX_BYTES = 65_536;
/** Longest description a template may carry (the card's one-liner). */
export const BOT_TEMPLATE_DESCRIPTION_MAX = 300;
/** Longest author name a template may carry (D14: a person's name, never read from memory). */
export const BOT_TEMPLATE_AUTHOR_MAX = 120;

/** One memory a template carries: the note text only (ids and times are new in the imported bot). */
export type BotTemplateMemory = { text: string };

/** Caps for a template's `permissions` (same numbers the connectors API uses for a bot's list). */
const TEMPLATE_MAX_CONNECTORS = 20;
const TEMPLATE_MAX_TOOLS = 500;
const TEMPLATE_MAX_TOOL_NAME = 128;

/**
 * The permission-bearing fields a template may carry (docs/share-plan.md, tighten-only import). Unlike every other
 * template field these are read PERMISSIVELY: an unknown key or a malformed value is dropped, never refused — a file
 * cannot fail the import by asking for something, it simply does not get it. `responsibility` is prompt text only
 * (`responsibility.mayDo` never becomes a grant). Everything here is clamped against the owner's own settings at
 * import (`src/core/template-tighten.ts`), so a template can only tighten, never widen, what the new bot may do.
 */
export type TemplatePermissions = {
	/** The owner's approval mode the file asks for: "ask" | "auto" | "allow-all". */
	mode?: ApprovalMode;
	/** The owner's Computer rule the file asks for: "allow" | "ask" | "never". */
	computer?: ComputerRule;
	/** Websites the bot may open; clamped to the owner's global list, never wider. */
	allowHosts?: string[];
	/** MCP connectors with a per-tool setting; "read"/"allow" always import as "write" (ask each time). */
	connectors?: ConnectorRecord[];
	/** Standing goal and boundaries: prompt text, never an approval grant. */
	responsibility?: BotResponsibility;
};

/**
 * A parsed template: the plain role (`instructions`; CARD_RULE and the lead text are added by code on import), the look,
 * and the memories. Chat history, user facts, files, pins, websites, routines, rooms, model, credentials, the address and
 * any uploaded picture are NOT part of it (D12).
 */
export type BotTemplate = {
	format: typeof BOT_TEMPLATE_FORMAT;
	version: typeof BOT_TEMPLATE_VERSION;
	name: string;
	description: string;
	instructions: string;
	/** Absent = the browser derives the look from the new bot's address. */
	avatar?: BotAvatar;
	memories: BotTemplateMemory[];
	author?: string;
	/** As given in the file (validated, never reformatted). */
	updatedAt?: string;
	/** The file's permission asks, kept permissively; tightened against the owner's settings at import. */
	permissions?: TemplatePermissions;
};

/** Why a file is not a usable template. */
export type TemplateProblem = "not-template" | "newer-version" | "invalid";

export type TemplateParseResult =
	| { ok: true; template: BotTemplate }
	| { ok: false; reason: TemplateProblem; message: string };

/** The keys each level may hold: unknown ones are refused, so a newer file cannot smuggle a field past an older reader. */
const TOP_KEYS: readonly string[] = [
	"format",
	"version",
	"name",
	"description",
	"instructions",
	"avatar",
	"memories",
	"author",
	"updatedAt",
	"permissions",
];
const AVATAR_KEYS: readonly string[] = ["shape", "color"];
const MEMORY_KEYS: readonly string[] = ["text"];

/** U+2028/U+2029 are line breaks to a reader but only Zl/Zp to a regexp class: they become plain newlines first. */
const LINE_BREAKS = /[\u2028\u2029]/gu;
/** Control (Cc) and format (Cf) characters: bidi overrides, zero-width marks, C0/C1 controls. */
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
/** The zero-width joiner: kept everywhere, so an emoji sequence (a family, a flag with a job) stays as written. */
const JOINER = "\u200D";

/** `text` with every control and format character dropped except `keep` (the joiner; a block also keeps \n and \t). */
function stripInvisible(text: string, keep: readonly string[]): string {
	return text.replace(INVISIBLE, (character) => (keep.includes(character) ? character : ""));
}

/**
 * One clean line: NFC, control and format characters out with U+200D kept, then whitespace runs (newlines, tabs,
 * U+2028/9, the ideographic space) as one space and trimmed. What a name, a description or an author name is stored as.
 */
export function cleanLine(text: string): string {
	return stripInvisible(text.normalize("NFC"), [JOINER]).replace(/\s+/gu, " ").trim();
}

/**
 * Several clean lines (the role): NFC, U+2028/9 as newlines, control and format characters out except newline, tab and
 * U+200D, trimmed. A bidi override cannot reorder the text the model is given.
 */
export function cleanBlock(text: string): string {
	return stripInvisible(text.normalize("NFC").replace(LINE_BREAKS, "\n"), [
		"\n",
		"\t",
		JOINER,
	]).trim();
}

/** The first key of `value` that is not allowed at its level, or undefined. */
function unknownKey(value: object, allowed: readonly string[]): string | undefined {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) return key;
	return undefined;
}

function invalid(message: string): TemplateParseResult {
	return { ok: false, reason: "invalid", message };
}

/**
 * One connector entry of `permissions`, kept permissively: the server name as given, and only the tools whose setting
 * is a known mode. `account` and every other field are dropped — an account names a vault credential, and the default
 * is what an import gets. A connector with a name but no usable tools is dropped whole.
 */
function templateConnector(value: unknown): ConnectorRecord | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.server !== "string" || raw.server === "") return undefined;
	const tools: Record<string, ConnectorToolMode> = {};
	if (typeof raw.tools === "object" && raw.tools !== null && !Array.isArray(raw.tools))
		for (const [tool, mode] of Object.entries(raw.tools as Record<string, unknown>)) {
			if (Object.keys(tools).length >= TEMPLATE_MAX_TOOLS) break;
			if (isConnectorToolMode(mode) && tool !== "" && tool.length <= TEMPLATE_MAX_TOOL_NAME)
				tools[tool] = mode;
		}
	if (Object.keys(tools).length === 0) return undefined;
	return { server: raw.server, tools };
}

/**
 * `permissions` as `TemplatePermissions`: each known field kept when it is well-formed, dropped when it is not, and
 * every unknown field dropped. Hosts are validated one by one (a bad entry is dropped, the rest stay); connector
 * entries keep only known tool modes; `responsibility` passes the same check a PATCH does.
 */
function templatePermissions(value: unknown): TemplatePermissions | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const input = value as Record<string, unknown>;
	const out: TemplatePermissions = {};
	if (isApprovalMode(input.mode)) out.mode = input.mode;
	if (isComputerRule(input.computer)) out.computer = input.computer;
	if (Array.isArray(input.allowHosts)) {
		const hosts: string[] = [];
		for (const entry of input.allowHosts.slice(0, MAX_ALLOW_HOSTS)) {
			try {
				hosts.push(...validateAllowHosts([entry]));
			} catch {
				// A malformed entry is dropped, the rest stay (tighten-only: nothing bad is ever kept).
			}
		}
		out.allowHosts = hosts;
	}
	if (Array.isArray(input.connectors)) {
		const connectors: ConnectorRecord[] = [];
		for (const entry of input.connectors.slice(0, TEMPLATE_MAX_CONNECTORS)) {
			const connector = templateConnector(entry);
			if (connector) connectors.push(connector);
		}
		if (connectors.length > 0) out.connectors = connectors;
	}
	if (input.responsibility !== undefined && input.responsibility !== null) {
		try {
			out.responsibility = parseResponsibility(input.responsibility);
		} catch {
			// Not usable as responsibility text: dropped, never a refusal.
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * `value` as a template (D12): the format string exact, the version a whole number (> 1 = "newer-version"), no unknown
 * keys at any level, then the text cleaned and capped — name 1–`BOT_NAME_MAX`, description ≤ 300, role 1–`BOT_ROLE_MAX`,
 * avatar `{shape, color}` as `parseAvatar` reads it, memories ≤ 50 of 1–500 characters cleaned like a note, author ≤ 120,
 * `updatedAt` a parseable date string. Lengths are UTF-16 code units, like the web API's `str()`, so an accepted template
 * always passes `createBot` and its size cap holds too. Never throws.
 */
export function parseTemplate(value: unknown): TemplateParseResult {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {
			ok: false,
			reason: "not-template",
			message: `a template is a JSON object with "format": "${BOT_TEMPLATE_FORMAT}"`,
		};
	const input = value as Record<string, unknown>;
	if (input.format !== BOT_TEMPLATE_FORMAT)
		return {
			ok: false,
			reason: "not-template",
			message: `"format" must be "${BOT_TEMPLATE_FORMAT}"`,
		};
	// Before the unknown-key check: a file from a newer Pi Bot carries its new fields too, and the person deserves
	// "newer version" rather than "unknown field".
	const version = input.version;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
		return invalid('"version" must be a whole number of at least 1');
	if (version > BOT_TEMPLATE_VERSION)
		return {
			ok: false,
			reason: "newer-version",
			message: `version ${version} is newer than ${BOT_TEMPLATE_VERSION}`,
		};
	const extra = unknownKey(input, TOP_KEYS);
	if (extra !== undefined) return invalid(`unknown field ${JSON.stringify(extra)}`);

	if (typeof input.name !== "string") return invalid('"name" must be a string');
	const name = cleanLine(input.name);
	if (name === "") return invalid('"name" is empty');
	if (name.length > BOT_NAME_MAX)
		return invalid(`"name" is longer than ${BOT_NAME_MAX} characters`);

	if (typeof input.description !== "string") return invalid('"description" must be a string');
	const description = cleanLine(input.description);
	if (description.length > BOT_TEMPLATE_DESCRIPTION_MAX)
		return invalid(`"description" is longer than ${BOT_TEMPLATE_DESCRIPTION_MAX} characters`);

	if (typeof input.instructions !== "string") return invalid('"instructions" must be a string');
	const instructions = cleanBlock(input.instructions);
	if (instructions === "") return invalid('"instructions" is empty');
	if (instructions.length > BOT_ROLE_MAX)
		return invalid(`"instructions" is longer than ${BOT_ROLE_MAX} characters`);

	let avatar: BotAvatar | undefined;
	if (input.avatar !== undefined && input.avatar !== null) {
		const raw = input.avatar;
		if (typeof raw !== "object" || Array.isArray(raw))
			return invalid('"avatar" must be { shape, color }');
		const avatarExtra = unknownKey(raw, AVATAR_KEYS);
		if (avatarExtra !== undefined) return invalid(`unknown field "avatar.${avatarExtra}"`);
		try {
			avatar = parseAvatar(raw);
		} catch (error) {
			// A shape or colour this build does not have: the look cannot be drawn, so the file is refused whole.
			if (error instanceof BotAvatarError) return invalid(error.message);
			throw error;
		}
	}

	if (!Array.isArray(input.memories)) return invalid('"memories" must be a list');
	if (input.memories.length > MAX_NOTES)
		return invalid(`"memories" has more than ${MAX_NOTES} items`);
	const memories: BotTemplateMemory[] = [];
	for (const item of input.memories) {
		if (typeof item !== "object" || item === null || Array.isArray(item))
			return invalid("every memory must be an object with its text");
		const memoryExtra = unknownKey(item, MEMORY_KEYS);
		if (memoryExtra !== undefined) return invalid(`unknown field "memories[].${memoryExtra}"`);
		const rawText = (item as Record<string, unknown>).text;
		if (typeof rawText !== "string") return invalid('every memory needs "text"');
		// The same cleaning a saved note gets, so what the reader saw is what the model is given.
		const text = cleanText(rawText);
		if (text === "") return invalid("a memory is empty after cleaning");
		if (text.length > MAX_NOTE_CHARS)
			return invalid(`a memory is longer than ${MAX_NOTE_CHARS} characters`);
		memories.push({ text });
	}

	let author: string | undefined;
	if (input.author !== undefined && input.author !== null) {
		if (typeof input.author !== "string") return invalid('"author" must be a string');
		author = cleanLine(input.author) || undefined; // a blank name is no name, not a refusal
		if (author !== undefined && author.length > BOT_TEMPLATE_AUTHOR_MAX)
			return invalid(`"author" is longer than ${BOT_TEMPLATE_AUTHOR_MAX} characters`);
	}

	let updatedAt: string | undefined;
	if (input.updatedAt !== undefined && input.updatedAt !== null) {
		const raw = input.updatedAt;
		if (typeof raw !== "string" || raw.length > 40 || !Number.isFinite(Date.parse(raw)))
			return invalid('"updatedAt" is not a date');
		updatedAt = raw;
	}

	const permissions = templatePermissions(input.permissions);
	const template: BotTemplate = {
		format: BOT_TEMPLATE_FORMAT,
		version: BOT_TEMPLATE_VERSION,
		name,
		description,
		instructions,
		...(avatar ? { avatar } : {}),
		memories,
		...(author !== undefined ? { author } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(permissions ? { permissions } : {}),
	};
	// Belt and braces: the field caps keep a template far under this, but the cap is what a reader relies on.
	if (Buffer.byteLength(serializeTemplate(template), "utf8") > BOT_TEMPLATE_MAX_BYTES)
		return invalid(`the template is bigger than ${BOT_TEMPLATE_MAX_BYTES} bytes`);
	return { ok: true, template };
}

/**
 * The exact bytes of a template file: 2-space JSON, a trailing newline, and one fixed key order (format, version, name,
 * description, instructions, avatar, memories, author, updatedAt) so two runs — or two computers — write the same file.
 */
export function serializeTemplate(template: BotTemplate): string {
	const ordered: Record<string, unknown> = {
		format: template.format,
		version: template.version,
		name: template.name,
		description: template.description,
		instructions: template.instructions,
	};
	if (template.avatar)
		ordered.avatar = { shape: template.avatar.shape, color: template.avatar.color };
	ordered.memories = template.memories.map((memory) => ({ text: memory.text }));
	if (template.author !== undefined) ordered.author = template.author;
	if (template.updatedAt !== undefined) ordered.updatedAt = template.updatedAt;
	if (template.permissions !== undefined) {
		const permissions = template.permissions;
		const out: Record<string, unknown> = {};
		if (permissions.mode !== undefined) out.mode = permissions.mode;
		if (permissions.computer !== undefined) out.computer = permissions.computer;
		if (permissions.allowHosts !== undefined) out.allowHosts = permissions.allowHosts;
		if (permissions.connectors !== undefined)
			out.connectors = permissions.connectors.map((connector) => ({
				server: connector.server,
				tools: { ...connector.tools },
			}));
		if (permissions.responsibility !== undefined)
			out.responsibility = { ...permissions.responsibility };
		ordered.permissions = out;
	}
	return `${JSON.stringify(ordered, null, 2)}\n`;
}
