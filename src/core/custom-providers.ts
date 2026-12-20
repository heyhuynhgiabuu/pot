// Custom AI providers (OpenAI-compatible & Anthropic-compatible): validation, SSRF metadata/link-local guards,
// atomic 0600 storage (`<stateDir>/custom-providers.json`), live pi-ai `Provider` creation, and DNS-pinned discovery.
// Contracts verified in `node_modules/@earendil-works/pi-ai/dist/models.d.ts:208-263` and `dist/api/lazy.d.ts:23`.

import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import net from "node:net";
import path from "node:path";
import {
	type Api,
	type CredentialStore,
	createProvider,
	lazyApi,
	type Model,
	type Provider,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import {
	CUSTOM_PROVIDER_ID_RE,
	CUSTOM_PROVIDER_MAX,
	CUSTOM_PROVIDER_MAX_MODELS,
	CUSTOM_TOKEN_LIMIT_MAX,
	type CustomProviderApi,
	type CustomProviderConfig,
	type CustomProviderModel,
	DEFAULT_CUSTOM_CONTEXT_WINDOW,
	DEFAULT_CUSTOM_MAX_TOKENS,
	RESERVED_CUSTOM_PROVIDER_IDS,
	slugifyProviderName,
} from "../shared/custom-providers.ts";
import { KEY_MAX_CHARS } from "./subscriptions.ts";

const URL_MAX_CHARS = 2048;
const NAME_MAX_CHARS = 80;
const MODEL_ID_MAX_CHARS = 160;
const DISCOVER_TIMEOUT_MS = 5_000;
const DISCOVER_MAX_BYTES = 256 * 1024;
const DISCOVER_MAX_MODELS = 500;

const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
]);

/** Builtin provider IDs (43 builtins + reserved IDs) that a custom provider may never shadow. */
export const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
	...builtinProviders().map((provider) => provider.id),
	...RESERVED_CUSTOM_PROVIDER_IDS,
]);

/** Validation, conflict, or upstream discovery error with HTTP status code. */
export class CustomProviderError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** Path to `<stateDir>/custom-providers.json` (non-secret definitions; API keys stay in `model-auth.json`). */
export function customProvidersPath(stateDir: string): string {
	return path.join(stateDir, "custom-providers.json");
}

/**
 * Validate and normalize a custom provider endpoint `baseUrl`. Permits loopback (`127.0.0.1`/`::1`), LAN (RFC1918),
 * Tailscale (`100.64.0.0/10`), `.local`, and public hosts while refusing cloud metadata and link-local addresses.
 */
export function validateCustomProviderBaseUrl(raw: unknown): string {
	if (typeof raw !== "string") throw new CustomProviderError(400, '"baseUrl" must be a string');
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > URL_MAX_CHARS || hasControlChars(trimmed)) {
		throw new CustomProviderError(400, '"baseUrl" must be a valid HTTP or HTTPS URL');
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new CustomProviderError(400, '"baseUrl" must be a valid HTTP or HTTPS URL');
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new CustomProviderError(400, '"baseUrl" must use http: or https:');
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new CustomProviderError(400, '"baseUrl" must not include credentials');
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new CustomProviderError(400, '"baseUrl" must not include query parameters or fragments');
	}
	const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
	if (!host) throw new CustomProviderError(400, '"baseUrl" is missing a hostname');
	if (BLOCKED_METADATA_HOSTS.has(host)) {
		throw new CustomProviderError(400, '"baseUrl" points to a blocked metadata host');
	}
	const bareIp = stripIpv6Brackets(host);
	if (net.isIP(bareIp) !== 0 && isBlockedCustomProviderIp(bareIp)) {
		throw new CustomProviderError(400, '"baseUrl" points to a blocked network address');
	}
	const cleanPath = parsed.pathname.replace(/\/+$/, "");
	return `${parsed.origin}${cleanPath}`;
}

/**
 * Return true if `rawIp` targets unspecified (`0.0.0.0/8`, `::`), cloud metadata/link-local (`169.254.0.0/16`,
 * `fe80::/10`, `fd00:ec2::254`), multicast/reserved (`224/4`, `240/4`, `ff00::/8`, `fec0::/10`), or embedded forms.
 */
export function isBlockedCustomProviderIp(rawIp: string): boolean {
	const cleaned = stripIpv6Brackets(rawIp.trim()).split("%")[0] ?? "";
	const v4 = parseIpv4(cleaned);
	if (v4 !== undefined) return isBlockedIpv4(v4);
	const groups = parseIpv6Groups(cleaned);
	if (!groups) return true;

	// All zeros (:: / 0000:.../128), IPv6 loopback (::1), and IPv4-compatible (::a.b.c.d)
	if (groups.slice(0, 6).every((g) => g === 0)) {
		if (groups[6] === 0 && groups[7] === 1) return false; // ::1 loopback is allowed
		const embeddedV4 = ((groups[6] ?? 0) << 16) | (groups[7] ?? 0);
		return embeddedV4 === 0 ? true : isBlockedIpv4(embeddedV4 >>> 0);
	}
	// IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96)
	if (
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		((groups[4] === 0 && groups[5] === 0xffff) || (groups[4] === 0xffff && groups[5] === 0))
	) {
		const embeddedV4 = ((groups[6] ?? 0) << 16) | (groups[7] ?? 0);
		return isBlockedIpv4(embeddedV4 >>> 0);
	}
	// NAT64 well-known prefix (64:ff9b::/96) and local-use NAT64 (64:ff9b:1::/48)
	if (
		groups[0] === 0x0064 &&
		groups[1] === 0xff9b &&
		((groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) || groups[2] === 1)
	) {
		const embeddedV4 = ((groups[6] ?? 0) << 16) | (groups[7] ?? 0);
		return isBlockedIpv4(embeddedV4 >>> 0);
	}
	// 6to4 (2002::/16)
	if (groups[0] === 0x2002) {
		const embeddedV4 = ((groups[1] ?? 0) << 16) | (groups[2] ?? 0);
		if (isBlockedIpv4(embeddedV4 >>> 0)) return true;
	}
	// Teredo (2001:0000::/32): client IPv4 is bitwise-inverted in groups[6..7]
	if (groups[0] === 0x2001 && groups[1] === 0) {
		const embeddedV4 = ((((groups[6] ?? 0) << 16) | (groups[7] ?? 0)) ^ 0xffffffff) >>> 0;
		if (isBlockedIpv4(embeddedV4)) return true;
	}

	const g0 = groups[0] ?? 0;
	// fe80::/10 link-local, fec0::/10 deprecated site-local, ff00::/8 multicast
	if ((g0 & 0xffc0) === 0xfe80) return true;
	if ((g0 & 0xffc0) === 0xfec0) return true;
	if ((g0 & 0xff00) === 0xff00) return true;
	// AWS IPv6 IMDS fd00:ec2::254
	if (
		g0 === 0xfd00 &&
		groups[1] === 0x0ec2 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0 &&
		groups[6] === 0 &&
		groups[7] === 0x0254
	) {
		return true;
	}
	return false;
}

/** Validate and normalize custom provider ID, refusing reserved and builtin provider IDs. */
export function validateCustomProviderId(raw: unknown): string {
	if (typeof raw !== "string")
		throw new CustomProviderError(400, '"id" must be a non-empty string');
	const id = raw.trim().toLowerCase();
	if (!CUSTOM_PROVIDER_ID_RE.test(id)) {
		throw new CustomProviderError(
			400,
			'"id" must start with a letter and use 1-32 lowercase letters, digits, or hyphens',
		);
	}
	if (BUILTIN_PROVIDER_IDS.has(id)) {
		throw new CustomProviderError(400, `"id" conflicts with builtin or reserved provider "${id}"`);
	}
	return id;
}

/** Validate create/update request payload for a custom provider. */
export function validateCustomProviderInput(
	body: Record<string, unknown>,
	options: { fixedId?: string; enforceLimitRelation?: boolean } = {},
): { config: CustomProviderConfig; apiKey?: string; clearKey: boolean } {
	const name = validateRequiredText(body.name, "name", NAME_MAX_CHARS);
	const id = options.fixedId
		? validateCustomProviderId(options.fixedId)
		: validateCustomProviderId(
				typeof body.id === "string" && body.id.trim() !== "" ? body.id : slugifyProviderName(name),
			);
	const api = validateCustomApi(body.api);
	const baseUrl = validateCustomProviderBaseUrl(body.baseUrl);
	const models = validateModelsList(body.models, {
		enforceLimitRelation: options.enforceLimitRelation,
	});
	const { apiKey, clearKey } = validateApiKeyField(body.apiKey, body.clearKey, api);
	return {
		config: { id, name, api, baseUrl, models },
		...(apiKey === undefined ? {} : { apiKey }),
		clearKey,
	};
}

/** File-backed 0600 store of custom provider configurations under `<stateDir>/custom-providers.json`. */
export class CustomProviderStore {
	readonly #file: string;
	readonly #log: (message: string) => void;
	#tail: Promise<unknown> = Promise.resolve();

	constructor(stateDir: string, options: { log?: (message: string) => void } = {}) {
		this.#file = customProvidersPath(stateDir);
		this.#log = options.log ?? ((message) => console.error(message));
	}

	/** Synchronous read of valid saved custom providers (returns `[]` when absent or unreadable). */
	list(): CustomProviderConfig[] {
		return this.#readSafe();
	}

	/** Find one saved custom provider by ID. */
	get(id: string): CustomProviderConfig | undefined {
		return this.#readSafe().find((provider) => provider.id === id);
	}

	/** Insert or update one custom provider atomically (dir 0700, file 0600). */
	upsert(
		config: CustomProviderConfig,
		options: { createOnly?: boolean } = {},
	): Promise<CustomProviderConfig> {
		return this.#exclusive(() => {
			const current = this.#readForWrite();
			const index = current.findIndex((item) => item.id === config.id);
			if (options.createOnly && index !== -1) {
				throw new CustomProviderError(409, `custom provider "${config.id}" already exists`);
			}
			if (index === -1 && current.length >= CUSTOM_PROVIDER_MAX) {
				throw new CustomProviderError(
					400,
					`cannot configure more than ${CUSTOM_PROVIDER_MAX} custom providers`,
				);
			}
			const next =
				index === -1
					? [...current, cloneConfig(config)]
					: current.map((item, i) => (i === index ? cloneConfig(config) : item));
			writePrivateFile(this.#file, `${JSON.stringify({ version: 1, providers: next }, null, 2)}\n`);
			return cloneConfig(config);
		});
	}

	/** Remove a custom provider by ID; returns false when absent. */
	remove(id: string): Promise<boolean> {
		return this.#exclusive(() => {
			const current = this.#readForWrite();
			const next = current.filter((item) => item.id !== id);
			if (next.length === current.length) return false;
			writePrivateFile(this.#file, `${JSON.stringify({ version: 1, providers: next }, null, 2)}\n`);
			return true;
		});
	}

	#exclusive<T>(run: () => T): Promise<T> {
		const result = this.#tail.then(() => run());
		this.#tail = result.catch(() => {});
		return result;
	}

	#readSafe(): CustomProviderConfig[] {
		if (!existsSync(this.#file)) return [];
		try {
			return parseStoredFile(readFileSync(this.#file, "utf8"));
		} catch (error) {
			this.#log(
				`custom-providers: ignoring unreadable config (${error instanceof Error ? error.message : "unknown"})`,
			);
			return [];
		}
	}

	#readForWrite(): CustomProviderConfig[] {
		if (!existsSync(this.#file)) return [];
		return parseStoredFile(readFileSync(this.#file, "utf8"));
	}
}

/** Build a pi-ai `Provider` from a custom provider config and `CredentialStore` (omits `.login` by design). */
export function buildCustomProvider(
	config: CustomProviderConfig,
	credentials: CredentialStore,
): Provider {
	const streams =
		config.api === "anthropic-messages"
			? lazyApi(() => import("@earendil-works/pi-ai/api/anthropic-messages"))
			: lazyApi(() => import("@earendil-works/pi-ai/api/openai-completions"));
	const compat = shouldAttachOpenAICompat(config.api, config.baseUrl)
		? { supportsStore: false, supportsDeveloperRole: false }
		: undefined;
	const models: Model<Api>[] = config.models.map((item) => {
		const contextWindow = item.contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW;
		const maxTokens = Math.min(item.maxTokens ?? DEFAULT_CUSTOM_MAX_TOKENS, contextWindow);
		return {
			id: item.id,
			name: item.name?.trim() || item.id,
			api: config.api,
			provider: config.id,
			baseUrl: config.baseUrl,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: item.reasoning ?? false,
			contextWindow,
			maxTokens,
			...(compat ? { compat } : {}),
		};
	});
	return createProvider<Api>({
		id: config.id,
		name: config.name,
		baseUrl: config.baseUrl,
		auth: {
			apiKey: {
				name: `${config.name} API key`,
				resolve: async () => {
					const stored = await credentials.read(config.id).catch(() => undefined);
					if (stored?.type === "api_key" && stored.key) {
						return { auth: { apiKey: stored.key }, source: "stored credential" };
					}
					// Both pi-ai OpenAI and Anthropic request builders throw if apiKey is "" or undefined.
					return { auth: { apiKey: "no-key" }, source: "custom provider" };
				},
			},
		},
		models,
		api: streams,
	});
}

/** Fetch available models from a validated custom provider endpoint using DNS pinning and no redirects. */
export async function discoverCustomProviderModels(
	input: { api: unknown; baseUrl: unknown; apiKey?: string },
	options: {
		resolveHost?: typeof lookup;
		timeoutMs?: number;
	} = {},
): Promise<CustomProviderModel[]> {
	const api = validateCustomApi(input.api);
	const baseUrl = validateCustomProviderBaseUrl(input.baseUrl);
	const apiKey =
		typeof input.apiKey === "string" && input.apiKey.trim() !== ""
			? input.apiKey.trim()
			: undefined;
	if (apiKey !== undefined && (apiKey.length > KEY_MAX_CHARS || hasControlChars(apiKey))) {
		throw new CustomProviderError(400, "invalid API key format");
	}
	if (api === "anthropic-messages" && apiKey?.includes("sk-ant-oat")) {
		throw new CustomProviderError(
			400,
			'"apiKey" cannot use a Claude OAuth token on a custom provider',
		);
	}
	const targetUrl = new URL(
		api === "anthropic-messages" ? `${baseUrl}/v1/models` : `${baseUrl}/models`,
	);
	const pinned = await resolveAndPinHost(targetUrl.hostname, options.resolveHost ?? lookup);
	const headers: Record<string, string> = { Accept: "application/json" };
	if (apiKey) {
		if (api === "anthropic-messages") {
			headers["x-api-key"] = apiKey;
			headers["anthropic-version"] = "2023-06-01";
		} else {
			headers.Authorization = `Bearer ${apiKey}`;
		}
	}
	const timeoutMs = options.timeoutMs ?? DISCOVER_TIMEOUT_MS;
	const { status, bodyText } = await fetchPinnedJson(targetUrl, pinned, headers, timeoutMs);
	if (status >= 300 && status < 400) {
		throw new CustomProviderError(502, "model discovery refused a redirect from the endpoint");
	}
	if (status === 401 || status === 403) {
		throw new CustomProviderError(502, `endpoint rejected authentication (HTTP ${status})`);
	}
	if (status < 200 || status >= 300) {
		throw new CustomProviderError(502, `endpoint returned HTTP ${status}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		throw new CustomProviderError(502, "endpoint did not return valid JSON");
	}
	return extractDiscoveredModels(parsed);
}

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function stripIpv6Brackets(host: string): string {
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4(ip: string): number | undefined {
	if (net.isIPv4(ip) === false) return undefined;
	const parts = ip.split(".").map((part) => Number(part));
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return undefined;
	}
	const [a = 0, b = 0, c = 0, d = 0] = parts;
	return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

function isBlockedIpv4(ip: number): boolean {
	const first = (ip >>> 24) & 0xff;
	const second = (ip >>> 16) & 0xff;
	if (first === 0) return true; // 0.0.0.0/8
	if (first === 169 && second === 254) return true; // 169.254.0.0/16 metadata & link-local
	if (first >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
	return false;
}

function parseIpv6Groups(ip: string): number[] | undefined {
	if (net.isIPv6(ip) === false) return undefined;
	let working = ip.toLowerCase();
	const lastColon = working.lastIndexOf(":");
	let embeddedV4Groups: [number, number] | undefined;
	if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
		const v4 = parseIpv4(working.slice(lastColon + 1));
		if (v4 === undefined) return undefined;
		embeddedV4Groups = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
		working = `${working.slice(0, lastColon)}:0:0`;
	}
	const halves = working.split("::");
	if (halves.length > 2) return undefined;
	const parsePart = (part: string): number[] | undefined => {
		if (!part) return [];
		const tokens = part.split(":");
		const nums: number[] = [];
		for (const token of tokens) {
			if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
			nums.push(Number.parseInt(token, 16));
		}
		return nums;
	};
	const left = parsePart(halves[0] ?? "");
	const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
	if (!left || !right) return undefined;
	const missing = 8 - (left.length + right.length);
	if (halves.length === 1 && missing !== 0) return undefined;
	if (halves.length === 2 && missing < 1) return undefined;
	const full = [...left, ...Array<number>(missing).fill(0), ...right];
	if (embeddedV4Groups) {
		full[6] = embeddedV4Groups[0];
		full[7] = embeddedV4Groups[1];
	}
	return full.length === 8 ? full : undefined;
}

function validateCustomApi(raw: unknown): CustomProviderApi {
	if (raw === "openai-completions" || raw === "anthropic-messages") return raw;
	throw new CustomProviderError(400, '"api" must be "openai-completions" or "anthropic-messages"');
}

function validateRequiredText(raw: unknown, field: string, maxChars: number): string {
	if (typeof raw !== "string") throw new CustomProviderError(400, `"${field}" must be a string`);
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > maxChars || hasControlChars(trimmed)) {
		throw new CustomProviderError(
			400,
			`"${field}" must be a non-empty string of at most ${maxChars} characters without control characters`,
		);
	}
	return trimmed;
}

function validateOptionalPositiveInt(raw: unknown, field: string): number | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (
		typeof raw !== "number" ||
		!Number.isSafeInteger(raw) ||
		raw <= 0 ||
		raw > CUSTOM_TOKEN_LIMIT_MAX
	) {
		throw new CustomProviderError(400, `"${field}" must be a positive integer`);
	}
	return raw;
}

function validateModelsList(
	raw: unknown,
	options: { enforceLimitRelation?: boolean } = {},
): CustomProviderModel[] {
	const enforceLimitRelation = options.enforceLimitRelation !== false;
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > CUSTOM_PROVIDER_MAX_MODELS) {
		throw new CustomProviderError(
			400,
			`"models" must contain between 1 and ${CUSTOM_PROVIDER_MAX_MODELS} entries`,
		);
	}
	const models: CustomProviderModel[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new CustomProviderError(400, 'each entry in "models" must be an object');
		}
		const obj = entry as Record<string, unknown>;
		const id = validateRequiredText(obj.id, "models[].id", MODEL_ID_MAX_CHARS);
		if (seen.has(id)) {
			throw new CustomProviderError(400, `duplicate model id "${id}"`);
		}
		seen.add(id);
		let name: string | undefined;
		if (obj.name !== undefined) {
			if (typeof obj.name !== "string")
				throw new CustomProviderError(400, '"models[].name" must be a string');
			const trimmed = obj.name.trim();
			if (trimmed) {
				if (trimmed.length > MODEL_ID_MAX_CHARS || hasControlChars(trimmed)) {
					throw new CustomProviderError(
						400,
						`"models[].name" must be at most ${MODEL_ID_MAX_CHARS} characters`,
					);
				}
				name = trimmed;
			}
		}
		if (obj.reasoning !== undefined && typeof obj.reasoning !== "boolean") {
			throw new CustomProviderError(400, '"models[].reasoning" must be a boolean');
		}
		const contextWindow = validateOptionalPositiveInt(obj.contextWindow, "models[].contextWindow");
		const maxTokens = validateOptionalPositiveInt(obj.maxTokens, "models[].maxTokens");
		if (enforceLimitRelation && maxTokens !== undefined) {
			const effectiveContext = contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW;
			if (maxTokens > effectiveContext) {
				throw new CustomProviderError(400, '"models[].maxTokens" cannot exceed context window');
			}
		}
		models.push({
			id,
			...(name ? { name } : {}),
			...(typeof obj.reasoning === "boolean" ? { reasoning: obj.reasoning } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		});
	}
	return models;
}

function validateApiKeyField(
	rawKey: unknown,
	rawClearKey: unknown,
	api: CustomProviderApi,
): { apiKey?: string; clearKey: boolean } {
	if (rawClearKey !== undefined && typeof rawClearKey !== "boolean") {
		throw new CustomProviderError(400, '"clearKey" must be a boolean');
	}
	const clearKey = rawClearKey === true;
	if (rawKey === undefined || rawKey === null) return { clearKey };
	if (typeof rawKey !== "string") throw new CustomProviderError(400, '"apiKey" must be a string');
	const trimmed = rawKey.trim();
	if (!trimmed) {
		return { clearKey };
	}
	if (trimmed.length > KEY_MAX_CHARS || hasControlChars(trimmed)) {
		throw new CustomProviderError(
			400,
			`"apiKey" must be at most ${KEY_MAX_CHARS} characters without control characters`,
		);
	}
	if (api === "anthropic-messages" && trimmed.includes("sk-ant-oat")) {
		throw new CustomProviderError(
			400,
			'"apiKey" cannot use a Claude OAuth token on a custom provider',
		);
	}
	return { apiKey: trimmed, clearKey: false };
}

function parseStoredFile(raw: string): CustomProviderConfig[] {
	const parsed = JSON.parse(raw) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("expected JSON object");
	}
	const obj = parsed as { version?: unknown; providers?: unknown };
	if (obj.version !== 1 || !Array.isArray(obj.providers)) {
		throw new Error("unexpected version or providers array");
	}
	const seen = new Set<string>();
	const valid: CustomProviderConfig[] = [];
	for (const entry of obj.providers) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		try {
			// Legacy stored configs may have maxTokens > default 128K; keep them readable and clamp at runtime.
			const { config } = validateCustomProviderInput(entry as Record<string, unknown>, {
				enforceLimitRelation: false,
			});
			if (seen.has(config.id)) continue;
			seen.add(config.id);
			valid.push(config);
			if (valid.length >= CUSTOM_PROVIDER_MAX) break;
		} catch {
			// Skip malformed individual entries while preserving valid ones.
		}
	}
	return valid;
}

function cloneConfig(config: CustomProviderConfig): CustomProviderConfig {
	return {
		...config,
		models: config.models.map((m) => ({ ...m })),
	};
}

function writePrivateFile(file: string, content: string): void {
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	try {
		writeFileSync(tmp, content, { mode: 0o600 });
		renameSync(tmp, file);
		chmodSync(file, 0o600);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

function shouldAttachOpenAICompat(api: CustomProviderApi, baseUrl: string): boolean {
	if (api !== "openai-completions") return false;
	try {
		return new URL(baseUrl).hostname.toLowerCase() !== "api.openai.com";
	} catch {
		return true;
	}
}

async function resolveAndPinHost(
	rawHost: string,
	resolveHost: typeof lookup,
): Promise<{ address: string; family: 4 | 6 }> {
	const bare = stripIpv6Brackets(rawHost.toLowerCase().replace(/\.+$/, ""));
	const literalFamily = net.isIP(bare);
	if (literalFamily === 4 || literalFamily === 6) {
		if (isBlockedCustomProviderIp(bare)) {
			throw new CustomProviderError(400, "endpoint address is blocked");
		}
		return { address: bare, family: literalFamily };
	}
	let records: { address: string; family: number }[];
	try {
		records = await resolveHost(bare, { all: true });
	} catch {
		throw new CustomProviderError(502, `could not resolve host "${bare}"`);
	}
	if (!records || records.length === 0) {
		throw new CustomProviderError(502, `could not resolve host "${bare}"`);
	}
	for (const rec of records) {
		if (isBlockedCustomProviderIp(rec.address)) {
			throw new CustomProviderError(400, "endpoint resolved to a blocked network address");
		}
	}
	const [first] = records;
	if (!first) {
		throw new CustomProviderError(502, `could not resolve host "${bare}"`);
	}
	return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function fetchPinnedJson(
	targetUrl: URL,
	pinned: { address: string; family: 4 | 6 },
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<{ status: number; bodyText: string }> {
	const isHttps = targetUrl.protocol === "https:";
	const request = isHttps ? httpsRequest : httpRequest;
	return new Promise((resolve, reject) => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs);
		const req = request(
			targetUrl,
			{
				method: "GET",
				headers,
				signal: controller.signal,
				lookup: (_hostname, lookupOptions, callback) => {
					if (lookupOptions.all) {
						callback(null, [{ address: pinned.address, family: pinned.family }]);
					} else {
						callback(null, pinned.address, pinned.family);
					}
				},
				servername:
					isHttps && net.isIP(stripIpv6Brackets(targetUrl.hostname.replace(/\.+$/, ""))) === 0
						? targetUrl.hostname.replace(/\.+$/, "")
						: undefined,
				agent: false,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const chunks: Buffer[] = [];
				let total = 0;
				res.on("data", (chunk: Buffer) => {
					total += chunk.length;
					if (total > DISCOVER_MAX_BYTES) {
						res.destroy();
						clearTimeout(timer);
						reject(new CustomProviderError(502, "model list response exceeded size limit"));
						return;
					}
					chunks.push(chunk);
				});
				res.on("end", () => {
					clearTimeout(timer);
					resolve({ status, bodyText: Buffer.concat(chunks).toString("utf8") });
				});
				res.on("error", () => {
					clearTimeout(timer);
					reject(new CustomProviderError(502, "failed reading response from endpoint"));
				});
			},
		);
		req.on("error", () => {
			clearTimeout(timer);
			if (controller.signal.aborted) {
				reject(new CustomProviderError(504, "model discovery timed out"));
			} else {
				reject(new CustomProviderError(502, "could not connect to endpoint"));
			}
		});
		req.end();
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickPositiveInt(candidates: readonly unknown[]): number | undefined {
	for (const value of candidates) {
		if (
			typeof value === "number" &&
			Number.isSafeInteger(value) &&
			value > 0 &&
			value <= CUSTOM_TOKEN_LIMIT_MAX
		) {
			return value;
		}
	}
	return undefined;
}

function extractDiscoveredModels(parsed: unknown): CustomProviderModel[] {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new CustomProviderError(502, "unexpected model list shape");
	}
	const obj = parsed as { data?: unknown; models?: unknown };
	const rawList = Array.isArray(obj.data)
		? obj.data
		: Array.isArray(obj.models)
			? obj.models
			: undefined;
	if (!rawList) {
		throw new CustomProviderError(502, "endpoint response contained no models list");
	}
	const models: CustomProviderModel[] = [];
	const seen = new Set<string>();
	for (const entry of rawList) {
		if (!isRecord(entry)) continue;
		const rawId =
			typeof entry.id === "string"
				? entry.id
				: typeof entry.model === "string"
					? entry.model
					: typeof entry.name === "string"
						? entry.name
						: "";
		const id = rawId.trim();
		if (!id || id.length > MODEL_ID_MAX_CHARS || hasControlChars(id) || seen.has(id)) continue;
		seen.add(id);
		const rawLabel =
			typeof entry.display_name === "string"
				? entry.display_name.trim()
				: typeof entry.name === "string"
					? entry.name.trim()
					: "";
		const name =
			rawLabel &&
			rawLabel !== id &&
			rawLabel.length <= MODEL_ID_MAX_CHARS &&
			!hasControlChars(rawLabel)
				? rawLabel
				: undefined;
		const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
		const limits = isRecord(entry.limits) ? entry.limits : undefined;
		// Prefer LM Studio's active loaded_context_length over the architecture ceiling.
		const contextWindow = pickPositiveInt([
			entry.loaded_context_length,
			entry.context_length,
			entry.context_window,
			entry.max_model_len,
			entry.max_context_length,
			entry.input_token_limit,
			entry.max_input_tokens,
			topProvider?.context_length,
			limits?.context,
		]);
		const outputCandidates: unknown[] = [
			entry.max_output_tokens,
			entry.max_completion_tokens,
			entry.output_token_limit,
			topProvider?.max_completion_tokens,
			limits?.output,
		];
		// Some OpenAI-compatible proxies put context length in bare max_tokens, so accept it only alongside a context field.
		if (contextWindow !== undefined) outputCandidates.push(entry.max_tokens);
		const rawMaxTokens = pickPositiveInt(outputCandidates);
		const effectiveContext = contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW;
		const maxTokens =
			rawMaxTokens !== undefined && rawMaxTokens <= effectiveContext ? rawMaxTokens : undefined;
		models.push({
			id,
			...(name ? { name } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(maxTokens !== undefined ? { maxTokens } : {}),
		});
		if (models.length >= DISCOVER_MAX_MODELS) break;
	}
	models.sort((a, b) => a.id.localeCompare(b.id));
	return models;
}
