// Read-only importer for pi coding-agent auth.json (~/.pi/agent/auth.json).
// Per node_modules/@earendil-works/pi-ai/dist/auth/types.d.ts:15-32,45-46,65:
//   - Only literal `type: "api_key"` credentials are importable.
//   - `type: "oauth"` credentials use rotating refresh tokens and are NEVER copied (copying would sign out pi CLI).
//   - `!command` shell keys and uppercase ENV_VAR references are never executed or copied.
//   - Source file is strictly read-only; no credential value is ever returned or logged.
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApiKeyCredential, CredentialStore, Models } from "@earendil-works/pi-ai";

/** Hard ceiling on source auth.json size (256 KiB) to avoid reading arbitrary large files. */
export const PI_AUTH_MAX_BYTES = 256 * 1024;

/** Maximum number of provider IDs accepted in a single import request. */
export const PI_AUTH_MAX_IMPORT_IDS = 64;

const DEFAULT_MAX_KEY_CHARS = 4096;
const ENV_REF_PATTERN = /^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$/;

/** Classification of one entry found in ~/.pi/agent/auth.json. */
export type PiAuthImportStatus =
	| "ready"
	| "already_connected"
	| "oauth_signin_required"
	| "skipped_dynamic"
	| "unsupported"
	| "invalid";

/** Broad credential kind reported in preview metadata (never contains secret values). */
export type PiAuthImportKind = "api_key" | "oauth" | "unknown";

/** Non-secret metadata for one provider entry discovered in pi CLI auth.json. */
export type PiAuthImportItem = {
	providerId: string;
	providerLabel: string;
	kind: PiAuthImportKind;
	status: PiAuthImportStatus;
};

/** Read-only preview returned by GET /api/settings/subscriptions/import-pi. */
export type PiAuthImportPreview = {
	found: boolean;
	items: PiAuthImportItem[];
	error?: string;
};

/** Outcome of POST /api/settings/subscriptions/import-pi (non-secret provider IDs only). */
export type PiAuthImportResult = {
	imported: string[];
	skipped: { providerId: string; reason: string }[];
};

type SourceReadResult =
	| { kind: "missing" }
	| { kind: "error"; message: string }
	| { kind: "ok"; data: Record<string, unknown> };

type ParsedApiKey =
	| { kind: "ok"; credential: ApiKeyCredential }
	| { kind: "skipped_dynamic" }
	| { kind: "invalid" };

const STATUS_ORDER: Record<PiAuthImportStatus, number> = {
	ready: 0,
	oauth_signin_required: 1,
	already_connected: 2,
	skipped_dynamic: 3,
	unsupported: 4,
	invalid: 5,
};

/** Default pi coding-agent auth.json path (~/.pi/agent/auth.json), independent of PI_BOT_AUTH. */
export function defaultPiAuthPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "auth.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function isDynamicValue(value: string): boolean {
	return value.startsWith("!") || ENV_REF_PATTERN.test(value);
}

function readPiAuthSource(filePath: string): SourceReadResult {
	if (!existsSync(filePath)) return { kind: "missing" };
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(filePath);
	} catch {
		return { kind: "error", message: "Could not read ~/.pi/agent/auth.json." };
	}
	if (!stats.isFile()) {
		return { kind: "error", message: "~/.pi/agent/auth.json is not a regular file." };
	}
	if (stats.size > PI_AUTH_MAX_BYTES) {
		return { kind: "error", message: "~/.pi/agent/auth.json is too large to import." };
	}
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return { kind: "error", message: "Could not read ~/.pi/agent/auth.json." };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "error", message: "~/.pi/agent/auth.json is not valid JSON." };
	}
	if (!isPlainObject(parsed)) {
		return { kind: "error", message: "~/.pi/agent/auth.json must contain a JSON object." };
	}
	return { kind: "ok", data: parsed };
}

function parseImportableApiKey(entry: Record<string, unknown>, maxKeyChars: number): ParsedApiKey {
	let key: string | undefined;
	if (entry.key !== undefined) {
		if (typeof entry.key !== "string") return { kind: "invalid" };
		const trimmed = entry.key.trim();
		if (trimmed === "" || trimmed.length > maxKeyChars || hasControlChars(trimmed)) {
			return { kind: "invalid" };
		}
		if (isDynamicValue(trimmed)) return { kind: "skipped_dynamic" };
		key = trimmed;
	}

	let env: Record<string, string> | undefined;
	if (entry.env !== undefined) {
		if (!isPlainObject(entry.env)) return { kind: "invalid" };
		const cleaned: Record<string, string> = {};
		for (const [envKey, envVal] of Object.entries(entry.env)) {
			if (envKey.trim() === "" || typeof envVal !== "string") return { kind: "invalid" };
			const trimmed = envVal.trim();
			if (trimmed === "" || trimmed.length > maxKeyChars || hasControlChars(trimmed)) {
				return { kind: "invalid" };
			}
			if (isDynamicValue(trimmed)) return { kind: "skipped_dynamic" };
			cleaned[envKey] = trimmed;
		}
		if (Object.keys(cleaned).length > 0) env = cleaned;
	}

	if (key === undefined && env === undefined) return { kind: "invalid" };
	return {
		kind: "ok",
		credential: {
			type: "api_key",
			...(key !== undefined ? { key } : {}),
			...(env !== undefined ? { env } : {}),
		},
	};
}

function entryKind(entry: unknown): PiAuthImportKind {
	if (!isPlainObject(entry)) return "unknown";
	if (entry.type === "api_key") return "api_key";
	if (entry.type === "oauth") return "oauth";
	return "unknown";
}

function classifyEntry(
	providerId: string,
	rawEntry: unknown,
	models: Pick<Models, "getProvider">,
	savedIds: ReadonlySet<string>,
	maxKeyChars: number,
): { item: PiAuthImportItem; credential?: ApiKeyCredential } {
	const kind = entryKind(rawEntry);
	const provider = models.getProvider(providerId);
	const providerLabel = provider?.name || providerId;

	if (!provider) {
		return { item: { providerId, providerLabel, kind, status: "unsupported" } };
	}
	if (savedIds.has(providerId)) {
		return { item: { providerId, providerLabel, kind, status: "already_connected" } };
	}
	if (!isPlainObject(rawEntry)) {
		return { item: { providerId, providerLabel, kind, status: "invalid" } };
	}
	if (rawEntry.type === "oauth") {
		return { item: { providerId, providerLabel, kind, status: "oauth_signin_required" } };
	}
	if (rawEntry.type === "api_key") {
		if (!provider.auth.apiKey) {
			return { item: { providerId, providerLabel, kind, status: "unsupported" } };
		}
		const parsed = parseImportableApiKey(rawEntry, maxKeyChars);
		if (parsed.kind === "ok") {
			return {
				item: { providerId, providerLabel, kind, status: "ready" },
				credential: parsed.credential,
			};
		}
		return { item: { providerId, providerLabel, kind, status: parsed.kind } };
	}
	return { item: { providerId, providerLabel, kind, status: "invalid" } };
}

/** Preview providers found in `filePath` (read-only); never returns secret values. */
export async function previewPiAuthFile(options: {
	filePath: string;
	models: Pick<Models, "getProvider">;
	credentials: CredentialStore;
	maxKeyChars?: number;
}): Promise<PiAuthImportPreview> {
	const source = readPiAuthSource(options.filePath);
	if (source.kind === "missing") return { found: false, items: [] };
	if (source.kind === "error") return { found: true, items: [], error: source.message };

	const stored = await Promise.resolve()
		.then(() => options.credentials.list())
		.catch(() => []);
	const savedIds = new Set(stored.map((entry) => entry.providerId));
	const maxKeyChars = options.maxKeyChars ?? DEFAULT_MAX_KEY_CHARS;

	const items = Object.entries(source.data).map(
		([providerId, rawEntry]) =>
			classifyEntry(providerId, rawEntry, options.models, savedIds, maxKeyChars).item,
	);
	items.sort(
		(a, b) =>
			STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
			a.providerLabel.localeCompare(b.providerLabel),
	);
	return { found: true, items };
}

/** Extract validated literal `api_key` credentials for `providerIds` from `filePath` (read-only). */
export function extractImportablePiAuthEntries(options: {
	filePath: string;
	providerIds: readonly string[];
	models: Pick<Models, "getProvider">;
	savedIds: ReadonlySet<string>;
	maxKeyChars?: number;
}):
	| { ok: false; error: string }
	| {
			ok: true;
			entries: Map<string, ApiKeyCredential>;
			skipped: { providerId: string; reason: string }[];
	  } {
	const source = readPiAuthSource(options.filePath);
	if (source.kind === "missing") {
		return { ok: false, error: "No pi CLI credentials file found at ~/.pi/agent/auth.json." };
	}
	if (source.kind === "error") return { ok: false, error: source.message };

	const maxKeyChars = options.maxKeyChars ?? DEFAULT_MAX_KEY_CHARS;
	const entries = new Map<string, ApiKeyCredential>();
	const skipped: { providerId: string; reason: string }[] = [];

	for (const providerId of options.providerIds) {
		if (!Object.hasOwn(source.data, providerId)) {
			skipped.push({ providerId, reason: "not_found" });
			continue;
		}
		const classified = classifyEntry(
			providerId,
			source.data[providerId],
			options.models,
			options.savedIds,
			maxKeyChars,
		);
		if (classified.item.status === "ready" && classified.credential) {
			entries.set(providerId, classified.credential);
		} else {
			skipped.push({ providerId, reason: classified.item.status });
		}
	}
	return { ok: true, entries, skipped };
}
