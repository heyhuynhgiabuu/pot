// App Pack HTTP execution engine & Tier 1b `http-declarative` driver
// (docs/app-packs-and-extensions-design.md Slice 2; `executeAppHttpRequest` is also reused by Slice 3 `http-script`).
//
// Security invariants enforced here:
//  - Origin allowlist: every request's origin must be an exact member of `manifest.origins` (HTTPS off loopback).
//  - Path traversal defense: `{param}` path placeholders refuse empty, `.`, `..`, `/`, `\`, `?`, `#`, NUL, and
//    percent-encoded slash/dot sequences, and apply `encodeURIComponent`.
//  - Host-side auth only: forbidden headers (`authorization`, `cookie`, `host`, `x-api-key`, `proxy-authorization`,
//    and the pack's configured `apiKey` header) are stripped from caller/template headers; credentials are read fresh
//    from Vault per request and injected on the host.
//  - SSRF & redirect protection: non-loopback requests go through `guardedRequest` (DNS-pinned, blocks private/link-local/
//    metadata IPs, `redirect: "manual"`); all 3xx responses are refused and cancelled without following.
//  - Redaction & untrusted framing: response bodies, headers, and errors are redacted against current secrets (including
//    base64-encoded Basic auth) before truncation, and model-facing output is wrapped in `<untrusted_app_data ...>`.
//  - Runtime integrity check: custom packs re-verify their SHA-256 hash on disk before executing any call (fail closed).
import { lookup } from "node:dns/promises";
import type {
	Extension,
	ToolHooks,
	ToolNamespace,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type {
	AppPackAuth,
	HttpDeclarativeAppPackManifest,
	HttpDeclarativeToolSpec,
} from "../shared/app-pack-types.ts";
import type { AppPackStore, LoadedAppPack } from "./app-packs.ts";
import { scrubAuthHeaders, scrubAuthJson, scrubAuthText } from "./auth-content-scrub.ts";
import { needsCredentialText, redactWithAll } from "./connector-auth.ts";
import type { ConnectorSecret } from "./connector-vault.ts";
import {
	type ConnectorRecord,
	type ConnectorToolMode,
	connectorExtensionName,
	connectorToolName,
	normalizeConnectorToolSchema,
} from "./connectors-store.ts";
import { type DnsResolver, guardedRequest, SsrfError, type WebFetchFn } from "./web.ts";

/** Default per-request HTTP timeout (15 seconds). */
export const APP_HTTP_DEFAULT_TIMEOUT_MS = 15_000;
/** Maximum raw response body bytes read from upstream (2 MiB). */
export const APP_HTTP_MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Maximum characters returned to the model inside `<untrusted_app_data>`. */
export const APP_HTTP_DEFAULT_OUTPUT_CHARS = 50_000;

export type AppHttpErrorCode =
	"needs-credential" | "origin" | "method" | "redirect" | "ssrf" | "tamper" | "bad-input" | "http";

/** Structured error thrown by `executeAppHttpRequest` and declarative template helpers. */
export class AppHttpError extends Error {
	readonly code: AppHttpErrorCode;
	constructor(message: string, code: AppHttpErrorCode) {
		super(message);
		this.name = "AppHttpError";
		this.code = code;
	}
}

/** HTTP methods supported by App Pack requests. */
export type AppHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One outbound HTTP request executed by the host capability gate. */
export type AppHttpRequestInput = {
	method: AppHttpMethod;
	origin: string;
	path: string;
	query?: Record<string, string | number | boolean | undefined>;
	headers?: Record<string, string>;
	body?: string;
	jsonBody?: unknown;
};

/** Host-redacted HTTP response returned to declarative tools or QuickJS scripts. */
export type AppHttpResponse = {
	status: number;
	headers: Record<string, string>;
	text: string;
	json?: unknown;
	truncated: boolean;
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
	"authorization",
	"cookie",
	"host",
	"x-api-key",
	"proxy-authorization",
]);
const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const EXACT_PLACEHOLDER_RE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const UNSAFE_PATH_PARAM_RE = /[/\\?#\0]|%2f|%2e|%5c/i;
const UNTRUSTED_CLOSE_RE = /<\/untrusted_app_data\s*>/gi;
const BLOCKED_PICK_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function formatPrimitiveParam(name: string, value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value === "boolean") return String(value);
	throw new AppHttpError(`parameter "${name}" must be a string, number, or boolean`, "bad-input");
}

/**
 * Interpolate `{param}` placeholders in an HTTP path template.
 * Refuses empty values, `.`, `..`, slashes, backslashes, `?`, `#`, NUL, and percent-encoded traversal sequences.
 */
export function interpolatePathTemplate(template: string, args: Record<string, unknown>): string {
	return template.replace(PLACEHOLDER_RE, (_full, name: string) => {
		const raw = args[name];
		if (raw === undefined || raw === null) {
			throw new AppHttpError(`missing required path parameter "${name}"`, "bad-input");
		}
		if (typeof raw !== "string" && (typeof raw !== "number" || !Number.isFinite(raw))) {
			throw new AppHttpError(
				`path parameter "${name}" must be a string or finite number`,
				"bad-input",
			);
		}
		const text = String(raw);
		if (text === "" || text === "." || text === ".." || UNSAFE_PATH_PARAM_RE.test(text)) {
			throw new AppHttpError(
				`path parameter "${name}" contains disallowed path characters`,
				"bad-input",
			);
		}
		return encodeURIComponent(text);
	});
}

/**
 * Interpolate query string templates from `args`.
 * An exact `"{param}"` template whose argument is `undefined` is omitted cleanly (optional query parameters).
 */
export function interpolateQueryTemplate(
	querySpec: Record<string, string>,
	args: Record<string, unknown>,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, template] of Object.entries(querySpec)) {
		const exact = EXACT_PLACEHOLDER_RE.exec(template);
		if (exact) {
			const paramName = exact[1] ?? "";
			const val = args[paramName];
			if (val === undefined) continue;
			out[key] = formatPrimitiveParam(paramName, val);
			continue;
		}
		out[key] = template.replace(PLACEHOLDER_RE, (_full, paramName: string) => {
			const val = args[paramName];
			if (val === undefined) {
				throw new AppHttpError(`missing required query parameter "${paramName}"`, "bad-input");
			}
			return formatPrimitiveParam(paramName, val);
		});
	}
	return out;
}

/**
 * Recursively interpolate `{param}` placeholders in a JSON body template.
 * When an object property's template is an exact `"{param}"` string:
 *  - if `args[param] === undefined`, the property is omitted;
 *  - otherwise the raw typed value `args[param]` is substituted (preserving arrays, booleans, numbers, objects).
 */
export function interpolateJsonBody(template: unknown, args: Record<string, unknown>): unknown {
	if (typeof template === "string") {
		const exact = EXACT_PLACEHOLDER_RE.exec(template);
		if (exact) {
			const paramName = exact[1] ?? "";
			return args[paramName];
		}
		return template.replace(PLACEHOLDER_RE, (_full, paramName: string) => {
			const val = args[paramName];
			if (val === undefined) {
				throw new AppHttpError(`missing required body parameter "${paramName}"`, "bad-input");
			}
			return formatPrimitiveParam(paramName, val);
		});
	}
	if (Array.isArray(template)) {
		return template
			.map((item) => interpolateJsonBody(item, args))
			.filter((item) => item !== undefined);
	}
	if (template !== null && typeof template === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(template as Record<string, unknown>)) {
			const resolved = interpolateJsonBody(value, args);
			if (resolved !== undefined) out[key] = resolved;
		}
		return out;
	}
	return template;
}

/**
 * Safe dot-path extractor for JSON responses. Supports nested keys (`"data.items"`) and array wildcards
 * (`"items[].title"`). Refuses prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 */
export function pickJsonPath(value: unknown, dotPath: string): unknown {
	const segments = dotPath
		.split(".")
		.map((s) => s.trim())
		.filter((s) => s !== "");
	if (segments.length === 0) return value;

	function walk(current: unknown, idx: number): unknown {
		if (idx >= segments.length || current === null || current === undefined) return current;
		const rawSeg = segments[idx] ?? "";
		const isArrayMap = rawSeg.endsWith("[]");
		const key = isArrayMap ? rawSeg.slice(0, -2) : rawSeg;
		if (BLOCKED_PICK_KEYS.has(key)) {
			throw new AppHttpError(`disallowed response.pick segment "${key}"`, "bad-input");
		}
		if (isArrayMap) {
			const target =
				key === ""
					? current
					: typeof current === "object" && !Array.isArray(current) && Object.hasOwn(current, key)
						? (current as Record<string, unknown>)[key]
						: undefined;
			if (!Array.isArray(target)) return undefined;
			return target.map((item) => walk(item, idx + 1));
		}
		if (typeof current !== "object" || Array.isArray(current) || !Object.hasOwn(current, key)) {
			return undefined;
		}
		return walk((current as Record<string, unknown>)[key], idx + 1);
	}

	return walk(value, 0);
}

/** Wrap external App Pack output in an untrusted-data boundary, escaping any embedded closing tag. */
export function formatUntrustedAppData(
	meta: { app: string; tool: string; status: number },
	body: string,
	maxChars: number = APP_HTTP_DEFAULT_OUTPUT_CHARS,
): string {
	const safe = body.replace(UNTRUSTED_CLOSE_RE, "</untrusted_app_data_escaped>");
	const clipped =
		safe.length > maxChars
			? `${safe.slice(0, maxChars)}\n... [truncated ${safe.length - maxChars} chars]`
			: safe;
	return [
		`<untrusted_app_data app=${JSON.stringify(meta.app)} tool=${JSON.stringify(meta.tool)} status="${meta.status}">`,
		clipped,
		"</untrusted_app_data>",
	].join("\n");
}

/** Wrap external MCP connector text in an untrusted-data boundary, escaping any embedded closing tag. */
export function formatUntrustedMcpData(
	meta: { app: string; tool: string; isError?: boolean },
	body: string,
): string {
	const safe = body.replace(UNTRUSTED_CLOSE_RE, "</untrusted_app_data_escaped>");
	const errAttr = meta.isError ? ' error="true"' : "";
	return [
		`<untrusted_app_data app=${JSON.stringify(meta.app)} tool=${JSON.stringify(meta.tool)}${errAttr}>`,
		safe,
		"</untrusted_app_data>",
	].join("\n");
}

async function readBodyCapped(
	response: Response,
	maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
	const body = response.body;
	if (!body) return { text: "", truncated: false };
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (total + value.byteLength > maxBytes) {
				const keep = Math.max(0, maxBytes - total);
				if (keep > 0) chunks.push(value.subarray(0, keep));
				truncated = true;
				await reader.cancel().catch(() => {});
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), truncated };
}

function redirectOrigin(location: string, origin: string): string {
	try {
		return new URL(location, origin).origin;
	} catch {
		return "an invalid URL";
	}
}

export type ExecuteAppHttpOptions = {
	serverName: string;
	origins: readonly string[];
	auth: AppPackAuth;
	request: AppHttpRequestInput;
	getAuth: () => Promise<ConnectorSecret>;
	getRedactionSecrets: () => Promise<readonly ConnectorSecret[]>;
	allowedMethods?: readonly AppHttpMethod[];
	/** Allow loopback origins (`127.0.0.1`, `::1`, `localhost`) to bypass `guardedRequest`. Defaults to `false` (fail-closed). */
	allowLoopback?: boolean;
	timeoutMs?: number;
	maxBytes?: number;
	fetch?: WebFetchFn;
	resolveDns?: DnsResolver;
};

/**
 * Execute one host-gated HTTP request for an App Pack (shared by Tier 1b `http-declarative` and Tier 2 `http-script`).
 */
export async function executeAppHttpRequest(
	options: ExecuteAppHttpOptions,
): Promise<AppHttpResponse> {
	const { request, origins, auth, serverName } = options;

	// 1. Exact origin allowlist check
	if (!origins.includes(request.origin)) {
		throw new AppHttpError(
			`refused: ${serverName} may only reach ${origins.join(", ")}, not ${request.origin}`,
			"origin",
		);
	}

	// 2. Method allowlist check (used for read-only mode & dry-run enforcement)
	if (options.allowedMethods && !options.allowedMethods.includes(request.method)) {
		throw new AppHttpError(
			`refused: HTTP method ${request.method} is not allowed in read-only mode`,
			"method",
		);
	}

	// 3. Path validation & URL construction (refuse protocol-relative //host or traversal escaping origin)
	if (!request.path.startsWith("/") || request.path.startsWith("//")) {
		throw new AppHttpError(`refused: request path must start with a single "/"`, "bad-input");
	}
	let url: URL;
	try {
		url = new URL(request.path, request.origin);
	} catch {
		throw new AppHttpError(`refused: invalid request path`, "bad-input");
	}
	if (url.origin !== request.origin) {
		throw new AppHttpError(
			`refused: resolved URL origin ${url.origin} does not match ${request.origin}`,
			"origin",
		);
	}
	if (request.query) {
		for (const [k, v] of Object.entries(request.query)) {
			if (v !== undefined) url.searchParams.set(k, String(v));
		}
	}

	// 4. Strip protected headers & prepare clean request headers
	const headers: Record<string, string> = {};
	const authHeaderLower = auth.kind === "apiKey" ? auth.header.toLowerCase() : undefined;
	if (request.headers) {
		for (const [k, v] of Object.entries(request.headers)) {
			const lower = k.toLowerCase();
			if (FORBIDDEN_HEADERS.has(lower) || lower === authHeaderLower) continue;
			headers[k] = v;
		}
	}

	// 5. Read & inject host-side credential per request
	const extraRedactions: ConnectorSecret[] = [];
	if (auth.kind !== "none") {
		const secret = await options.getAuth();
		if (secret.state === "missing") {
			throw new AppHttpError(needsCredentialText(serverName), "needs-credential");
		}
		if (secret.state === "error") {
			throw new AppHttpError(
				`the connector vault could not be read, so nothing was sent: ${secret.detail}`,
				"http",
			);
		}
		extraRedactions.push(secret);
		if (auth.kind === "bearer" || auth.kind === "static-oauth") {
			headers.Authorization = `Bearer ${secret.secret}`;
		} else if (auth.kind === "apiKey") {
			headers[auth.header] = secret.secret;
		} else if (auth.kind === "basic") {
			const encoded = Buffer.from(secret.secret, "utf8").toString("base64");
			headers.Authorization = `Basic ${encoded}`;
			extraRedactions.push({ state: "present", secret: encoded });
		}
	}

	// 6. Encode request body
	let body: string | undefined = request.body;
	if (request.jsonBody !== undefined) {
		body = JSON.stringify(request.jsonBody);
		const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
		if (!hasContentType) headers["Content-Type"] = "application/json";
	}

	const redactAll = async (text: string): Promise<string> => {
		const stored = await options.getRedactionSecrets();
		return redactWithAll(text, [...stored, ...extraRedactions]);
	};

	// 7. Send request (DNS-pinned guardedRequest for public hosts; direct manual-redirect fetch for declared loopback)
	const timeoutMs = Math.min(
		options.timeoutMs ?? APP_HTTP_DEFAULT_TIMEOUT_MS,
		APP_HTTP_DEFAULT_TIMEOUT_MS,
	);
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error(`request timed out after ${timeoutMs}ms`)),
		timeoutMs,
	);
	let response: Response;
	try {
		const host = url.hostname.toLowerCase();
		if (options.allowLoopback === true && LOOPBACK_HOSTS.has(host)) {
			const fn: WebFetchFn = options.fetch ?? ((input, init) => fetch(input, init));
			response = await fn(url.toString(), {
				method: request.method,
				headers,
				...(body !== undefined ? { body } : {}),
				redirect: "manual",
				signal: controller.signal,
			});
		} else {
			const resolveDns: DnsResolver =
				options.resolveDns ?? ((hostname) => lookup(hostname, { all: true }));
			response = await guardedRequest(
				url,
				{
					method: request.method,
					headers,
					...(body !== undefined ? { body } : {}),
					signal: controller.signal,
				},
				{ fetch: options.fetch, resolveDns },
			);
		}
	} catch (error) {
		const msg = scrubAuthText(
			await redactAll(error instanceof Error ? error.message : String(error)),
		);
		if (error instanceof SsrfError) throw new AppHttpError(msg, "ssrf");
		throw new AppHttpError(msg, "http");
	} finally {
		clearTimeout(timer);
	}

	// 8. Never follow redirects (prevents credential forwarding to another host)
	if (response.status >= 300 && response.status < 400) {
		const location = response.headers.get("location");
		await response.body?.cancel().catch(() => {});
		throw new AppHttpError(
			`refused a redirect from ${request.origin}${location ? ` to ${redirectOrigin(location, request.origin)}` : ""}: ${serverName} reaches only its allowed origins`,
			"redirect",
		);
	}

	// 9. Read capped body, redact vault secrets, then scrub auth headers / OTPs / auth links safely
	const maxBytes = Math.min(options.maxBytes ?? APP_HTTP_MAX_BODY_BYTES, APP_HTTP_MAX_BODY_BYTES);
	const raw = await readBodyCapped(response, maxBytes);
	const text = await redactAll(raw.text);
	const rawRespHeaders: Record<string, string> = {};
	for (const [k, v] of response.headers.entries()) {
		rawRespHeaders[k.toLowerCase()] = await redactAll(v);
	}
	const respHeaders = scrubAuthHeaders(rawRespHeaders);

	let json: unknown;
	const ct = respHeaders["content-type"] ?? "";
	const looksJson = ct.includes("json") || /^\s*[[{]/.test(text);
	if (!raw.truncated && looksJson && text.trim() !== "") {
		try {
			json = JSON.parse(text);
		} catch {
			// Leave json undefined if upstream sent malformed JSON.
		}
	}

	let finalText: string;
	if (json !== undefined) {
		const scrubbed = scrubAuthJson(json);
		json = scrubbed.value;
		finalText = scrubbed.changed ? (JSON.stringify(scrubbed.value) ?? text) : text;
	} else {
		finalText = scrubAuthText(text);
	}

	return {
		status: response.status,
		headers: respHeaders,
		text: finalText,
		...(json !== undefined ? { json } : {}),
		truncated: raw.truncated,
	};
}

function declarativeToolDescription(
	tool: HttpDeclarativeToolSpec,
	mode: ConnectorToolMode,
): string {
	if (mode === "read")
		return `${tool.description}\n(Read-only: may need approval in Ask every time mode.)`;
	if (mode === "allow")
		return `${tool.description}\n(Changes things: allowed unless Ask every time mode requires approval.)`;
	if (mode === "review")
		return `${tool.description}\n(Changes things: runs only when an Allow without asking rule matches; otherwise asks with a card.)`;
	return `${tool.description}\n(Changes things: the user approves each call, so it may be blocked with a card.)`;
}

export type BuildDeclarativeAppExtensionOptions = {
	slug: string;
	serverName: string;
	connector: ConnectorRecord;
	pack: LoadedAppPack & { manifest: HttpDeclarativeAppPackManifest };
	appPacks: AppPackStore;
	gateHook: ToolHooks["beforeTool"];
	getAuth: () => Promise<ConnectorSecret>;
	getRedactionSecrets: () => Promise<readonly ConnectorSecret[]>;
	fetch?: WebFetchFn;
	resolveDns?: DnsResolver;
};

/**
 * Build a `pi-durable` `Extension` for an `http-declarative` App Pack, sharing the exact same
 * `beforeTool` gate, per-tool modes, codemode namespace, and `SKILL.md` section as MCP connectors.
 */
export function buildDeclarativeAppExtension(
	options: BuildDeclarativeAppExtensionOptions,
): Extension {
	const { slug, serverName, connector, pack, appPacks } = options;
	const manifest = pack.manifest;

	const namespace: ToolNamespace = {
		name: mcpNamespace(serverName),
		description: `Tools of the ${serverName} app pack.`,
	};

	const tools: ToolRegistration[] = manifest.tools.flatMap((tool) => {
		const mode = connector.tools[tool.name];
		if (mode === undefined || mode === "off") return [];
		const { parameters, callers } = normalizeConnectorToolSchema(tool.inputSchema);
		return [
			defineTool({
				name: connectorToolName(serverName, tool.name),
				description: declarativeToolDescription(tool, mode),
				parameters,
				namespace,
				callers,
				...(mode === "read" && tool.request.method === "GET" ? { replay: "safe" as const } : {}),
				execute: async (rawArgs) => {
					// Fail closed if a custom pack was modified or revoked on disk after load.
					if (pack.source === "custom" && !appPacks.verifyHash(pack.id, pack.hash)) {
						return {
							output: [
								{
									type: "text" as const,
									text: `App pack "${pack.id}" changed on disk and must be re-approved before running.`,
								},
							],
							isError: true,
						};
					}
					// Any tool configured as "read" is strictly restricted to GET/HEAD.
					const allowedMethods: readonly AppHttpMethod[] | undefined =
						mode === "read" ? ["GET", "HEAD"] : undefined;

					const args = (
						rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}
					) as Record<string, unknown>;

					try {
						const resolvedPath = interpolatePathTemplate(tool.request.path, args);
						const resolvedQuery = tool.request.query
							? interpolateQueryTemplate(tool.request.query, args)
							: undefined;
						const resolvedBody =
							tool.request.jsonBody !== undefined
								? interpolateJsonBody(tool.request.jsonBody, args)
								: undefined;

						const res = await executeAppHttpRequest({
							serverName,
							origins: manifest.origins,
							auth: manifest.auth,
							request: {
								method: tool.request.method,
								origin: tool.request.origin,
								path: resolvedPath,
								...(resolvedQuery ? { query: resolvedQuery } : {}),
								...(tool.request.headers ? { headers: tool.request.headers } : {}),
								...(resolvedBody !== undefined ? { jsonBody: resolvedBody } : {}),
							},
							getAuth: options.getAuth,
							getRedactionSecrets: options.getRedactionSecrets,
							allowLoopback: true,
							...(allowedMethods ? { allowedMethods } : {}),
							...(tool.response?.maxBytes !== undefined
								? { maxBytes: tool.response.maxBytes }
								: {}),
							...(options.fetch ? { fetch: options.fetch } : {}),
							...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
						});

						let bodyText = res.text;
						if (tool.response?.pick && res.json !== undefined && res.status < 400) {
							const picked = pickJsonPath(res.json, tool.response.pick);
							bodyText = JSON.stringify(picked, null, 2) ?? "null";
						}
						const secrets = await options.getRedactionSecrets();
						const vaultRedacted = redactWithAll(bodyText, secrets);
						// When `res.json !== undefined`, `executeAppHttpRequest` already scrubbed it via JSON-safe `scrubAuthJson`.
						const redacted = res.json === undefined ? scrubAuthText(vaultRedacted) : vaultRedacted;
						const wrapped = formatUntrustedAppData(
							{ app: pack.id, tool: tool.name, status: res.status },
							redacted,
						);
						return {
							output: [{ type: "text" as const, text: wrapped }],
							isError: res.status >= 400,
						};
					} catch (error) {
						const secrets = await options.getRedactionSecrets();
						const rawMsg = error instanceof Error ? error.message : String(error);
						return {
							output: [
								{ type: "text" as const, text: scrubAuthText(redactWithAll(rawMsg, secrets)) },
							],
							isError: true,
						};
					}
				},
			}),
		];
	});

	const skillText =
		tools.length > 0 && pack.skill
			? `${manifest.label} guide (${pack.skill.description}):\n\n${pack.skill.body}`
			: undefined;

	return defineExtension({
		name: connectorExtensionName(serverName, slug),
		namespace,
		namespaces: [namespace],
		tools,
		hooks: [hook(ToolTask, { beforeTool: options.gateHook })],
		...(skillText !== undefined
			? { sections: [section(`connector-skill-${pack.id}`, () => skillText, { tag: true })] }
			: {}),
	});
}
