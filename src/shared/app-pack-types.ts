// Shared App Pack manifest and DTO types (docs/app-packs-and-extensions-design.md Slice 1).
// Lives in `src/shared/` so both server (`src/core/`, `src/web/`) and browser (`web/src/`) share the same contract
// with zero Node dependencies.
import type { ConnectorPresetCategory, ConnectorPresetIcon } from "./connector-presets.ts";

/** Valid App Pack identifier: lowercase letter followed by up to 31 lowercase letters, digits, or hyphens. */
export const APP_PACK_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Valid App Pack tool name: lowercase letter followed by up to 63 lowercase letters, digits, `_`, or `-`. */
export const APP_PACK_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

/** Maximum size of an `app.json` manifest in bytes (128 KiB). */
export const APP_PACK_MANIFEST_MAX_BYTES = 128 * 1024;

/** Maximum size of an `http-script` `handler.js` in bytes (64 KiB). */
export const APP_PACK_HANDLER_MAX_BYTES = 64 * 1024;

/** Maximum requests a single `http-script` tool call may issue. */
export const APP_PACK_MAX_REQUESTS_PER_CALL = 10;

/** Maximum wall-clock timeout for a single `http-script` tool call (30 s). */
export const APP_PACK_MAX_TIMEOUT_MS = 30_000;

/** Supported App Pack execution drivers. */
export type AppPackDriver = "mcp" | "http-declarative" | "http-script";

/** Supported HTTP methods for `http-declarative` endpoints. */
export type AppPackHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Declared access level of a tool in an App Pack manifest. */
export type AppPackToolAccess = "read" | "write";

/** Authentication modes supported by App Packs in v1 (secrets always live in host Vault). */
export type AppPackAuth =
	| { kind: "none" }
	| { kind: "bearer" }
	| { kind: "apiKey"; header: string }
	| { kind: "basic" }
	| { kind: "mcp-oauth" }
	| { kind: "static-oauth"; issuer: string };

/** Resource limits declared on `http-script` packs. */
export type AppPackLimits = {
	maxRequestsPerCall?: number;
	timeoutMs?: number;
};

/** Declarative REST endpoint specification (Tier 1b, zero custom JS). */
export type HttpDeclarativeRequestSpec = {
	method: AppPackHttpMethod;
	origin: string;
	path: string;
	query?: Readonly<Record<string, string>>;
	jsonBody?: unknown;
	headers?: Readonly<Record<string, string>>;
};

/** Optional response shaping for `http-declarative` endpoints (simple dot-path pick + byte cap). */
export type HttpDeclarativeResponseSpec = {
	pick?: string;
	maxBytes?: number;
};

/** One tool declared by an `http-declarative` App Pack. */
export type HttpDeclarativeToolSpec = {
	name: string;
	description: string;
	access: AppPackToolAccess;
	inputSchema: Readonly<Record<string, unknown>>;
	request: HttpDeclarativeRequestSpec;
	response?: HttpDeclarativeResponseSpec;
};

/** One tool declared by an `http-script` App Pack (executed by `handler.js` in QuickJS). */
export type HttpScriptToolSpec = {
	name: string;
	description: string;
	access: AppPackToolAccess;
	inputSchema: Readonly<Record<string, unknown>>;
};

type AppPackBaseManifest = {
	schemaVersion: 1;
	id: string;
	version: string;
	label: string;
	description: string;
	developer?: string;
	category?: ConnectorPresetCategory;
	website?: string;
	icon?: ConnectorPresetIcon;
	origins: readonly string[];
	auth: AppPackAuth;
};

/** Driver 1a: remote MCP server App Pack. */
export type McpAppPackManifest = AppPackBaseManifest & {
	driver: "mcp";
	url: string;
	scope?: string;
	oauthOrigins?: readonly string[];
} & ({ allowWrite: true; readTools: readonly string[] } | { allowWrite: false; readTools?: never });

/** Driver 1b: pure declarative REST API App Pack (zero JS). */
export type HttpDeclarativeAppPackManifest = AppPackBaseManifest & {
	driver: "http-declarative";
	tools: readonly HttpDeclarativeToolSpec[];
};

/** Driver 2: QuickJS-sandboxed HTTP script App Pack (`handler.js` required). */
export type HttpScriptAppPackManifest = AppPackBaseManifest & {
	driver: "http-script";
	limits?: AppPackLimits;
	allowReadPostPaths?: readonly string[];
	tools: readonly HttpScriptToolSpec[];
};

/** Any validated App Pack manifest (`schemaVersion: 1`). */
export type AppPackManifest =
	| McpAppPackManifest
	| HttpDeclarativeAppPackManifest
	| HttpScriptAppPackManifest;

/** Integrity state of a discovered App Pack on disk. */
export type AppPackIntegrity = "bundled" | "approved" | "needs-review" | "invalid";

/** Safe App Pack summary returned to the UI and APIs (never includes secrets or raw handler code). */
export type AppPackSummaryDto = {
	id: string;
	version: string;
	label: string;
	description: string;
	driver: AppPackDriver;
	source: "bundled" | "custom";
	integrity: AppPackIntegrity;
	hash: string;
	approvedHash?: string;
	error?: string;
	origins: readonly string[];
	authKind: AppPackAuth["kind"];
	toolCount: number;
};
