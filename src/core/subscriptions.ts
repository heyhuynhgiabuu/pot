// Connect / sign out an AI subscription (or API key) from the web app. Wraps pi-ai `Models.login` (callbacks only) into
// a pollable in-memory state: `notify` events and `prompt` requests become fields of a `LoginState`, the client answers
// prompts with `answer()`. One in-flight login per provider; a new one replaces (aborts) the old. Credential values are
// never part of any returned state: `Models.login` persists the credential itself, and `saveKey` only writes it.
import { randomUUID } from "node:crypto";
import type {
	AuthEvent,
	AuthInteraction,
	AuthPrompt,
	AuthType,
	CredentialStore,
	Models,
} from "@earendil-works/pi-ai";
import { sanitizeErrorDetail } from "./failure-log.ts";
import {
	defaultPiAuthPath,
	extractImportablePiAuthEntries,
	PI_AUTH_MAX_IMPORT_IDS,
	type PiAuthImportPreview,
	type PiAuthImportResult,
	previewPiAuthFile,
} from "./pi-auth-import.ts";

/** The slice of `Models` this module needs (tests pass a fake). */
export type SubscriptionModels = Pick<
	Models,
	"getProviders" | "getProvider" | "checkAuth" | "getAvailable" | "login" | "logout"
>;

export type AvailableModelGroup = {
	provider: string;
	providerLabel: string;
	models: { id: string; name: string; reasoning?: boolean; contextWindow?: number }[];
};

export type ProviderKind = "subscription" | "api_key";

export type ProviderRow = {
	id: string;
	label: string;
	kind: ProviderKind;
	connected: boolean;
	models: number;
	providerName: string;
	usesSubscription?: boolean;
	saved: boolean;
};

export type LoginStatus = "pending" | "needs_input" | "done" | "failed";

export type LoginPromptState = {
	type: AuthPrompt["type"];
	message: string;
	placeholder?: string;
	options?: { id: string; label: string; description?: string }[];
};

export type LoginState = {
	id: string;
	providerId: string;
	kind: ProviderKind;
	status: LoginStatus;
	url?: string;
	instructions?: string;
	userCode?: string;
	verificationUri?: string;
	/** Latest progress/info line. */
	message?: string;
	links?: { url: string; label?: string }[];
	prompt?: LoginPromptState;
	/** Why it failed (a generic reason; never a credential). */
	error?: string;
};

export class SubscriptionError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** A login that was not finished after this long is aborted. */
export const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
export const KEY_MAX_CHARS = 4096;

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
}

function safeHttpsUrl(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (!trimmed || hasControlChars(trimmed)) return undefined;
	try {
		const parsed = new URL(trimmed);
		return parsed.protocol === "https:" ? trimmed : undefined;
	} catch {
		return undefined;
	}
}

function errorCauseText(error: unknown): string {
	if (!(error instanceof Error) || !(error.cause instanceof Error)) return "";
	const cause = error.cause;
	if (cause.message) return cause.message;
	const code = "code" in cause && typeof cause.code === "string" ? cause.code : "";
	if (cause instanceof AggregateError) {
		const first = cause.errors.find(
			(item): item is Error => item instanceof Error && item.message.length > 0,
		);
		if (first) return code ? `${code}: ${first.message}` : first.message;
	}
	return code;
}

function formatLoginFailureLog(providerId: string, error: unknown): string {
	const rawKind = error instanceof Error ? error.name : "non-Error";
	const kind = rawKind.replace(/\s+/g, " ").trim() || "Error";
	const detail = error instanceof Error ? sanitizeErrorDetail(error.message) : "";
	const cause = sanitizeErrorDetail(errorCauseText(error));
	const combined = [detail, cause ? `cause: ${cause}` : ""].filter(Boolean).join("; ");
	const suffix = combined.length <= 500 ? combined : `${combined.slice(0, 497)}...`;
	return suffix
		? `subscriptions: login failed for ${providerId} (${kind}): ${suffix}`
		: `subscriptions: login failed for ${providerId} (${kind})`;
}

/** Options for `Subscriptions`. */
export type SubscriptionsOptions = {
	models: SubscriptionModels;
	credentials: CredentialStore;
	timeoutMs?: number;
	log?: (message: string) => void;
	getDeviceId?: () => string;
	onConnected?: (providerId: string) => Promise<void> | void;
	onDisconnected?: (providerId: string) => Promise<void> | void;
	/** Optional override for pi coding-agent auth.json path (defaults to `~/.pi/agent/auth.json`). */
	piAuthPath?: string;
};

/**
 * The owner's browser may be on another machine, so loopback-callback and "open the browser" flows cannot work: for a
 * `select` between login methods we pick the headless one (Anthropic `copy_code`, OpenAI `device_code`, …) ourselves.
 */
export function preferHeadless(
	options: readonly { id: string; label: string }[],
): string | undefined {
	const test = (re: RegExp) => options.find((o) => re.test(o.id) || re.test(o.label));
	return (test(/copy_code|copy code/i) ?? test(/device|headless|manual|paste/i))?.id;
}

type Pending = {
	prompt: AuthPrompt;
	resolve: (value: string) => void;
	reject: (error: Error) => void;
};

class Login {
	state: LoginState;
	readonly controller = new AbortController();
	pending: Pending | undefined;
	timer: NodeJS.Timeout | undefined;
	constructor(state: LoginState) {
		this.state = state;
	}
}

export class Subscriptions {
	readonly #models: SubscriptionModels;
	readonly #credentials: CredentialStore;
	readonly #timeoutMs: number;
	readonly #log: (message: string) => void;
	readonly #getDeviceId: (() => string) | undefined;
	readonly #onConnected: ((providerId: string) => Promise<void> | void) | undefined;
	readonly #onDisconnected: ((providerId: string) => Promise<void> | void) | undefined;
	readonly #piAuthPath: string;
	readonly #byProvider = new Map<string, Login>();

	constructor(options: SubscriptionsOptions) {
		this.#log = options.log ?? ((message) => console.error(message));
		this.#models = options.models;
		this.#credentials = options.credentials;
		this.#timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
		this.#getDeviceId = options.getDeviceId;
		this.#onConnected = options.onConnected;
		this.#onDisconnected = options.onDisconnected;
		this.#piAuthPath = options.piAuthPath ?? defaultPiAuthPath();
	}

	/** Abort all in-flight logins and clear all timers. */
	close(): void {
		for (const login of this.#byProvider.values()) {
			if (login.timer) {
				clearTimeout(login.timer);
				login.timer = undefined;
			}
			if (login.state.status === "pending" || login.state.status === "needs_input") {
				login.controller.abort(new Error("login cancelled"));
				login.state = { ...login.state, status: "failed", error: "login cancelled" };
				delete login.state.prompt;
				login.pending = undefined;
			}
		}
	}

	async #notifyConnected(providerId: string): Promise<void> {
		if (!this.#onConnected) return;
		try {
			await this.#onConnected(providerId);
		} catch (error) {
			this.#log(
				`subscriptions: onConnected failed for ${providerId} (${error instanceof Error ? error.name : "non-Error"})`,
			);
		}
	}

	async #notifyDisconnected(providerId: string): Promise<void> {
		if (!this.#onDisconnected) return;
		try {
			await this.#onDisconnected(providerId);
		} catch (error) {
			this.#log(
				`subscriptions: onDisconnected failed for ${providerId} (${error instanceof Error ? error.name : "non-Error"})`,
			);
		}
	}

	/** Chat models the connected providers allow, grouped by provider (M2/M3). No credential values. */
	async availableModels(): Promise<AvailableModelGroup[]> {
		const groups = new Map<string, AvailableModelGroup>();
		for (const model of await this.#models.getAvailable().catch(() => [])) {
			if (model.type !== undefined && model.type !== "chat") continue;
			const chat = model as { reasoning?: boolean; contextWindow?: number; name?: string };
			let group = groups.get(model.provider);
			if (!group) {
				const provider = this.#models.getProvider(model.provider) as { name?: string } | undefined;
				group = {
					provider: model.provider,
					providerLabel: provider?.name ?? model.provider,
					models: [],
				};
				groups.set(model.provider, group);
			}
			group.models.push({
				id: model.id,
				name: chat.name || model.id,
				...(typeof chat.reasoning === "boolean" ? { reasoning: chat.reasoning } : {}),
				...(typeof chat.contextWindow === "number" ? { contextWindow: chat.contextWindow } : {}),
			});
		}
		return [...groups.values()];
	}

	/** Providers pi-ai can sign in to, discovered from the registry: OAuth ones as subscriptions, key ones as api_key. */
	async list(): Promise<ProviderRow[]> {
		const stored = await Promise.resolve()
			.then(() => this.#credentials.list())
			.catch(() => []);
		const rows: ProviderRow[] = [];
		for (const provider of this.#models.getProviders()) {
			const kinds: {
				kind: ProviderKind;
				label: string;
				type: AuthType;
				usesSubscription?: boolean;
			}[] = [];
			if (provider.auth.oauth)
				kinds.push({
					kind: "subscription",
					label: provider.auth.oauth.name,
					type: "oauth",
					usesSubscription: Boolean(provider.auth.oauth.isSubscription),
				});
			if (provider.auth.apiKey?.login)
				kinds.push({ kind: "api_key", label: provider.auth.apiKey.name, type: "api_key" });
			if (kinds.length === 0) continue;
			const providerName = (provider as { name?: string }).name || provider.id;
			const check = await this.#models.checkAuth(provider.id).catch(() => undefined);
			const models = await this.#models
				.getAvailable(provider.id)
				.then((list) => list.length)
				.catch(() => 0);
			for (const { kind, label, type, usesSubscription } of kinds)
				rows.push({
					id: provider.id,
					label,
					kind,
					connected: check !== undefined && (kinds.length === 1 || check.type === type),
					models: check === undefined ? 0 : models,
					providerName,
					...(usesSubscription === undefined ? {} : { usesSubscription }),
					saved: stored.some((entry) => entry.providerId === provider.id && entry.type === type),
				});
		}
		return this.#distinctLabels(rows);
	}

	/** Two providers with one label ("Cloudflare API key" for AI Gateway and Workers AI) get the provider's name added. */
	#distinctLabels(rows: ProviderRow[]): ProviderRow[] {
		const ids = new Map<string, Set<string>>();
		for (const row of rows) ids.set(row.label, (ids.get(row.label) ?? new Set()).add(row.id));
		return rows.map((row) => {
			if ((ids.get(row.label)?.size ?? 0) < 2) return row;
			const name =
				(this.#models.getProvider(row.id) as { name?: string } | undefined)?.name ?? row.id;
			return { ...row, label: `${row.label} (${name})` };
		});
	}

	#provider(id: string) {
		const provider = this.#models.getProvider(id);
		if (!provider) throw new SubscriptionError(404, "unknown provider");
		return provider;
	}

	/** Start a login (OAuth by default). Replaces an in-flight login of the same provider. */
	start(providerId: string, kind: ProviderKind = "subscription"): LoginState {
		const provider = this.#provider(providerId);
		const type: AuthType = kind === "subscription" ? "oauth" : "api_key";
		if (type === "oauth" ? !provider.auth.oauth : !provider.auth.apiKey?.login)
			throw new SubscriptionError(400, `provider has no ${kind} login`);
		const previous = this.#byProvider.get(providerId);
		if (previous) {
			if (previous.timer) {
				clearTimeout(previous.timer);
				previous.timer = undefined;
			}
			previous.controller.abort();
		}
		const login = new Login({ id: randomUUID(), providerId, kind, status: "pending" });
		this.#byProvider.set(providerId, login);
		login.timer = setTimeout(
			() => login.controller.abort(new Error("login timed out")),
			this.#timeoutMs,
		);
		login.timer.unref();
		const finish = (patch: Partial<LoginState>) => {
			if (login.timer) clearTimeout(login.timer);
			login.pending = undefined;
			delete login.state.prompt;
			if (login.state.status === "pending" || login.state.status === "needs_input")
				login.state = { ...login.state, ...patch };
		};
		const interaction: AuthInteraction = {
			signal: login.controller.signal,
			notify: (event) => this.#notify(login, event),
			prompt: (prompt) => this.#prompt(login, prompt),
		};
		this.#models
			.login(providerId, type, interaction, {
				agentName: "pi-bot",
				...(this.#getDeviceId ? { getDeviceId: this.#getDeviceId } : {}),
			})
			.then(async () => {
				if (login.timer) {
					clearTimeout(login.timer);
					login.timer = undefined;
				}
				await this.#notifyConnected(providerId);
				finish({ status: "done" });
			})
			.catch((error) => {
				const aborted = login.controller.signal.aborted;
				finish({
					status: "failed",
					error: aborted
						? login.controller.signal.reason instanceof Error &&
							login.controller.signal.reason.message === "login timed out"
							? "login timed out"
							: "login cancelled"
						: "Sign-in failed. Try again.",
				});
				// Sanitize before logging: provider messages can embed raw token JSON or auth headers.
				if (!aborted) this.#log(formatLoginFailureLog(providerId, error));
			});
		return { ...login.state };
	}

	#notify(login: Login, event: AuthEvent): void {
		const s = login.state;
		switch (event.type) {
			case "auth_url": {
				const url = safeHttpsUrl(event.url);
				if (url) s.url = url;
				else delete s.url;
				if (event.instructions) s.instructions = event.instructions;
				break;
			}
			case "device_code": {
				s.userCode = event.userCode;
				const verificationUri = safeHttpsUrl(event.verificationUri);
				if (verificationUri) s.verificationUri = verificationUri;
				else delete s.verificationUri;
				break;
			}
			case "progress":
				s.message = event.message;
				break;
			case "info":
				s.message = event.message;
				if (event.links) {
					const links = event.links.flatMap((l) => {
						const url = safeHttpsUrl(l.url);
						return url ? [{ url, ...(l.label === undefined ? {} : { label: l.label }) }] : [];
					});
					if (links.length > 0) s.links = links;
					else delete s.links;
				}
				break;
		}
	}

	#prompt(login: Login, prompt: AuthPrompt): Promise<string> {
		if (prompt.type === "select") {
			const auto = preferHeadless(prompt.options);
			if (auto) {
				login.state.message = `Using ${prompt.options.find((o) => o.id === auto)?.label ?? auto}: your browser may be on another machine.`;
				return Promise.resolve(auto);
			}
		}
		return new Promise<string>((resolve, reject) => {
			const unlisten = () => {
				for (const signal of signals) signal.removeEventListener("abort", cancel);
			};
			const clear = () => {
				if (login.pending?.prompt === prompt) {
					login.pending = undefined;
					delete login.state.prompt;
					if (login.state.status === "needs_input") login.state.status = "pending";
				}
			};
			const cancel = () => {
				unlisten();
				clear();
				reject(new Error("prompt cancelled"));
			};
			const signals = [login.controller.signal, prompt.signal].filter((x) => x !== undefined);
			for (const signal of signals) {
				if (signal.aborted) return cancel();
				signal.addEventListener("abort", cancel, { once: true });
			}
			login.pending = {
				prompt,
				resolve: (value) => {
					unlisten();
					resolve(value);
				},
				reject,
			};
			const view: LoginPromptState = { type: prompt.type, message: prompt.message };
			if ("placeholder" in prompt && prompt.placeholder) view.placeholder = prompt.placeholder;
			if (prompt.type === "select") view.options = prompt.options.map((o) => ({ ...o }));
			login.state.prompt = view;
			login.state.status = "needs_input";
		});
	}

	#find(providerId: string, loginId: string): Login {
		const login = this.#byProvider.get(providerId);
		if (!login || login.state.id !== loginId) throw new SubscriptionError(404, "unknown login");
		return login;
	}

	state(providerId: string, loginId: string): LoginState {
		return { ...this.#find(providerId, loginId).state };
	}

	/** Answer the current prompt. */
	answer(providerId: string, loginId: string, value: string): LoginState {
		const login = this.#find(providerId, loginId);
		const pending = login.pending;
		if (!pending) throw new SubscriptionError(409, "no input is being asked for");
		if (pending.prompt.type === "select" && !pending.prompt.options.some((o) => o.id === value))
			throw new SubscriptionError(400, "not one of the offered options");
		login.pending = undefined;
		delete login.state.prompt;
		login.state.status = "pending";
		// An abort after the credential is saved but before login() returns still marks the login failed; the credential stays.
		pending.resolve(value);
		return { ...login.state };
	}

	/** Abort a login; a login that already ended just answers its final state. */
	abort(providerId: string, loginId: string): LoginState {
		const login = this.#find(providerId, loginId);
		if (login.state.status === "pending" || login.state.status === "needs_input") {
			login.controller.abort(new Error("login cancelled"));
			login.state = { ...login.state, status: "failed", error: "login cancelled" };
			delete login.state.prompt;
			login.pending = undefined;
			if (login.timer) clearTimeout(login.timer);
		}
		return { ...login.state };
	}

	/** Store an API key (the store writes atomically, 0600). Replaces an api_key credential; an OAuth one only with `replace`. */
	async saveKey(providerId: string, key: unknown, replace = false): Promise<void> {
		const provider = this.#provider(providerId);
		if (!provider.auth.apiKey?.login)
			throw new SubscriptionError(400, "provider has no API key login");
		if (
			typeof key !== "string" ||
			key.trim() === "" ||
			key.length > KEY_MAX_CHARS ||
			hasControlChars(key.trim())
		)
			throw new SubscriptionError(
				400,
				`"key" must be a non-empty string of at most ${KEY_MAX_CHARS} characters without control characters`,
			);
		const value = key.trim();
		const inflight = this.#byProvider.get(providerId);
		if (inflight) {
			if (inflight.timer) {
				clearTimeout(inflight.timer);
				inflight.timer = undefined;
			}
			inflight.controller.abort(new Error("login cancelled"));
			this.#byProvider.delete(providerId);
		}
		await this.#credentials.modify(providerId, async (current) => {
			if (current?.type === "oauth" && !replace)
				throw new SubscriptionError(
					409,
					"an OAuth sign-in exists; send replace: true to overwrite it",
				);
			return { type: "api_key", key: value };
		});
		await this.#notifyConnected(providerId);
	}

	/** Sign out: abort an in-flight login and remove the stored credential. */
	async signOut(providerId: string): Promise<void> {
		this.#provider(providerId);
		const inflight = this.#byProvider.get(providerId);
		if (inflight) {
			if (inflight.timer) {
				clearTimeout(inflight.timer);
				inflight.timer = undefined;
			}
			inflight.controller.abort(new Error("login cancelled"));
			this.#byProvider.delete(providerId);
		}
		await this.#models.logout(providerId);
		await this.#notifyDisconnected(providerId);
	}

	/** Read-only preview of providers found in pi CLI auth.json (never returns secrets). */
	async previewPiAuthImport(): Promise<PiAuthImportPreview> {
		return previewPiAuthFile({
			filePath: this.#piAuthPath,
			models: this.#models,
			credentials: this.#credentials,
			maxKeyChars: KEY_MAX_CHARS,
		});
	}

	/** Import selected literal API keys from pi CLI auth.json without modifying the source file or overwriting existing accounts. */
	async importPiAuth(providerIds: readonly string[]): Promise<PiAuthImportResult> {
		const uniqueIds: string[] = [];
		const seen = new Set<string>();
		for (const raw of providerIds) {
			if (typeof raw !== "string" || raw.trim() === "") {
				throw new SubscriptionError(400, '"providerIds" must contain non-empty strings');
			}
			const id = raw.trim();
			if (!seen.has(id)) {
				seen.add(id);
				uniqueIds.push(id);
			}
		}
		if (uniqueIds.length === 0 || uniqueIds.length > PI_AUTH_MAX_IMPORT_IDS) {
			throw new SubscriptionError(
				400,
				`"providerIds" must contain between 1 and ${PI_AUTH_MAX_IMPORT_IDS} provider IDs`,
			);
		}

		const stored = await Promise.resolve()
			.then(() => this.#credentials.list())
			.catch(() => []);
		const savedIds = new Set(stored.map((entry) => entry.providerId));
		const extracted = extractImportablePiAuthEntries({
			filePath: this.#piAuthPath,
			providerIds: uniqueIds,
			models: this.#models,
			savedIds,
			maxKeyChars: KEY_MAX_CHARS,
		});
		if (!extracted.ok) throw new SubscriptionError(400, extracted.error);

		const imported: string[] = [];
		const skipped = [...extracted.skipped];

		for (const [providerId, credential] of extracted.entries) {
			let wrote = false;
			await this.#credentials.modify(providerId, async (current) => {
				if (current !== undefined) return undefined;
				wrote = true;
				return credential;
			});
			if (!wrote) {
				skipped.push({ providerId, reason: "already_connected" });
				continue;
			}
			const inflight = this.#byProvider.get(providerId);
			if (inflight) {
				if (inflight.timer) {
					clearTimeout(inflight.timer);
					inflight.timer = undefined;
				}
				inflight.controller.abort(new Error("login cancelled"));
				this.#byProvider.delete(providerId);
			}
			imported.push(providerId);
			await this.#notifyConnected(providerId);
		}
		return { imported, skipped };
	}
}
