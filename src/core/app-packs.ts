// App Pack loader, manifest validator, containment checks, and SHA-256 integrity pin store
// (docs/app-packs-and-extensions-design.md Slice 1).
//
// Bundled packs live in `<repoRoot>/apps/<id>/` (implicitly trusted, read-only).
// Owner-installed custom packs live in `<dataDir>/apps/<id>/` and MUST match their pinned SHA-256
// digest in `<dataDir>/state/app-pack-pins.json` (0600, atomic writes) before any tool is exposed.
// Any missing pin, hash mismatch, symlink escape, or manifest violation fails closed.
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	APP_PACK_HANDLER_MAX_BYTES,
	APP_PACK_ID_PATTERN,
	APP_PACK_MANIFEST_MAX_BYTES,
	APP_PACK_MAX_REQUESTS_PER_CALL,
	APP_PACK_MAX_TIMEOUT_MS,
	APP_PACK_TOOL_NAME_PATTERN,
	type AppPackAuth,
	type AppPackDriver,
	type AppPackHttpMethod,
	type AppPackIntegrity,
	type AppPackLimits,
	type AppPackManifest,
	type AppPackSummaryDto,
	type AppPackToolAccess,
	type HttpDeclarativeAppPackManifest,
	type HttpDeclarativeRequestSpec,
	type HttpDeclarativeResponseSpec,
	type HttpDeclarativeToolSpec,
	type HttpScriptAppPackManifest,
	type HttpScriptToolSpec,
	type McpAppPackManifest,
} from "../shared/app-pack-types.ts";
import type {
	ConnectorPreset,
	ConnectorPresetCategory,
	ConnectorPresetIcon,
} from "../shared/connector-presets.ts";
import { connectorOrigin } from "./connector-auth.ts";
import { parseSkillMarkdown } from "./skills.ts";

/** Release directory holding bundled App Packs (`apps/<id>/app.json` + optional `SKILL.md`). */
export const BUNDLED_APPS_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"apps",
);

/** Stable display ordering for the 7 bundled catalog presets. */
const BUNDLED_PRESET_ORDER: readonly string[] = [
	"todoist",
	"notion",
	"linear",
	"gmail",
	"google-calendar",
	"google-drive",
	"google-sheets",
];

const HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_STATIC_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"cookie",
	"host",
	"x-api-key",
	"proxy-authorization",
]);
const HEADER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const KNOWN_ICONS: ReadonlySet<string> = new Set([
	"todoist",
	"notion",
	"linear",
	"gmail",
	"google-calendar",
	"google-drive",
	"google-sheets",
]);
const KNOWN_CATEGORIES: ReadonlySet<string> = new Set(["Productivity"]);

/** Validation or containment failure while reading or approving an App Pack. */
export class AppPackError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AppPackError";
	}
}

/** One App Pack discovered on disk (bundled or custom). */
export type LoadedAppPack = {
	id: string;
	source: "bundled" | "custom";
	dir: string;
	integrity: AppPackIntegrity;
	hash: string;
	approvedHash?: string;
	manifest?: AppPackManifest;
	skillText?: string;
	skill?: { name: string; description: string; body: string };
	handlerCode?: string;
	error?: string;
};

type PinEntry = { approvedHash: string; approvedAt: number };
type PinFile = { version: 1; pins: Record<string, PinEntry> };

/** Deterministic key-sorted JSON serialization for canonical SHA-256 hashing. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Deterministic SHA-256 hex digest covering manifest, optional `SKILL.md`, and optional `handler.js`. */
export function computeAppPackHash(
	manifest: AppPackManifest,
	skillText?: string,
	handlerCode?: string,
): string {
	const payload = canonicalJson({
		manifest,
		skill: skillText ?? null,
		handler: handlerCode ?? null,
	});
	return createHash("sha256").update(payload, "utf8").digest("hex");
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new AppPackError(`${label} must be an object`);
	return value as Record<string, unknown>;
}

function requiredString(obj: Record<string, unknown>, key: string, maxLen = 400): string {
	const value = obj[key];
	if (typeof value !== "string" || value.trim() === "")
		throw new AppPackError(`"${key}" must be a non-empty string`);
	const trimmed = value.trim();
	if (trimmed.length > maxLen)
		throw new AppPackError(`"${key}" exceeds maximum length of ${maxLen}`);
	return trimmed;
}

function optionalString(
	obj: Record<string, unknown>,
	key: string,
	maxLen = 400,
): string | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "")
		throw new AppPackError(`"${key}" must be a non-empty string when provided`);
	const trimmed = value.trim();
	if (trimmed.length > maxLen)
		throw new AppPackError(`"${key}" exceeds maximum length of ${maxLen}`);
	return trimmed;
}

function validateOrigin(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.trim() === "")
		throw new AppPackError(`${label} must be a non-empty origin string`);
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new AppPackError(`${label} is not a valid URL`);
	}
	if (parsed.username !== "" || parsed.password !== "")
		throw new AppPackError(`${label} must not contain credentials`);
	if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "")
		throw new AppPackError(`${label} must be an origin only (no path, query, or fragment)`);
	// Enforce HTTPS off loopback via connectorOrigin.
	try {
		connectorOrigin(parsed.origin);
	} catch (error) {
		throw new AppPackError(`${label}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parsed.origin;
}

function validateOriginList(raw: unknown, label: string): string[] {
	if (!Array.isArray(raw) || raw.length === 0)
		throw new AppPackError(`"${label}" must be a non-empty array of origins`);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const origin = validateOrigin(entry, label);
		if (!seen.has(origin)) {
			seen.add(origin);
			out.push(origin);
		}
	}
	return out;
}

function parseAuth(raw: unknown): AppPackAuth {
	const obj = asRecord(raw, "auth");
	const kind = obj.kind;
	if (kind === "none" || kind === "bearer" || kind === "basic" || kind === "mcp-oauth") {
		return { kind };
	}
	if (kind === "apiKey") {
		const header = requiredString(obj, "header", 64);
		if (!HEADER_NAME_PATTERN.test(header))
			throw new AppPackError(`auth.header "${header}" is not a valid HTTP header name`);
		return { kind: "apiKey", header };
	}
	if (kind === "static-oauth") {
		const issuer = validateOrigin(obj.issuer, "auth.issuer");
		return { kind: "static-oauth", issuer };
	}
	throw new AppPackError(`unsupported auth.kind: ${JSON.stringify(kind)}`);
}

function parseAccess(raw: unknown, label: string): AppPackToolAccess {
	if (raw === "read" || raw === "write") return raw;
	throw new AppPackError(`${label} must be "read" or "write"`);
}

function parseInputSchema(raw: unknown, label: string): Record<string, unknown> {
	const obj = asRecord(raw, label);
	if (obj.type !== "object") throw new AppPackError(`${label}.type must be "object"`);
	return obj;
}

function parseDeclarativeRequest(
	raw: unknown,
	origins: readonly string[],
	auth: AppPackAuth,
	label: string,
): HttpDeclarativeRequestSpec {
	const obj = asRecord(raw, label);
	const method = obj.method;
	if (typeof method !== "string" || !HTTP_METHODS.has(method))
		throw new AppPackError(`${label}.method must be one of GET, POST, PUT, PATCH, DELETE`);
	const origin = validateOrigin(obj.origin, `${label}.origin`);
	if (!origins.includes(origin))
		throw new AppPackError(`${label}.origin "${origin}" is not declared in manifest.origins`);
	const reqPath = requiredString(obj, "path", 512);
	if (!reqPath.startsWith("/")) throw new AppPackError(`${label}.path must start with "/"`);

	let query: Record<string, string> | undefined;
	if (obj.query !== undefined) {
		const qObj = asRecord(obj.query, `${label}.query`);
		query = {};
		for (const [k, v] of Object.entries(qObj)) {
			if (typeof v !== "string")
				throw new AppPackError(`${label}.query.${k} must be a string template`);
			query[k] = v;
		}
	}

	let headers: Record<string, string> | undefined;
	if (obj.headers !== undefined) {
		const hObj = asRecord(obj.headers, `${label}.headers`);
		const authHeaderLower = auth.kind === "apiKey" ? auth.header.toLowerCase() : undefined;
		headers = {};
		for (const [k, v] of Object.entries(hObj)) {
			if (!HEADER_NAME_PATTERN.test(k))
				throw new AppPackError(`${label}.headers.${k} is not a valid HTTP header name`);
			const lower = k.toLowerCase();
			if (FORBIDDEN_STATIC_HEADERS.has(lower) || lower === authHeaderLower)
				throw new AppPackError(`${label}.headers cannot set protected header "${k}"`);
			if (typeof v !== "string") throw new AppPackError(`${label}.headers.${k} must be a string`);
			headers[k] = v;
		}
	}

	return {
		method: method as AppPackHttpMethod,
		origin,
		path: reqPath,
		...(query !== undefined ? { query } : {}),
		...(obj.jsonBody !== undefined ? { jsonBody: obj.jsonBody } : {}),
		...(headers !== undefined ? { headers } : {}),
	};
}

function parseDeclarativeResponse(raw: unknown, label: string): HttpDeclarativeResponseSpec {
	const obj = asRecord(raw, label);
	const pick = optionalString(obj, "pick", 200);
	let maxBytes: number | undefined;
	if (obj.maxBytes !== undefined) {
		if (
			typeof obj.maxBytes !== "number" ||
			!Number.isInteger(obj.maxBytes) ||
			obj.maxBytes < 256 ||
			obj.maxBytes > 2 * 1024 * 1024
		)
			throw new AppPackError(`${label}.maxBytes must be an integer between 256 and 2097152`);
		maxBytes = obj.maxBytes;
	}
	return {
		...(pick !== undefined ? { pick } : {}),
		...(maxBytes !== undefined ? { maxBytes } : {}),
	};
}

function parseLimits(raw: unknown): AppPackLimits {
	const obj = asRecord(raw, "limits");
	let maxRequestsPerCall: number | undefined;
	if (obj.maxRequestsPerCall !== undefined) {
		if (
			typeof obj.maxRequestsPerCall !== "number" ||
			!Number.isInteger(obj.maxRequestsPerCall) ||
			obj.maxRequestsPerCall < 1 ||
			obj.maxRequestsPerCall > APP_PACK_MAX_REQUESTS_PER_CALL
		)
			throw new AppPackError(
				`limits.maxRequestsPerCall must be an integer between 1 and ${APP_PACK_MAX_REQUESTS_PER_CALL}`,
			);
		maxRequestsPerCall = obj.maxRequestsPerCall;
	}
	let timeoutMs: number | undefined;
	if (obj.timeoutMs !== undefined) {
		if (
			typeof obj.timeoutMs !== "number" ||
			!Number.isInteger(obj.timeoutMs) ||
			obj.timeoutMs < 1000 ||
			obj.timeoutMs > APP_PACK_MAX_TIMEOUT_MS
		)
			throw new AppPackError(
				`limits.timeoutMs must be an integer between 1000 and ${APP_PACK_MAX_TIMEOUT_MS}`,
			);
		timeoutMs = obj.timeoutMs;
	}
	return {
		...(maxRequestsPerCall !== undefined ? { maxRequestsPerCall } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
	};
}

/** Parse and strictly validate a raw `app.json` object against `expectedId` (`schemaVersion: 1`). */
export function parseAppPackManifest(raw: unknown, expectedId: string): AppPackManifest {
	if (!APP_PACK_ID_PATTERN.test(expectedId))
		throw new AppPackError(`invalid app pack id ${JSON.stringify(expectedId)}`);
	const obj = asRecord(raw, "app.json");
	if (obj.schemaVersion !== 1)
		throw new AppPackError(`unsupported schemaVersion: ${JSON.stringify(obj.schemaVersion)}`);
	const id = requiredString(obj, "id", 64);
	if (id !== expectedId)
		throw new AppPackError(`manifest id "${id}" does not match directory "${expectedId}"`);
	const version = requiredString(obj, "version", 64);
	const label = requiredString(obj, "label", 80);
	const description = requiredString(obj, "description", 300);
	const developer = optionalString(obj, "developer", 80);
	const website = optionalString(obj, "website", 253);

	let category: ConnectorPresetCategory | undefined;
	if (obj.category !== undefined) {
		if (typeof obj.category !== "string" || !KNOWN_CATEGORIES.has(obj.category))
			throw new AppPackError(`unsupported category: ${JSON.stringify(obj.category)}`);
		category = obj.category as ConnectorPresetCategory;
	}
	let icon: ConnectorPresetIcon | undefined;
	if (obj.icon !== undefined) {
		if (typeof obj.icon !== "string" || !KNOWN_ICONS.has(obj.icon))
			throw new AppPackError(`unsupported icon: ${JSON.stringify(obj.icon)}`);
		icon = obj.icon as ConnectorPresetIcon;
	}

	const origins = validateOriginList(obj.origins, "origins");
	const auth = parseAuth(obj.auth);
	const driver = obj.driver;

	const base = {
		schemaVersion: 1 as const,
		id,
		version,
		label,
		description,
		...(developer !== undefined ? { developer } : {}),
		...(category !== undefined ? { category } : {}),
		...(website !== undefined ? { website } : {}),
		...(icon !== undefined ? { icon } : {}),
		origins,
		auth,
	};

	if (driver === "mcp") {
		const url = requiredString(obj, "url", 2048);
		try {
			const parsed = new URL(url);
			if (
				parsed.username !== "" ||
				parsed.password !== "" ||
				parsed.search !== "" ||
				parsed.hash !== ""
			)
				throw new AppPackError("mcp url must not contain credentials, query, or fragment");
			connectorOrigin(url);
		} catch (error) {
			if (error instanceof AppPackError) throw error;
			throw new AppPackError(
				`invalid mcp url: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const scope = optionalString(obj, "scope", 500);
		const oauthOrigins =
			obj.oauthOrigins !== undefined
				? validateOriginList(obj.oauthOrigins, "oauthOrigins")
				: undefined;
		if (typeof obj.allowWrite !== "boolean")
			throw new AppPackError('"allowWrite" must be a boolean for mcp driver');
		if (obj.allowWrite) {
			if (
				!Array.isArray(obj.readTools) ||
				obj.readTools.some((t) => typeof t !== "string" || t.trim() === "")
			)
				throw new AppPackError('"readTools" must be a list of tool names when allowWrite is true');
			const manifest: McpAppPackManifest = {
				...base,
				driver: "mcp",
				url,
				...(scope !== undefined ? { scope } : {}),
				...(oauthOrigins !== undefined ? { oauthOrigins } : {}),
				allowWrite: true,
				readTools: obj.readTools as string[],
			};
			return manifest;
		}
		if (obj.readTools !== undefined)
			throw new AppPackError('"readTools" must be omitted when allowWrite is false');
		const manifest: McpAppPackManifest = {
			...base,
			driver: "mcp",
			url,
			...(scope !== undefined ? { scope } : {}),
			...(oauthOrigins !== undefined ? { oauthOrigins } : {}),
			allowWrite: false,
		};
		return manifest;
	}

	if (driver === "http-declarative") {
		if (auth.kind === "mcp-oauth")
			throw new AppPackError('http-declarative driver does not support auth.kind "mcp-oauth"');
		if (!Array.isArray(obj.tools) || obj.tools.length === 0)
			throw new AppPackError('"tools" must be a non-empty array for http-declarative driver');
		const seenNames = new Set<string>();
		const tools: HttpDeclarativeToolSpec[] = [];
		for (const [index, rawTool] of obj.tools.entries()) {
			const tObj = asRecord(rawTool, `tools[${index}]`);
			const name = requiredString(tObj, "name", 64);
			if (!APP_PACK_TOOL_NAME_PATTERN.test(name))
				throw new AppPackError(`tools[${index}].name "${name}" is not a valid tool name`);
			if (seenNames.has(name)) throw new AppPackError(`duplicate tool name "${name}"`);
			seenNames.add(name);
			const toolDesc = requiredString(tObj, "description", 400);
			const access = parseAccess(tObj.access, `tools[${index}].access`);
			const inputSchema = parseInputSchema(tObj.inputSchema, `tools[${index}].inputSchema`);
			const request = parseDeclarativeRequest(
				tObj.request,
				origins,
				auth,
				`tools[${index}].request`,
			);
			if (access === "read" && request.method !== "GET") {
				throw new AppPackError(
					`tools[${index}] "${name}": read tools must use GET method (got ${request.method})`,
				);
			}
			const response =
				tObj.response !== undefined
					? parseDeclarativeResponse(tObj.response, `tools[${index}].response`)
					: undefined;
			tools.push({
				name,
				description: toolDesc,
				access,
				inputSchema,
				request,
				...(response !== undefined ? { response } : {}),
			});
		}
		const manifest: HttpDeclarativeAppPackManifest = {
			...base,
			driver: "http-declarative",
			tools,
		};
		return manifest;
	}

	if (driver === "http-script") {
		if (auth.kind === "mcp-oauth")
			throw new AppPackError('http-script driver does not support auth.kind "mcp-oauth"');
		const limits = obj.limits !== undefined ? parseLimits(obj.limits) : undefined;
		let allowReadPostPaths: string[] | undefined;
		if (obj.allowReadPostPaths !== undefined) {
			if (
				!Array.isArray(obj.allowReadPostPaths) ||
				obj.allowReadPostPaths.some((p) => typeof p !== "string" || !p.startsWith("/"))
			)
				throw new AppPackError('"allowReadPostPaths" must be an array of paths starting with "/"');
			allowReadPostPaths = obj.allowReadPostPaths as string[];
		}
		if (!Array.isArray(obj.tools) || obj.tools.length === 0)
			throw new AppPackError('"tools" must be a non-empty array for http-script driver');
		const seenNames = new Set<string>();
		const tools: HttpScriptToolSpec[] = [];
		for (const [index, rawTool] of obj.tools.entries()) {
			const tObj = asRecord(rawTool, `tools[${index}]`);
			const name = requiredString(tObj, "name", 64);
			if (!APP_PACK_TOOL_NAME_PATTERN.test(name))
				throw new AppPackError(`tools[${index}].name "${name}" is not a valid tool name`);
			if (seenNames.has(name)) throw new AppPackError(`duplicate tool name "${name}"`);
			seenNames.add(name);
			const toolDesc = requiredString(tObj, "description", 400);
			const access = parseAccess(tObj.access, `tools[${index}].access`);
			const inputSchema = parseInputSchema(tObj.inputSchema, `tools[${index}].inputSchema`);
			tools.push({ name, description: toolDesc, access, inputSchema });
		}
		const manifest: HttpScriptAppPackManifest = {
			...base,
			driver: "http-script",
			...(limits !== undefined ? { limits } : {}),
			...(allowReadPostPaths !== undefined ? { allowReadPostPaths } : {}),
			tools,
		};
		return manifest;
	}

	throw new AppPackError(`unsupported driver: ${JSON.stringify(driver)}`);
}

/** Verify `targetPath` is not a symlink and resolves strictly inside `rootReal`. */
function assertContainedNoSymlink(rootReal: string, targetPath: string, label: string): void {
	const stat = lstatSync(targetPath);
	if (stat.isSymbolicLink()) throw new AppPackError(`${label} must not be a symbolic link`);
	const real = realpathSync(targetPath);
	const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
	if (real !== rootReal && !real.startsWith(prefix))
		throw new AppPackError(`${label} escapes its app packs directory`);
}

function readContainedFile(
	rootReal: string,
	filePath: string,
	maxBytes: number,
	label: string,
): string {
	assertContainedNoSymlink(rootReal, filePath, label);
	const stat = lstatSync(filePath);
	if (!stat.isFile()) throw new AppPackError(`${label} must be a regular file`);
	if (stat.size > maxBytes)
		throw new AppPackError(`${label} is ${stat.size} bytes, exceeding the ${maxBytes}-byte limit`);
	return readFileSync(filePath, "utf8");
}

function loadPackFromDir(
	rootReal: string,
	id: string,
	source: "bundled" | "custom",
	pin: PinEntry | undefined,
): LoadedAppPack {
	const dir = path.join(rootReal, id);
	try {
		if (!APP_PACK_ID_PATTERN.test(id))
			throw new AppPackError(`invalid app pack directory name ${JSON.stringify(id)}`);
		assertContainedNoSymlink(rootReal, dir, `app directory "${id}"`);
		if (!lstatSync(dir).isDirectory())
			throw new AppPackError(`app entry "${id}" must be a directory`);

		const manifestPath = path.join(dir, "app.json");
		if (!existsSync(manifestPath)) throw new AppPackError(`missing app.json in "${id}"`);
		const rawJson = readContainedFile(
			rootReal,
			manifestPath,
			APP_PACK_MANIFEST_MAX_BYTES,
			"app.json",
		);
		let parsedRaw: unknown;
		try {
			parsedRaw = JSON.parse(rawJson);
		} catch (error) {
			throw new AppPackError(
				`invalid JSON in app.json: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const manifest = parseAppPackManifest(parsedRaw, id);

		const skillPath = path.join(dir, "SKILL.md");
		let skillText: string | undefined;
		let skill: { name: string; description: string; body: string } | undefined;
		if (existsSync(skillPath)) {
			skillText = readContainedFile(rootReal, skillPath, APP_PACK_MANIFEST_MAX_BYTES, "SKILL.md");
			const parsedSkill = parseSkillMarkdown(skillText, id);
			if (parsedSkill) skill = parsedSkill;
		}

		const handlerPath = path.join(dir, "handler.js");
		const hasHandler = existsSync(handlerPath);
		let handlerCode: string | undefined;
		if (manifest.driver === "http-script") {
			if (!hasHandler) throw new AppPackError(`http-script pack "${id}" is missing handler.js`);
			handlerCode = readContainedFile(
				rootReal,
				handlerPath,
				APP_PACK_HANDLER_MAX_BYTES,
				"handler.js",
			);
		} else if (hasHandler) {
			throw new AppPackError(
				`${manifest.driver} pack "${id}" must not contain handler.js (only http-script packs run JS)`,
			);
		}

		const hash = computeAppPackHash(manifest, skillText, handlerCode);
		const integrity: AppPackIntegrity =
			source === "bundled" ? "bundled" : pin?.approvedHash === hash ? "approved" : "needs-review";

		return {
			id,
			source,
			dir,
			integrity,
			hash,
			...(pin ? { approvedHash: pin.approvedHash } : {}),
			manifest,
			...(skillText !== undefined ? { skillText } : {}),
			...(skill !== undefined ? { skill } : {}),
			...(handlerCode !== undefined ? { handlerCode } : {}),
		};
	} catch (error) {
		return {
			id,
			source,
			dir,
			integrity: "invalid",
			hash: "",
			...(pin ? { approvedHash: pin.approvedHash } : {}),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Convert a bundled MCP App Pack into the `ConnectorPreset` shape used by catalog/OAuth/UI code. */
export function mcpPresetFromPack(pack: LoadedAppPack): ConnectorPreset | undefined {
	const m = pack.manifest;
	if (m?.driver !== "mcp") return undefined;
	if (m.auth.kind !== "mcp-oauth" && m.auth.kind !== "static-oauth") return undefined;
	if (!m.icon || !m.category || !m.developer || !m.website || !m.scope) return undefined;
	const base = {
		id: m.id,
		label: m.label,
		description: m.description,
		developer: m.developer,
		category: m.category,
		website: m.website,
		icon: m.icon,
		url: m.url,
		scope: m.scope,
		auth: m.auth,
		skill: `apps/${m.id}/SKILL.md`,
		oauthOrigins: m.oauthOrigins ?? m.origins,
	};
	return m.allowWrite
		? { ...base, allowWrite: true, readTools: m.readTools }
		: { ...base, allowWrite: false };
}

/** Load all bundled MCP presets from `apps/<id>/app.json`, sorted in canonical catalog order. */
export function loadBundledMcpPresets(bundledDir: string = BUNDLED_APPS_DIR): ConnectorPreset[] {
	if (!existsSync(bundledDir)) return [];
	const rootReal = realpathSync(bundledDir);
	const names = readdirSync(rootReal).filter((name) => !name.startsWith("."));
	const presets: ConnectorPreset[] = [];
	for (const id of names) {
		const loaded = loadPackFromDir(rootReal, id, "bundled", undefined);
		const preset = mcpPresetFromPack(loaded);
		if (preset) presets.push(preset);
	}
	const rank = (id: string): number => {
		const idx = BUNDLED_PRESET_ORDER.indexOf(id);
		return idx >= 0 ? idx : BUNDLED_PRESET_ORDER.length;
	};
	return presets.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

function readPinFile(file: string): PinFile {
	if (!existsSync(file)) return { version: 1, pins: {} };
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<PinFile>;
		if (raw?.version !== 1 || typeof raw.pins !== "object" || raw.pins === null)
			return { version: 1, pins: {} };
		const pins: Record<string, PinEntry> = {};
		for (const [id, entry] of Object.entries(raw.pins)) {
			if (
				APP_PACK_ID_PATTERN.test(id) &&
				entry &&
				typeof entry.approvedHash === "string" &&
				/^[0-9a-f]{64}$/.test(entry.approvedHash) &&
				typeof entry.approvedAt === "number"
			) {
				pins[id] = { approvedHash: entry.approvedHash, approvedAt: entry.approvedAt };
			}
		}
		return { version: 1, pins };
	} catch {
		return { version: 1, pins: {} };
	}
}

function writePinFile(file: string, data: PinFile): void {
	const dir = path.dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
}

/** Build a safe summary DTO for UI/API display (never exposes raw secrets or handler code). */
export function summarizeAppPack(pack: LoadedAppPack): AppPackSummaryDto {
	const m = pack.manifest;
	const driver: AppPackDriver = m?.driver ?? "mcp";
	const toolCount =
		m?.driver === "http-declarative" || m?.driver === "http-script"
			? m.tools.length
			: m?.driver === "mcp" && m.allowWrite
				? m.readTools.length
				: 0;
	return {
		id: pack.id,
		version: m?.version ?? "",
		label: m?.label ?? pack.id,
		description: m?.description ?? "",
		driver,
		source: pack.source,
		integrity: pack.integrity,
		hash: pack.hash,
		...(pack.approvedHash !== undefined ? { approvedHash: pack.approvedHash } : {}),
		...(pack.error !== undefined ? { error: pack.error } : {}),
		origins: m?.origins ?? [],
		authKind: m?.auth.kind ?? "none",
		toolCount,
	};
}

/** Disk-backed App Pack registry with SHA-256 approval pins and live reload. */
export type AppPackStore = {
	readonly customDir: string;
	readonly pinsFile: string;
	/** Every discovered pack (bundled + custom), including `needs-review` and `invalid` entries. */
	list(): LoadedAppPack[];
	/** Safe summaries for all discovered packs. */
	summaries(): AppPackSummaryDto[];
	/** Look up one pack by id (bundled or custom). */
	get(id: string): LoadedAppPack | undefined;
	/** Bundled MCP presets (replacing hardcoded CONNECTOR_PRESETS on the server). */
	bundledMcpPresets(): ConnectorPreset[];
	/** Custom packs that passed validation AND match their pinned SHA-256 hash. */
	approvedCustomPacks(): LoadedAppPack[];
	/** Pin `expectedHash` for custom pack `id` after verifying live disk content matches it. */
	approve(id: string, expectedHash: string): LoadedAppPack;
	/** Remove the approval pin for custom pack `id` (fails closed on reload). */
	revoke(id: string): boolean;
	/** Atomically write (or update) a custom App Pack under `<dataDir>/apps/<id>/` (leaves it `needs-review`). */
	writeCustomPack(input: {
		manifest: AppPackManifest;
		skillText?: string;
		handlerCode?: string;
	}): LoadedAppPack;
	/** Remove a custom App Pack directory and its approval pin. Refuses bundled packs. */
	removeCustomPack(id: string): boolean;
	/** Re-scan bundled + custom directories and pins from disk. */
	reload(): LoadedAppPack[];
	/** Re-verify on disk that pack `id` is still valid and matches `expectedHash` (or is bundled). */
	verifyHash(id: string, expectedHash: string): boolean;
};

/** Create an `AppPackStore` backed by `<repoRoot>/apps/` and `<dataDir>/apps/` + `<dataDir>/state/app-pack-pins.json`. */
export function createAppPackStore(options: {
	dataDir: string;
	bundledDir?: string;
	now?: () => number;
}): AppPackStore {
	const bundledDir = options.bundledDir ?? BUNDLED_APPS_DIR;
	const customDir = path.join(options.dataDir, "apps");
	const pinsFile = path.join(options.dataDir, "state", "app-pack-pins.json");
	const clock = options.now ?? Date.now;

	let packs = new Map<string, LoadedAppPack>();

	function scan(): LoadedAppPack[] {
		const next = new Map<string, LoadedAppPack>();
		const bundledIds = new Set<string>();

		if (existsSync(bundledDir)) {
			const bundledReal = realpathSync(bundledDir);
			for (const entry of readdirSync(bundledReal).filter((name) => !name.startsWith("."))) {
				const loaded = loadPackFromDir(bundledReal, entry, "bundled", undefined);
				next.set(entry, loaded);
				bundledIds.add(entry);
			}
		}

		const pinFile = readPinFile(pinsFile);
		if (existsSync(customDir)) {
			const customReal = realpathSync(customDir);
			for (const entry of readdirSync(customReal).filter((name) => !name.startsWith("."))) {
				if (bundledIds.has(entry)) {
					// Custom pack must never shadow a bundled release pack.
					continue;
				}
				const loaded = loadPackFromDir(customReal, entry, "custom", pinFile.pins[entry]);
				next.set(entry, loaded);
			}
		}

		packs = next;
		return [...packs.values()];
	}

	scan();

	const rankBundled = (id: string): number => {
		const idx = BUNDLED_PRESET_ORDER.indexOf(id);
		return idx >= 0 ? idx : BUNDLED_PRESET_ORDER.length;
	};

	return {
		customDir,
		pinsFile,
		list: () => [...packs.values()],
		summaries: () => [...packs.values()].map(summarizeAppPack),
		get: (id) => packs.get(id),
		bundledMcpPresets: () => {
			const out: ConnectorPreset[] = [];
			for (const pack of packs.values()) {
				if (pack.source !== "bundled") continue;
				const preset = mcpPresetFromPack(pack);
				if (preset) out.push(preset);
			}
			return out.sort((a, b) => rankBundled(a.id) - rankBundled(b.id) || a.id.localeCompare(b.id));
		},
		approvedCustomPacks: () =>
			[...packs.values()].filter(
				(pack) => pack.source === "custom" && pack.integrity === "approved",
			),
		approve(id, expectedHash) {
			scan();
			const pack = packs.get(id);
			if (pack?.source !== "custom")
				throw new AppPackError(`no custom app pack named ${JSON.stringify(id)}`);
			if (pack.integrity === "invalid" || !pack.manifest)
				throw new AppPackError(`app pack "${id}" is invalid: ${pack.error ?? "unknown error"}`);
			if (pack.hash !== expectedHash)
				throw new AppPackError(
					`app pack "${id}" changed on disk before approval (expected ${expectedHash}, found ${pack.hash})`,
				);
			const current = readPinFile(pinsFile);
			current.pins[id] = { approvedHash: pack.hash, approvedAt: clock() };
			writePinFile(pinsFile, current);
			scan();
			const updated = packs.get(id);
			if (!updated) throw new AppPackError(`app pack "${id}" vanished after approval`);
			return updated;
		},
		revoke(id) {
			const current = readPinFile(pinsFile);
			if (!(id in current.pins)) return false;
			delete current.pins[id];
			writePinFile(pinsFile, current);
			scan();
			return true;
		},
		writeCustomPack(input) {
			const checked = parseAppPackManifest(input.manifest, input.manifest.id);
			const existing = packs.get(checked.id);
			if (existing?.source === "bundled") {
				throw new AppPackError(`cannot overwrite bundled app pack "${checked.id}"`);
			}
			const manifestJson = `${JSON.stringify(checked, null, 2)}\n`;
			if (Buffer.byteLength(manifestJson, "utf8") > APP_PACK_MANIFEST_MAX_BYTES) {
				throw new AppPackError(`app.json exceeds the ${APP_PACK_MANIFEST_MAX_BYTES}-byte limit`);
			}
			if (
				input.skillText !== undefined &&
				Buffer.byteLength(input.skillText, "utf8") > APP_PACK_MANIFEST_MAX_BYTES
			) {
				throw new AppPackError(`SKILL.md exceeds the ${APP_PACK_MANIFEST_MAX_BYTES}-byte limit`);
			}
			if (checked.driver === "http-script") {
				if (input.handlerCode === undefined || input.handlerCode.trim() === "") {
					throw new AppPackError(`http-script pack "${checked.id}" requires handler.js`);
				}
				if (Buffer.byteLength(input.handlerCode, "utf8") > APP_PACK_HANDLER_MAX_BYTES) {
					throw new AppPackError(`handler.js exceeds the ${APP_PACK_HANDLER_MAX_BYTES}-byte limit`);
				}
			} else if (input.handlerCode !== undefined) {
				throw new AppPackError(
					`${checked.driver} pack "${checked.id}" must not contain handler.js`,
				);
			}
			mkdirSync(customDir, { recursive: true, mode: 0o700 });
			const customReal = realpathSync(customDir);
			const packDir = path.join(customReal, checked.id);
			if (existsSync(packDir)) {
				assertContainedNoSymlink(customReal, packDir, `app directory "${checked.id}"`);
			} else {
				mkdirSync(packDir, { mode: 0o700 });
			}
			const writeAtomic = (filePath: string, content: string) => {
				if (existsSync(filePath))
					assertContainedNoSymlink(customReal, filePath, path.basename(filePath));
				const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
				writeFileSync(tmp, content, { mode: 0o600 });
				chmodSync(tmp, 0o600);
				renameSync(tmp, filePath);
			};
			writeAtomic(path.join(packDir, "app.json"), manifestJson);
			const skillPath = path.join(packDir, "SKILL.md");
			if (input.skillText !== undefined) writeAtomic(skillPath, input.skillText);
			else if (existsSync(skillPath)) unlinkSync(skillPath);
			const handlerPath = path.join(packDir, "handler.js");
			if (input.handlerCode !== undefined) writeAtomic(handlerPath, input.handlerCode);
			else if (existsSync(handlerPath)) unlinkSync(handlerPath);

			scan();
			const loaded = packs.get(checked.id);
			if (!loaded) throw new AppPackError(`app pack "${checked.id}" failed to load after write`);
			return loaded;
		},
		removeCustomPack(id) {
			if (!APP_PACK_ID_PATTERN.test(id)) {
				throw new AppPackError(`invalid app pack id ${JSON.stringify(id)}`);
			}
			const existing = packs.get(id);
			if (existing?.source === "bundled") {
				throw new AppPackError(`cannot remove bundled app pack "${id}"`);
			}
			let removed = false;
			if (existsSync(customDir)) {
				const customReal = realpathSync(customDir);
				const packDir = path.join(customReal, id);
				if (existsSync(packDir)) {
					assertContainedNoSymlink(customReal, packDir, `app directory "${id}"`);
					rmSync(packDir, { recursive: true, force: true });
					removed = true;
				}
			}
			const current = readPinFile(pinsFile);
			if (id in current.pins) {
				delete current.pins[id];
				writePinFile(pinsFile, current);
				removed = true;
			}
			scan();
			return removed;
		},
		reload: () => scan(),
		verifyHash(id, expectedHash) {
			const current = packs.get(id);
			if (!current) return false;
			if (current.source === "bundled") return current.integrity === "bundled";
			if (!existsSync(customDir)) return false;
			const pinFile = readPinFile(pinsFile);
			const fresh = loadPackFromDir(realpathSync(customDir), id, "custom", pinFile.pins[id]);
			return fresh.integrity === "approved" && fresh.hash === expectedHash;
		},
	};
}
