// Passive provider rate-limit header capture and durable state (docs/pot-ui-redesign.md §6, Slice 3).
// Observes HTTP status and headers via StreamOptions.onResponse (node_modules/@earendil-works/pi-ai/dist/types.d.ts:75,115).
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Api, Model, Models, ProviderResponse } from "@earendil-works/pi-ai";

/** Closed set of normalized rate-limit window labels surfaced to the UI. */
export type QuotaWindowLabel = "5h" | "weekly" | "requests" | "tokens";

/** Closed vocabulary for provider rate-limit status values. */
export type QuotaStatus = "allowed" | "allowed_warning" | "rejected" | "throttled";

/** One normalized rate-limit window captured passively from response headers. */
export type QuotaWindow = {
	label: QuotaWindowLabel;
	usedPercent: number;
	resetAt?: number;
	observedAt: number;
	status?: QuotaStatus;
};

/** Compact, secret-free rate-limit snapshot for one model provider. */
export type ProviderQuotaSnapshot = {
	provider: string;
	observedAt: number;
	status?: QuotaStatus;
	windows: QuotaWindow[];
};

/** Passive response-header observer and durable per-provider quota snapshot store. */
export type ProviderQuota = {
	/** Parse passive rate-limit headers from one provider response and persist any recognized windows. */
	observeResponse(response: ProviderResponse, model: Pick<Model<Api>, "provider">): Promise<void>;
	/** Latest durable snapshot for `provider`, or undefined when none has been observed. */
	snapshot(provider: string): ProviderQuotaSnapshot | undefined;
	/** Read-only view of all stored provider snapshots. */
	all(): Readonly<Record<string, ProviderQuotaSnapshot>>;
	/** Wait for any queued disk persistence to finish (tests and clean shutdown). */
	idle(): Promise<void>;
};

const WINDOW_ORDER: readonly QuotaWindowLabel[] = ["5h", "weekly", "requests", "tokens"];
const ALLOWED_STATUSES = new Set<QuotaStatus>([
	"allowed",
	"allowed_warning",
	"rejected",
	"throttled",
]);
const ALLOWED_LABELS = new Set<QuotaWindowLabel>(WINDOW_ORDER);
const MAX_PROVIDERS = 64;

let tempSeq = 0;

/** Clamp a finite number into `[0, 100]` rounded to one decimal place. */
function clampPercent(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const clamped = Math.min(100, Math.max(0, value));
	return Math.round(clamped * 10) / 10;
}

/** Parse a finite numeric string; returns undefined for NaN/Infinity/empty. */
function parseFiniteNumber(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const value = Number(trimmed);
	return Number.isFinite(value) ? value : undefined;
}

/** Parse utilization (`0..1` float or `N%` string) into a `0..100` percentage. */
function parseUtilizationPercent(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (trimmed.endsWith("%")) {
		const num = parseFiniteNumber(trimmed.slice(0, -1));
		return num === undefined ? undefined : clampPercent(num);
	}
	const num = parseFiniteNumber(trimmed);
	if (num === undefined || num < 0) return undefined;
	return clampPercent(num * 100);
}

/** Parse a duration string like `1h20m`, `45s`, or `500ms` into milliseconds. */
function parseDurationMs(raw: string): number | undefined {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;
	const pattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
	let total = 0;
	let matchedLength = 0;
	for (const match of trimmed.matchAll(pattern)) {
		const value = Number(match[1]);
		if (!Number.isFinite(value) || value < 0) return undefined;
		matchedLength += match[0].length;
		const unit = match[2];
		if (unit === "ms") total += value;
		else if (unit === "s") total += value * 1000;
		else if (unit === "m") total += value * 60_000;
		else if (unit === "h") total += value * 3_600_000;
	}
	if (matchedLength === 0 || matchedLength !== trimmed.length) return undefined;
	return Math.round(total);
}

/** Parse an epoch-seconds, epoch-ms, duration, or ISO-8601 reset header into epoch ms. */
function parseResetAt(raw: string | undefined, observedAt: number): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const num = parseFiniteNumber(trimmed);
	if (num !== undefined && num > 0) {
		return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
	}
	const durationMs = parseDurationMs(trimmed);
	if (durationMs !== undefined) return observedAt + durationMs;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parse a relative reset-seconds header (`x-codex-*-reset-after-seconds`) into epoch ms. */
function parseResetAfterSeconds(raw: string | undefined, observedAt: number): number | undefined {
	const seconds = parseFiniteNumber(raw);
	if (seconds === undefined || seconds < 0) return undefined;
	return observedAt + Math.round(seconds * 1000);
}

function parseStatus(raw: string | undefined): QuotaStatus | undefined {
	if (raw === undefined) return undefined;
	const normalized = raw.trim().toLowerCase() as QuotaStatus;
	return ALLOWED_STATUSES.has(normalized) ? normalized : undefined;
}

function sanitizeProvider(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 100) return undefined;
	for (let i = 0; i < trimmed.length; i++) {
		const code = trimmed.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return trimmed;
}

/** Extract closed, secret-free quota windows from passive HTTP response headers. */
export function parseQuotaHeaders(
	headers: Record<string, string>,
	observedAt: number,
): { status?: QuotaStatus; windows: QuotaWindow[] } | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	const lower = new Map<string, string>();
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string") lower.set(key.toLowerCase(), value);
	}
	const status = parseStatus(lower.get("anthropic-ratelimit-unified-status"));
	const byLabel = new Map<QuotaWindowLabel, QuotaWindow>();

	const put = (window: QuotaWindow) => {
		byLabel.set(window.label, {
			...window,
			...(status && !window.status ? { status } : {}),
		});
	};

	// 1. Anthropic unified subscription headers (5h and 7d).
	const a5h = parseUtilizationPercent(lower.get("anthropic-ratelimit-unified-5h-utilization"));
	if (a5h !== undefined) {
		const resetAt = parseResetAt(lower.get("anthropic-ratelimit-unified-5h-reset"), observedAt);
		put({
			label: "5h",
			usedPercent: a5h,
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}
	const a7d = parseUtilizationPercent(lower.get("anthropic-ratelimit-unified-7d-utilization"));
	if (a7d !== undefined) {
		const resetAt = parseResetAt(lower.get("anthropic-ratelimit-unified-7d-reset"), observedAt);
		put({
			label: "weekly",
			usedPercent: a7d,
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	// 2. OpenAI / Codex subscription headers (primary and secondary windows).
	const codexPrimary = parseFiniteNumber(lower.get("x-codex-primary-used-percent"));
	if (codexPrimary !== undefined && codexPrimary >= 0) {
		const minutes = parseFiniteNumber(lower.get("x-codex-primary-window-minutes"));
		const label: QuotaWindowLabel = minutes !== undefined && minutes >= 1440 ? "weekly" : "5h";
		const resetAt =
			parseResetAt(lower.get("x-codex-primary-reset-at"), observedAt) ??
			parseResetAfterSeconds(lower.get("x-codex-primary-reset-after-seconds"), observedAt);
		put({
			label,
			usedPercent: clampPercent(codexPrimary),
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}
	const codexSecondary = parseFiniteNumber(lower.get("x-codex-secondary-used-percent"));
	if (codexSecondary !== undefined && codexSecondary >= 0) {
		const minutes = parseFiniteNumber(lower.get("x-codex-secondary-window-minutes"));
		const label: QuotaWindowLabel = minutes !== undefined && minutes <= 600 ? "5h" : "weekly";
		const resetAt =
			parseResetAt(lower.get("x-codex-secondary-reset-at"), observedAt) ??
			parseResetAfterSeconds(lower.get("x-codex-secondary-reset-after-seconds"), observedAt);
		put({
			label,
			usedPercent: clampPercent(codexSecondary),
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	// 3. Generic / API rate-limit headers (requests and tokens).
	const reqLimit = parseFiniteNumber(
		lower.get("x-ratelimit-limit-requests") ?? lower.get("anthropic-ratelimit-requests-limit"),
	);
	const reqRemaining = parseFiniteNumber(
		lower.get("x-ratelimit-remaining-requests") ??
			lower.get("anthropic-ratelimit-requests-remaining"),
	);
	if (reqLimit !== undefined && reqLimit > 0 && reqRemaining !== undefined) {
		const resetAt = parseResetAt(
			lower.get("x-ratelimit-reset-requests") ?? lower.get("anthropic-ratelimit-requests-reset"),
			observedAt,
		);
		put({
			label: "requests",
			usedPercent: clampPercent(((reqLimit - reqRemaining) / reqLimit) * 100),
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	const tokLimit = parseFiniteNumber(
		lower.get("x-ratelimit-limit-tokens") ?? lower.get("anthropic-ratelimit-tokens-limit"),
	);
	const tokRemaining = parseFiniteNumber(
		lower.get("x-ratelimit-remaining-tokens") ?? lower.get("anthropic-ratelimit-tokens-remaining"),
	);
	if (tokLimit !== undefined && tokLimit > 0 && tokRemaining !== undefined) {
		const resetAt = parseResetAt(
			lower.get("x-ratelimit-reset-tokens") ?? lower.get("anthropic-ratelimit-tokens-reset"),
			observedAt,
		);
		put({
			label: "tokens",
			usedPercent: clampPercent(((tokLimit - tokRemaining) / tokLimit) * 100),
			observedAt,
			...(resetAt !== undefined ? { resetAt } : {}),
		});
	}

	const windows = WINDOW_ORDER.flatMap((label) => {
		const item = byLabel.get(label);
		return item ? [item] : [];
	});
	if (windows.length === 0 && status === undefined) return undefined;
	return { ...(status ? { status } : {}), windows };
}

function validateSnapshot(raw: unknown): ProviderQuotaSnapshot | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const provider = sanitizeProvider(obj.provider);
	const observedAt =
		typeof obj.observedAt === "number" && Number.isFinite(obj.observedAt) && obj.observedAt >= 0
			? obj.observedAt
			: undefined;
	if (!provider || observedAt === undefined || !Array.isArray(obj.windows)) return undefined;
	const status = typeof obj.status === "string" ? parseStatus(obj.status) : undefined;
	const byLabel = new Map<QuotaWindowLabel, QuotaWindow>();
	for (const entry of obj.windows) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const w = entry as Record<string, unknown>;
		if (typeof w.label !== "string" || !ALLOWED_LABELS.has(w.label as QuotaWindowLabel)) continue;
		if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) continue;
		if (typeof w.observedAt !== "number" || !Number.isFinite(w.observedAt) || w.observedAt < 0)
			continue;
		const wReset =
			typeof w.resetAt === "number" && Number.isFinite(w.resetAt) && w.resetAt > 0
				? w.resetAt
				: undefined;
		const wStatus = typeof w.status === "string" ? parseStatus(w.status) : undefined;
		const label = w.label as QuotaWindowLabel;
		byLabel.set(label, {
			label,
			usedPercent: clampPercent(w.usedPercent),
			observedAt: w.observedAt,
			...(wReset !== undefined ? { resetAt: wReset } : {}),
			...(wStatus ? { status: wStatus } : {}),
		});
	}
	const windows = WINDOW_ORDER.flatMap((label) => {
		const item = byLabel.get(label);
		return item ? [item] : [];
	});
	if (windows.length === 0 && status === undefined) return undefined;
	return { provider, observedAt, ...(status ? { status } : {}), windows };
}

function readQuotaFile(file: string): Map<string, ProviderQuotaSnapshot> {
	const out = new Map<string, ProviderQuotaSnapshot>();
	if (!existsSync(file)) return out;
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
		for (const [key, value] of Object.entries(parsed)) {
			if (out.size >= MAX_PROVIDERS) break;
			const snap = validateSnapshot(value);
			if (snap && snap.provider === key) out.set(snap.provider, snap);
		}
	} catch {
		// Ignore corrupted quota cache on startup; fresh responses rebuild it.
	}
	return out;
}

function writePrivateFile(file: string, content: string): void {
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}-${tempSeq++}`;
	try {
		writeFileSync(tmp, content, { mode: 0o600 });
		renameSync(tmp, file);
		chmodSync(file, 0o600);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

/** Create a durable, passive provider-quota store backed by `<stateDir>/provider-quota.json` (mode `0600`). */
export function createProviderQuota(options: {
	stateDir: string;
	now?: () => number;
}): ProviderQuota {
	const file = path.join(options.stateDir, "provider-quota.json");
	const now = options.now ?? Date.now;
	const snapshots = readQuotaFile(file);
	let writeChain: Promise<void> = Promise.resolve();

	const persist = (): Promise<void> => {
		const payload: Record<string, ProviderQuotaSnapshot> = {};
		for (const [provider, snap] of snapshots) payload[provider] = snap;
		const json = `${JSON.stringify(payload, null, 2)}\n`;
		writeChain = writeChain
			.catch(() => {})
			.then(() => {
				writePrivateFile(file, json);
			})
			.catch(() => {
				// Best-effort cache write: never fail a model request.
			});
		return writeChain;
	};

	return {
		async observeResponse(response, model) {
			const provider = sanitizeProvider(model.provider);
			if (!provider) return;
			const observedAt = now();
			const parsed = parseQuotaHeaders(response.headers, observedAt);
			if (!parsed) return;
			const existing = snapshots.get(provider);
			if (parsed.windows.length === 0 && !existing) return;
			const mergedWindows = new Map<QuotaWindowLabel, QuotaWindow>();
			for (const prev of existing?.windows ?? []) mergedWindows.set(prev.label, prev);
			for (const next of parsed.windows) mergedWindows.set(next.label, next);
			const windows = WINDOW_ORDER.flatMap((label) => {
				const item = mergedWindows.get(label);
				return item ? [item] : [];
			});
			const nextStatus = parsed.status ?? existing?.status;
			if (!existing && snapshots.size >= MAX_PROVIDERS) {
				const oldest = [...snapshots.entries()].sort(
					(a, b) => a[1].observedAt - b[1].observedAt,
				)[0];
				if (oldest) snapshots.delete(oldest[0]);
			}
			snapshots.set(provider, {
				provider,
				observedAt,
				...(nextStatus ? { status: nextStatus } : {}),
				windows,
			});
			await persist();
		},
		snapshot(provider) {
			const snap = snapshots.get(provider);
			if (!snap) return undefined;
			const current = now();
			const active = snap.windows.filter((w) => w.resetAt === undefined || w.resetAt > current);
			if (active.length === 0) return undefined;
			return active.length === snap.windows.length ? snap : { ...snap, windows: active };
		},
		all() {
			const out: Record<string, ProviderQuotaSnapshot> = {};
			for (const provider of snapshots.keys()) {
				const snap = this.snapshot(provider);
				if (snap) out[provider] = snap;
			}
			return out;
		},
		idle() {
			return writeChain;
		},
	};
}

type StreamObserverFactory = () => (data: unknown, model: Model<Api>) => void | Promise<void>;

function mergeStreamObservers<
	T extends {
		onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>;
		onProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>;
	},
>(
	options: T | undefined,
	observe: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>,
	createStreamObserver?: StreamObserverFactory,
): T {
	const existingResponse = options?.onResponse;
	const existingEvent = options?.onProviderStreamEvent;
	const streamObserver = createStreamObserver?.();
	return {
		...(options ?? ({} as T)),
		onResponse: async (response: ProviderResponse, model: Model<Api>) => {
			try {
				await observe(response, model);
			} catch {
				// Passive observation must never fail a model call.
			}
			if (existingResponse) await existingResponse(response, model);
		},
		...(streamObserver || existingEvent
			? {
					onProviderStreamEvent: async (data: unknown, model: Model<Api>) => {
						if (streamObserver) {
							try {
								await streamObserver(data, model);
							} catch {
								// Passive stream observation must never fail a model call.
							}
						}
						if (existingEvent) await existingEvent(data, model);
					},
				}
			: {}),
	};
}

/** Wrap a `Models` registry so every chat/deferred call passively invokes response and stream observers while preserving caller callbacks. */
export function withQuotaObserver(
	models: Models,
	observe: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>,
	createStreamObserver?: StreamObserverFactory,
): Models {
	const wrap = <
		T extends {
			onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>;
			onProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>;
		},
	>(
		options: T | undefined,
	): T => mergeStreamObservers(options, observe, createStreamObserver);
	return {
		getProviders: () => models.getProviders(),
		getProvider: (id) => models.getProvider(id),
		getModels: (provider) => models.getModels(provider),
		getModel: (provider, id) => models.getModel(provider, id),
		getModelsOfType: (type, provider) => models.getModelsOfType(type, provider),
		getModelOfType: (type, provider, id) => models.getModelOfType(type, provider, id),
		getAllModels: (provider) => models.getAllModels(provider),
		refresh: (options) => models.refresh(options),
		checkAuth: (providerId, options) => models.checkAuth(providerId, options),
		getAvailable: (providerId, options) => models.getAvailable(providerId, options),
		getAvailableOfType: (type, providerId, options) =>
			models.getAvailableOfType(type, providerId, options),
		getAllAvailable: (providerId, options) => models.getAllAvailable(providerId, options),
		getAuth: ((
			providerOrModel: Parameters<Models["getAuth"]>[0],
			overrides?: Parameters<Models["getAuth"]>[1],
		) =>
			typeof providerOrModel === "string"
				? models.getAuth(providerOrModel, overrides)
				: models.getAuth(providerOrModel, overrides)) as Models["getAuth"],
		login: (providerId, type, interaction, options) =>
			models.login(providerId, type, interaction, options),
		logout: (providerId, options) => models.logout(providerId, options),
		stream: (model, context, options) => models.stream(model, context, wrap(options)),
		complete: (model, context, options) => models.complete(model, context, wrap(options)),
		streamSimple: (model, context, options) => models.streamSimple(model, context, wrap(options)),
		completeSimple: (model, context, options) =>
			models.completeSimple(model, context, wrap(options)),
		streamDeferred: (model, handle, options) => models.streamDeferred(model, handle, wrap(options)),
		fetchDeferred: (model, handle, options) => models.fetchDeferred(model, handle, wrap(options)),
		cancelDeferred: (model, handle, options) => models.cancelDeferred(model, handle, options),
		generateImages: (model, context, options) => models.generateImages(model, context, options),
		classify: (model, context, options) => models.classify(model, context, options),
	};
}
