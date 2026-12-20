// Web Push transport (M7b2, docs/m7-design.md): the VAPID key, the subscriptions, the endpoint allowlist and the sender
// that plugs into the M7b1 `Notifier`. Files in the state dir (0600, temp file + rename, like seen-store.ts):
// `vapid.json` (the private key: never logged, never returned) and `push-subscriptions.json`.
// The allowlist is the SSRF defence: the server only ever POSTs to hosts of known push services (or the owner's
// `PI_BOT_PUSH_HOSTS`), over https, without following redirects.
import { createECDH, createHash } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PushPayload } from "../shared/program-status.ts";
import {
	openPushOutboxDb,
	type PushOutboxDb,
	type PushOutboxRow,
	type PushOutboxStats,
} from "./notify-db.ts";
import type { Notifier, NotifyEvent } from "./notify-policy.ts";
import {
	encryptPayload,
	fromB64u,
	generateVapidKeys,
	type VapidKeys,
	vapidAuthorization,
} from "./webpush.ts";

export const MAX_SUBSCRIPTIONS = 20;
export const MAX_ENDPOINT_CHARS = 2048;
/** Seconds a push service keeps an undelivered message: "needs you" is stale after half an hour (the app shows it anyway). */
export const PUSH_TTL_SECONDS = 1800;
export const PUSH_TIMEOUT_MS = 10_000;
export const DEFAULT_PUSH_SUBJECT = "mailto:pi-bot-owner@example.com";
/** Default exponential backoff delays (ms) for transient push delivery failures (max 5 total attempts). */
export const DEFAULT_PUSH_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000];

/** The push services' hosts: `*.x` = any subdomain of x (at least one label), else the exact name. */
export const DEFAULT_PUSH_HOSTS: readonly string[] = [
	"fcm.googleapis.com",
	"updates.push.services.mozilla.com",
	"*.push.services.mozilla.com",
	"*.push.apple.com",
	"web.push.apple.com",
	"*.notify.windows.com",
];

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** `PI_BOT_PUSH_HOSTS`: comma-separated host names or `*.suffix` patterns added to the defaults; a bad entry is an error. */
export function parsePushHosts(raw: string | undefined): string[] {
	const out: string[] = [];
	for (const part of (raw ?? "").split(",")) {
		const entry = part.trim().toLowerCase();
		if (entry === "") continue;
		if (!HOST_PATTERN.test(entry) || /^[\d.]+$/.test(entry.replace(/^\*\./, "")))
			throw new Error(
				`PI_BOT_PUSH_HOSTS: ${JSON.stringify(part.trim())} is not a host name or *.suffix`,
			);
		out.push(entry);
	}
	return out;
}

function hasControlChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** `PI_BOT_PUSH_SUBJECT`: a `mailto:` or `https:` URL (RFC 8292 `sub`); unset = the placeholder. */
export function parsePushSubject(raw: string | undefined): string {
	const text = raw?.trim();
	if (!text) return DEFAULT_PUSH_SUBJECT;
	if (hasControlChar(text)) throw new Error("PI_BOT_PUSH_SUBJECT must be a mailto: or https: URL");
	if (/^mailto:[^\s@]+@[^\s@]+$/.test(text)) return text;
	if (/^https:\/\//.test(text) && !/\s/.test(text)) {
		try {
			const parsed = new URL(text);
			if (parsed.protocol === "https:" && parsed.hostname !== "") return text;
		} catch {
			// Fall through to the shared validation error below.
		}
	}
	throw new Error("PI_BOT_PUSH_SUBJECT must be a mailto: or https: URL");
}

/** Is `host` one of `patterns`? Whole-name match only, so `fcm.googleapis.com.evil.com` never matches. */
function hostMatches(host: string, patterns: readonly string[]): boolean {
	for (const pattern of patterns) {
		if (pattern.startsWith("*.")) {
			const suffix = pattern.slice(1); // ".push.apple.com"
			if (host.length > suffix.length && host.endsWith(suffix)) return true;
		} else if (host === pattern) return true;
	}
	return false;
}

export type PushOptions = {
	stateDir: string;
	/** Extra allowed hosts (`PI_BOT_PUSH_HOSTS`). */
	extraHosts?: readonly string[];
	subject?: string;
	/** TEST ONLY: also accept an endpoint for which this returns true (a local http server). Never set from a request. */
	testAllowEndpoint?: (url: URL) => boolean;
	/** Injectable transport (default global `fetch`). */
	fetch?: typeof fetch;
	timeoutMs?: number;
	/** One line of diagnostics: host only, never an endpoint path, key or payload. */
	log?: (line: string) => void;
	now?: () => number;
	/** Backoff delays (ms) for transient push failures; default `[5_000, 30_000, 120_000, 600_000]`. */
	retryDelaysMs?: readonly number[];
	/** Injectable timer for outbox retry scheduling (default unref'd `setTimeout`). */
	setTimer?: (fn: () => void, ms: number) => () => void;
	/** Optional provider for the closed numeric OS app badge count attached to push payloads. */
	getBadgeCount?: () => Promise<number>;
};

export type Subscription = { endpoint: string; p256dh: string; auth: string; createdAt: number };

export class PushError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "PushError";
		this.status = status;
	}
}

export type Push = {
	/** The VAPID public key (base64url): the only part of the key pair that is ever shown. */
	publicKey: string;
	/** Validate and store (a known endpoint is updated, not duplicated). Throws `PushError` with a client-safe message. */
	subscribe(input: { endpoint: unknown; p256dh: unknown; auth: unknown }): void;
	/** Remove by endpoint; true when it was there. */
	unsubscribe(endpoint: string): boolean;
	count(): number;
	/** The M7b1 notifier: sends `{kind, target, blockedKind?, badgeCount?}` to every subscription; never throws, never waits. */
	notifier: Notifier;
	/** Install or replace the async badge-count provider after server APIs are ready. */
	setBadgeCountProvider(fn: (() => Promise<number>) | undefined): void;
	/** Resolves when the sends started so far are done (tests). */
	idle(): Promise<void>;
	/** Drain any due rows in the durable SQLite push outbox immediately. */
	drainOutbox(): Promise<void>;
	/** Current counts of pending, delivered, and dead-lettered outbox rows. */
	outboxStats(): PushOutboxStats;
	/** List dead-lettered push deliveries, newest first. */
	listDeadLetters(limit?: number): PushOutboxRow[];
	/** Drop all outbox rows for a deleted bot or room target. */
	forgetTarget(target: string): void;
	/** Stop timers, wait for in-flight HTTP deliveries to persist their final status, and close the outbox DB. */
	close(): Promise<void>;
};

function writePrivate(file: string, value: unknown): void {
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	renameSync(temp, file);
	chmodSync(file, 0o600);
}

function loadVapid(stateDir: string): VapidKeys {
	const file = path.join(stateDir, "vapid.json");
	try {
		const value = JSON.parse(readFileSync(file, "utf8")) as Partial<VapidKeys>;
		if (typeof value.d === "string" && typeof value.publicKey === "string") {
			chmodSync(file, 0o600);
			return { d: value.d, publicKey: value.publicKey };
		}
	} catch (error) {
		// Only a missing file (first start) or a damaged one makes a new key: a transient read error (EACCES…) must not
		// replace the key that every stored subscription is bound to.
		if (error instanceof Error && "code" in error && error.code !== "ENOENT") throw error;
	}
	const keys = generateVapidKeys();
	writePrivate(file, keys);
	return keys;
}

function loadSubscriptions(file: string): Subscription[] {
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!Array.isArray(value)) return [];
		return value.filter(
			(s): s is Subscription =>
				!!s &&
				typeof s.endpoint === "string" &&
				typeof s.p256dh === "string" &&
				typeof s.auth === "string",
		);
	} catch {
		return [];
	}
}

/** `Topic` header: a short stable hash of the target (≤ 32 URL-safe characters), so a newer push for it replaces the older. */
export function topicFor(target: string): string {
	return createHash("sha256").update(target).digest("base64url").slice(0, 22);
}

function defaultPushTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms);
	timer.unref?.();
	return () => clearTimeout(timer);
}

export function createPush(options: PushOptions): Push {
	const hosts = [...DEFAULT_PUSH_HOSTS, ...(options.extraHosts ?? [])];
	const subject = options.subject ?? DEFAULT_PUSH_SUBJECT;
	const send = options.fetch ?? fetch;
	const timeoutMs = options.timeoutMs ?? PUSH_TIMEOUT_MS;
	const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const now = options.now ?? Date.now;
	const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_PUSH_RETRY_DELAYS_MS;
	const setTimer = options.setTimer ?? defaultPushTimer;
	const keys = loadVapid(options.stateDir);
	const file = path.join(options.stateDir, "push-subscriptions.json");
	let subs = loadSubscriptions(file);
	const outboxDb: PushOutboxDb = openPushOutboxDb(options.stateDir);
	const OUTBOX_PRUNE_AGE_MS = 7 * 24 * 60 * 60_000;
	try {
		outboxDb.pruneFinished(OUTBOX_PRUNE_AGE_MS, now());
	} catch (error) {
		outboxDb.close();
		throw error;
	}
	const inflight = new Set<Promise<void>>();
	let badgeCountProvider = options.getBadgeCount;
	let warnedPlaceholderSubject = false;
	let closed = false;
	let closePromise: Promise<void> | undefined;
	let cancelRetryTimer: (() => void) | undefined;
	let drainTail: Promise<void> = Promise.resolve();

	const warnIfPlaceholderSubject = (): void => {
		if (warnedPlaceholderSubject || subject !== DEFAULT_PUSH_SUBJECT) return;
		warnedPlaceholderSubject = true;
		log(
			`pi-bot push: PI_BOT_PUSH_SUBJECT is still the placeholder default (${DEFAULT_PUSH_SUBJECT}); Apple/iPhone push may reject it — set PI_BOT_PUSH_SUBJECT to your real mailto: or https: URL`,
		);
	};
	if (subs.length > 0) warnIfPlaceholderSubject();

	const save = (): void => writePrivate(file, subs);

	/** The parsed endpoint when it may be sent to, else undefined. */
	const allowed = (endpoint: string): URL | undefined => {
		let url: URL;
		try {
			url = new URL(endpoint);
		} catch {
			return undefined;
		}
		if (options.testAllowEndpoint?.(url)) return url;
		if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
		if (url.port !== "" && url.port !== "443") return undefined;
		if (url.hash !== "") return undefined;
		return hostMatches(url.hostname.toLowerCase(), hosts) ? url : undefined;
	};

	const armRetryTimer = (): void => {
		cancelRetryTimer?.();
		cancelRetryTimer = undefined;
		if (closed) return;
		const nextAt = outboxDb.nextPushAttemptAt();
		if (nextAt === undefined) return;
		const delay = Math.max(0, nextAt - now());
		cancelRetryTimer = setTimer(() => {
			cancelRetryTimer = undefined;
			if (!closed) void drainOutbox().catch(() => {});
		}, delay);
	};

	const deliverOutboxRow = async (row: PushOutboxRow): Promise<void> => {
		if (closed) return;
		const sub = subs.find((s) => s.endpoint === row.endpoint);
		const url = sub ? allowed(sub.endpoint) : undefined;
		const currentNow = now();
		if (!sub || !url) {
			outboxDb.markPushDead(
				row.id,
				row.attempts + 1,
				"subscription missing or host disallowed",
				currentNow,
			);
			return;
		}
		const recordFailure = (errorLabel: string, permanent: boolean): void => {
			const attempts = row.attempts + 1;
			if (permanent || attempts > retryDelaysMs.length) {
				outboxDb.markPushDead(row.id, attempts, errorLabel, now());
			} else {
				const delay = retryDelaysMs[attempts - 1] ?? 600_000;
				outboxDb.markPushRetry(row.id, attempts, now() + delay, errorLabel, now());
			}
		};
		try {
			const badgeCount = await resolveBadgeCount();
			// Re-check after the async badge read so shutdown, unsubscribe, or key rotation uses current state.
			const currentSub = subs.find((s) => s.endpoint === row.endpoint);
			if (closed || !currentSub) return;
			let payloadToSend = row.payloadJson;
			if (badgeCount !== undefined) {
				try {
					const parsed = JSON.parse(row.payloadJson) as PushPayload;
					payloadToSend = JSON.stringify({ ...parsed, badgeCount });
				} catch {
					// Keep persisted payloadJson as-is if unparseable.
				}
			}
			const body = encryptPayload(
				Buffer.from(payloadToSend),
				fromB64u(currentSub.p256dh) as Buffer,
				fromB64u(currentSub.auth) as Buffer,
			);
			// The parsed, normalised form is what was checked, so it is what is sent (no parser differential).
			const response = await send(url.href, {
				method: "POST",
				redirect: "manual", // a redirect is never followed: the allowlist covers the original host only
				signal: AbortSignal.timeout(timeoutMs),
				headers: {
					Authorization: vapidAuthorization(keys, url.href, subject, now()),
					"Content-Encoding": "aes128gcm",
					"Content-Type": "application/octet-stream",
					TTL: String(PUSH_TTL_SECONDS),
					Urgency: "normal",
					Topic: row.topic,
				},
				body,
			});
			void response.body?.cancel().catch(() => {}); // the answer is never read: free the socket
			if (response.status >= 200 && response.status < 300) {
				outboxDb.markPushDelivered(row.id, now());
			} else if (response.status === 404 || response.status === 410) {
				subs = subs.filter((s) => s.endpoint !== sub.endpoint);
				save();
				outboxDb.markPushDead(row.id, row.attempts + 1, `HTTP ${response.status}`, now());
				outboxDb.dropPushEndpoint(sub.endpoint);
			} else {
				log(`pi-bot push: ${url.hostname} answered ${response.status}`);
				const permanent =
					response.status >= 400 &&
					response.status < 500 &&
					response.status !== 408 &&
					response.status !== 429;
				recordFailure(`HTTP ${response.status}`, permanent);
			}
		} catch (error) {
			const label = error instanceof Error ? error.name : "failed";
			log(`pi-bot push: ${url.hostname}: ${label}`);
			recordFailure(label, false);
		}
	};

	const drainOutbox = (): Promise<void> => {
		const run = drainTail.then(async () => {
			if (closed) return;
			const ts = now();
			outboxDb.pruneFinished(OUTBOX_PRUNE_AGE_MS, ts);
			const due = outboxDb.duePushRows(ts);
			if (due.length > 0) {
				await Promise.allSettled(due.map((row) => deliverOutboxRow(row)));
			}
			armRetryTimer();
		});
		drainTail = run.catch(() => {});
		inflight.add(run);
		void run.finally(() => inflight.delete(run));
		return run;
	};

	const resolveBadgeCount = async (): Promise<number | undefined> => {
		if (!badgeCountProvider) return undefined;
		try {
			const count = await badgeCountProvider();
			return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : undefined;
		} catch {
			return undefined;
		}
	};

	const notify = (event: NotifyEvent): void => {
		if (closed) return;
		try {
			const targets = [...subs];
			if (targets.length === 0) return;
			const topic = topicFor(event.target);
			const dedupeKey = `${event.kind}:${event.target}:${event.entryId}`;
			// Only closed status fields: no text, no bot name, no entry, no URLs/hosts/errors (docs/m7-design.md M7b2).
			// Enqueue synchronously BEFORE any async `resolveBadgeCount()` so a crash or immediate `push.close()` cannot lose it.
			const body: PushPayload = {
				kind: event.kind,
				target: event.target,
				...(event.blockedKind !== undefined ? { blockedKind: event.blockedKind } : {}),
			};
			const payloadJson = JSON.stringify(body);
			const ts = now();
			for (const sub of targets) {
				const id = createHash("sha256")
					.update(`${dedupeKey}\0${sub.endpoint}`)
					.digest("hex")
					.slice(0, 24);
				outboxDb.enqueuePush({
					id,
					dedupeKey,
					target: event.target,
					endpoint: sub.endpoint,
					topic,
					payloadJson,
					now: ts,
				});
			}
			void drainOutbox().catch(() => {});
		} catch {
			// fail-silent: a push problem must not reach the server
		}
	};

	// Recover any pending outbox deliveries persisted before a restart.
	try {
		if (outboxDb.nextPushAttemptAt() !== undefined) {
			armRetryTimer();
		}
	} catch (error) {
		cancelRetryTimer?.();
		outboxDb.close();
		throw error;
	}

	return {
		publicKey: keys.publicKey,
		subscribe({ endpoint, p256dh, auth }) {
			if (typeof endpoint !== "string" || endpoint === "" || endpoint.length > MAX_ENDPOINT_CHARS)
				throw new PushError(400, '"endpoint" must be a URL of at most 2048 characters');
			if (!allowed(endpoint)) throw new PushError(400, "this push service is not allowed");
			const key = typeof p256dh === "string" && p256dh.length === 87 ? fromB64u(p256dh) : undefined;
			let validKey = key?.length === 65 && key[0] === 4;
			if (validKey) {
				try {
					const probe = createECDH("prime256v1");
					probe.generateKeys();
					probe.computeSecret(key as Buffer); // throws when not a point on the curve
				} catch {
					validKey = false;
				}
			}
			if (!validKey)
				throw new PushError(400, '"keys.p256dh" must be a 65-byte P-256 point, base64url');
			const secret = typeof auth === "string" && auth.length === 22 ? fromB64u(auth) : undefined;
			if (secret?.length !== 16)
				throw new PushError(400, '"keys.auth" must be 16 bytes, base64url');
			const existing = subs.findIndex((s) => s.endpoint === endpoint);
			if (existing < 0 && subs.length >= MAX_SUBSCRIPTIONS)
				throw new PushError(409, `at most ${MAX_SUBSCRIPTIONS} devices can subscribe`);
			const entry = { endpoint, p256dh: p256dh as string, auth: auth as string, createdAt: now() };
			if (existing < 0) {
				outboxDb.clearDeadForEndpoint(endpoint);
				subs = [...subs, entry];
			} else subs = subs.map((s, i) => (i === existing ? entry : s));
			save();
			warnIfPlaceholderSubject();
		},
		unsubscribe(endpoint) {
			const before = subs.length;
			subs = subs.filter((s) => s.endpoint !== endpoint);
			if (subs.length === before) return false;
			outboxDb.dropPushEndpoint(endpoint);
			save();
			return true;
		},
		count: () => subs.length,
		notifier: { notify },
		setBadgeCountProvider: (fn) => {
			badgeCountProvider = fn;
		},
		idle: async () => {
			while (inflight.size > 0) await Promise.allSettled([...inflight]);
		},
		drainOutbox,
		outboxStats: () => outboxDb.outboxStats(),
		listDeadLetters: (limit) => outboxDb.listDeadLetters(limit),
		forgetTarget: (target) => outboxDb.forgetTarget(target),
		close: () => {
			closed = true;
			cancelRetryTimer?.();
			cancelRetryTimer = undefined;
			if (!closePromise) {
				closePromise = (async () => {
					while (inflight.size > 0) await Promise.allSettled([...inflight]);
					outboxDb.close();
				})();
			}
			return closePromise;
		},
	};
}
