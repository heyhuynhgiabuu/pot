// App Pack Tier 2 `http-script` driver (docs/app-packs-and-extensions-design.md Slice 3).
//
// Runs an owner-approved `handler.js` inside an isolated `@earendil-works/pi-codemode` `CodemodeSandbox`
// (QuickJS WASM inside a Node worker thread):
//  - `node_modules/@earendil-works/pi-codemode/dist/types.d.ts:107-156` (`CodemodeSandboxOptions`:
//    `tools: []`, `globals: [{ name: "http.request" }]`, `memoryLimitBytes: 64 MiB`, `timeoutMs <= 30_000`,
//    and `acquireWorker()` global concurrency cap).
//  - `node_modules/@earendil-works/pi-codemode/dist/runtime/execution.d.ts:45-50` (`execute(code)` runs `code`
//    as an async function body where `return` and top-level `await` work).
//
// Six security controls enforced here + in `app-http.ts`:
//  1. Read-tool write escalation lock: when effective `mode === "read"` (or `dryRun === true`), host
//     `http.request` allows only `GET` and `HEAD` (plus `POST` strictly on exact normalized paths listed in
//     `manifest.allowReadPostPaths`); every other method is hard-blocked before any socket opens.
//  2. Secret exfiltration & header spoofing: delegated to `executeAppHttpRequest` (strips auth/cookie/host/
//     api-key headers, injects Vault credentials on host only, redacts responses & errors with `redactWithAll`).
//  3. Runtime tamper fail-closed: custom packs re-verify `appPacks.verifyHash(pack.id, pack.hash)` on every call.
//  4. DoS & resource isolation: global `AppWorkerPool` (max 4 concurrent workers), 64 MiB QuickJS heap limit,
//     per-call request budget (`limits.maxRequestsPerCall <= 10`), `timeoutMs <= 30_000`, stateless (`store`/`load`
//     shadowed and disabled, `storeWrites` ignored), and `tools: []` (zero access to other pi-bot tools).
//  5. Crash replay safety: `"read"` tools declare `replay: "safe"`; writes keep default `"unsafe"`.
//  6. Untrusted return boundary: output is redacted and wrapped in `<untrusted_app_data ...>`.
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type {
	Extension,
	ToolHooks,
	ToolNamespace,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import {
	APP_PACK_MAX_REQUESTS_PER_CALL,
	APP_PACK_MAX_TIMEOUT_MS,
	type HttpScriptAppPackManifest,
	type HttpScriptToolSpec,
} from "../shared/app-pack-types.ts";
import {
	AppHttpError,
	type AppHttpMethod,
	type AppHttpRequestInput,
	executeAppHttpRequest,
	formatUntrustedAppData,
} from "./app-http.ts";
import type { AppPackStore, LoadedAppPack } from "./app-packs.ts";
import { scrubAuthJson, scrubAuthText } from "./auth-content-scrub.ts";
import { redactWithAll } from "./connector-auth.ts";
import type { ConnectorSecret } from "./connector-vault.ts";
import {
	type ConnectorRecord,
	type ConnectorToolMode,
	connectorExtensionName,
	connectorToolName,
	normalizeConnectorToolSchema,
} from "./connectors-store.ts";
import type { DnsResolver, WebFetchFn } from "./web.ts";

/** Default global cap on concurrent QuickJS workers for Tier 2 App Pack handlers. */
export const APP_SCRIPT_DEFAULT_MAX_WORKERS = 4;
/** QuickJS heap cap per extension invocation (64 MiB). */
export const APP_SCRIPT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** Default outbound HTTP requests allowed per Tier 2 tool call (capped at 10). */
export const APP_SCRIPT_DEFAULT_MAX_REQUESTS = 5;
/** Default total wall-clock timeout per Tier 2 tool call (capped at 30 s). */
export const APP_SCRIPT_DEFAULT_TIMEOUT_MS = 15_000;

const VALID_SCRIPT_METHODS: ReadonlySet<string> = new Set([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
]);

/** Synchronous worker-slot pool shared across all Tier 2 `http-script` packs in one harness. */
export type AppWorkerPool = {
	readonly max: number;
	/** Current number of reserved/running QuickJS workers. */
	inUse(): number;
	/** Reserve a worker slot for `CodemodeSandboxOptions.acquireWorker`; throws synchronously when full. */
	acquireWorker(): () => void;
};

/** Create a global concurrency limiter for Tier 2 `http-script` QuickJS workers. */
export function createAppWorkerPool(
	maxWorkers: number = APP_SCRIPT_DEFAULT_MAX_WORKERS,
): AppWorkerPool {
	let active = 0;
	return {
		max: maxWorkers,
		inUse: () => active,
		acquireWorker() {
			if (active >= maxWorkers) {
				throw new Error(
					`too many app extension scripts running concurrently (max ${maxWorkers}); try again shortly`,
				);
			}
			active += 1;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				active = Math.max(0, active - 1);
			};
		},
	};
}

function parseScriptHttpRequest(raw: unknown): AppHttpRequestInput {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new AppHttpError(
			"http.request expects an object { method, origin, path, ... }",
			"bad-input",
		);
	}
	const obj = raw as Record<string, unknown>;
	const rawMethod = typeof obj.method === "string" ? obj.method.toUpperCase() : "";
	if (!VALID_SCRIPT_METHODS.has(rawMethod)) {
		throw new AppHttpError(
			`http.request method must be one of GET, HEAD, POST, PUT, PATCH, DELETE`,
			"bad-input",
		);
	}
	if (typeof obj.origin !== "string" || obj.origin.trim() === "") {
		throw new AppHttpError("http.request origin must be a non-empty string", "bad-input");
	}
	if (typeof obj.path !== "string" || !obj.path.startsWith("/")) {
		throw new AppHttpError('http.request path must be a string starting with "/"', "bad-input");
	}

	let query: Record<string, string | number | boolean | undefined> | undefined;
	if (obj.query !== undefined) {
		if (typeof obj.query !== "object" || obj.query === null || Array.isArray(obj.query)) {
			throw new AppHttpError("http.request query must be an object", "bad-input");
		}
		query = {};
		for (const [k, v] of Object.entries(obj.query as Record<string, unknown>)) {
			if (v === undefined || v === null) continue;
			if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
				throw new AppHttpError(
					`http.request query.${k} must be a string, number, or boolean`,
					"bad-input",
				);
			}
			query[k] = v;
		}
	}

	let headers: Record<string, string> | undefined;
	if (obj.headers !== undefined) {
		if (typeof obj.headers !== "object" || obj.headers === null || Array.isArray(obj.headers)) {
			throw new AppHttpError("http.request headers must be an object of strings", "bad-input");
		}
		headers = {};
		for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
			if (typeof v !== "string") {
				throw new AppHttpError(`http.request headers.${k} must be a string`, "bad-input");
			}
			headers[k] = v;
		}
	}

	let body: string | undefined;
	if (obj.body !== undefined) {
		if (typeof obj.body !== "string") {
			throw new AppHttpError("http.request body must be a string", "bad-input");
		}
		body = obj.body;
	}

	return {
		method: rawMethod as AppHttpMethod,
		origin: obj.origin.trim(),
		path: obj.path,
		...(query !== undefined ? { query } : {}),
		...(headers !== undefined ? { headers } : {}),
		...(body !== undefined ? { body } : {}),
		...(obj.jsonBody !== undefined ? { jsonBody: obj.jsonBody } : {}),
	};
}

function isAllowedReadPost(
	req: AppHttpRequestInput,
	allowReadPostPaths: readonly string[] | undefined,
): boolean {
	if (!allowReadPostPaths || allowReadPostPaths.length === 0) return false;
	if (!req.path.startsWith("/") || req.path.startsWith("//")) return false;
	let parsed: URL;
	try {
		parsed = new URL(req.path, req.origin);
	} catch {
		return false;
	}
	if (parsed.origin !== req.origin) return false;
	// Compare normalized pathname so `/graphql/../admin` resolves to `/admin` and is rejected.
	return allowReadPostPaths.includes(parsed.pathname);
}

export type RunAppScriptOptions = {
	pack: LoadedAppPack & { manifest: HttpScriptAppPackManifest };
	serverName: string;
	toolName: string;
	args: Record<string, unknown>;
	mode: ConnectorToolMode;
	appPacks: AppPackStore;
	getAuth: () => Promise<ConnectorSecret>;
	getRedactionSecrets: () => Promise<readonly ConnectorSecret[]>;
	workerPool: AppWorkerPool;
	/** When true (e.g. Slice 4 live dry-run), skips disk pin check and locks HTTP to read-only. */
	dryRun?: boolean;
	fetch?: WebFetchFn;
	resolveDns?: DnsResolver;
};

export type RunAppScriptResult =
	| { ok: true; text: string; requestCount: number }
	| { ok: false; error: string; requestCount: number };

/**
 * Execute one Tier 2 `http-script` tool invocation inside an isolated QuickJS worker thread.
 */
export async function runAppScriptTool(options: RunAppScriptOptions): Promise<RunAppScriptResult> {
	const { pack, serverName, toolName, args, mode, appPacks, workerPool } = options;
	const manifest = pack.manifest;

	// 1. Runtime integrity check (fail closed on disk tamper or revocation)
	if (pack.source === "custom" && !options.dryRun && !appPacks.verifyHash(pack.id, pack.hash)) {
		return {
			ok: false,
			error: `App pack "${pack.id}" changed on disk and must be re-approved before running.`,
			requestCount: 0,
		};
	}

	if (pack.handlerCode === undefined) {
		return {
			ok: false,
			error: `App pack "${pack.id}" is missing handler.js.`,
			requestCount: 0,
		};
	}

	const maxRequests = Math.min(
		manifest.limits?.maxRequestsPerCall ?? APP_SCRIPT_DEFAULT_MAX_REQUESTS,
		APP_PACK_MAX_REQUESTS_PER_CALL,
	);
	const timeoutMs = Math.min(
		manifest.limits?.timeoutMs ?? APP_SCRIPT_DEFAULT_TIMEOUT_MS,
		APP_PACK_MAX_TIMEOUT_MS,
	);
	const readOnlyLock = mode === "read" || options.dryRun === true;

	let requestCount = 0;
	let workerExited: Promise<void> | undefined;

	const sandbox = new CodemodeSandbox({
		tools: [],
		memoryLimitBytes: APP_SCRIPT_MEMORY_LIMIT_BYTES,
		timeoutMs,
		acquireWorker: () => workerPool.acquireWorker(),
		onWorkerStarted: (exited) => {
			workerExited = exited;
		},
		globals: [
			{
				name: "http.request",
				execute: async (rawReq) => {
					requestCount += 1;
					if (requestCount > maxRequests) {
						throw new AppHttpError(
							`request budget exceeded (max ${maxRequests} requests per tool call)`,
							"http",
						);
					}
					const req = parseScriptHttpRequest(rawReq);
					let allowedMethods: readonly AppHttpMethod[] | undefined;
					if (readOnlyLock) {
						if (
							!options.dryRun &&
							req.method === "POST" &&
							isAllowedReadPost(req, manifest.allowReadPostPaths)
						) {
							allowedMethods = ["GET", "HEAD", "POST"];
						} else {
							allowedMethods = ["GET", "HEAD"];
						}
					}
					const res = await executeAppHttpRequest({
						serverName,
						origins: manifest.origins,
						auth: manifest.auth,
						request: req,
						getAuth: options.getAuth,
						getRedactionSecrets: options.getRedactionSecrets,
						allowLoopback: !options.dryRun,
						...(allowedMethods ? { allowedMethods } : {}),
						...(options.fetch ? { fetch: options.fetch } : {}),
						...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
					});
					return {
						status: res.status,
						headers: res.headers,
						text: res.text,
						...(res.json !== undefined ? { json: res.json } : {}),
						truncated: res.truncated,
					};
				},
			},
		],
	});

	const wrappedCode = [
		`const CALL = Object.freeze(${JSON.stringify({ tool: toolName, args })});`,
		`const store = () => { throw new Error("store is disabled in app pack handlers"); };`,
		`const load = () => { throw new Error("load is disabled in app pack handlers"); };`,
		`return await (async () => {`,
		pack.handlerCode,
		`})();`,
	].join("\n");

	try {
		const result = await sandbox.execute(wrappedCode, { timeoutMs });
		const secrets = await options.getRedactionSecrets();
		if (!result.ok) {
			const msg = result.error.message || `app pack script failed (${result.error.kind})`;
			return {
				ok: false,
				error: scrubAuthText(redactWithAll(msg, secrets)),
				requestCount,
			};
		}
		let serialized: string;
		let isStructuredJson = false;
		if (result.value !== undefined) {
			if (typeof result.value === "string") {
				serialized = result.value;
			} else {
				isStructuredJson = true;
				const scrubbedValue = scrubAuthJson(result.value).value;
				serialized = JSON.stringify(scrubbedValue, null, 2) ?? "null";
			}
		} else {
			serialized = result.output
				.filter(
					(item): item is { type: "text"; text: string; console?: true } => item.type === "text",
				)
				.map((item) => item.text)
				.join("\n");
		}
		const vaultRedacted = redactWithAll(serialized, secrets);
		return {
			ok: true,
			text: isStructuredJson ? vaultRedacted : scrubAuthText(vaultRedacted),
			requestCount,
		};
	} catch (error) {
		const secrets = await options.getRedactionSecrets();
		const msg = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			error: scrubAuthText(redactWithAll(msg, secrets)),
			requestCount,
		};
	} finally {
		await sandbox.close().catch(() => {});
		if (workerExited) await workerExited.catch(() => {});
	}
}

function scriptToolDescription(tool: HttpScriptToolSpec, mode: ConnectorToolMode): string {
	if (mode === "read")
		return `${tool.description}\n(Read-only: may need approval in Ask every time mode.)`;
	if (mode === "allow")
		return `${tool.description}\n(Changes things: allowed unless Ask every time mode requires approval.)`;
	if (mode === "review")
		return `${tool.description}\n(Changes things: runs only when an Allow without asking rule matches; otherwise asks with a card.)`;
	return `${tool.description}\n(Changes things: the user approves each call, so it may be blocked with a card.)`;
}

export type BuildScriptAppExtensionOptions = {
	slug: string;
	serverName: string;
	connector: ConnectorRecord;
	pack: LoadedAppPack & { manifest: HttpScriptAppPackManifest };
	appPacks: AppPackStore;
	workerPool: AppWorkerPool;
	gateHook: ToolHooks["beforeTool"];
	getAuth: () => Promise<ConnectorSecret>;
	getRedactionSecrets: () => Promise<readonly ConnectorSecret[]>;
	fetch?: WebFetchFn;
	resolveDns?: DnsResolver;
};

/**
 * Build a `pi-durable` `Extension` for a Tier 2 `http-script` App Pack, sharing the exact same
 * `beforeTool` gate, per-tool modes, codemode namespace, and `SKILL.md` section as MCP and declarative packs.
 */
export function buildScriptAppExtension(options: BuildScriptAppExtensionOptions): Extension {
	const { slug, serverName, connector, pack, appPacks, workerPool } = options;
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
				description: scriptToolDescription(tool, mode),
				parameters,
				namespace,
				callers,
				...(mode === "read" ? { replay: "safe" as const } : {}),
				execute: async (rawArgs) => {
					const args = (
						rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}
					) as Record<string, unknown>;
					const res = await runAppScriptTool({
						pack,
						serverName,
						toolName: tool.name,
						args,
						mode,
						appPacks,
						getAuth: options.getAuth,
						getRedactionSecrets: options.getRedactionSecrets,
						workerPool,
						...(options.fetch ? { fetch: options.fetch } : {}),
						...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
					});
					if (!res.ok) {
						return {
							output: [{ type: "text" as const, text: res.error }],
							isError: true,
						};
					}
					const wrapped = formatUntrustedAppData(
						{ app: pack.id, tool: tool.name, status: 200 },
						res.text,
					);
					return {
						output: [{ type: "text" as const, text: wrapped }],
						isError: false,
					};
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
