// Web Push in the browser (M7b2, docs/m7-design.md). No UI here (M7c's controls are NotifyDevice.tsx and BotNotify.tsx)
// and NEVER an automatic prompt: `enablePush` must be called from a user gesture (a click), because
// `Notification.requestPermission()` is. The browser objects are passed in, so the logic is testable without a browser.

/** `Notification.permission` (named here so this file needs no DOM lib: the server's tsconfig compiles it for its test). */
export type PermissionState3 = "default" | "denied" | "granted";

export type PushEnv = {
	serviceWorker?: { ready: Promise<PushRegistration> };
	PushManager?: unknown;
	Notification?: { permission: PermissionState3; requestPermission(): Promise<PermissionState3> };
	fetch: (url: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;
	isSecureContext: boolean;
};

export type PushRegistration = {
	pushManager: {
		getSubscription(): Promise<PushSubscriptionLike | null>;
		subscribe(options: {
			userVisibleOnly: true;
			applicationServerKey: Uint8Array;
		}): Promise<PushSubscriptionLike>;
	};
};

export type PushSubscriptionLike = {
	endpoint: string;
	getKey(name: "p256dh" | "auth"): ArrayBuffer | null;
	unsubscribe(): Promise<boolean>;
	/** The options it was made with: `applicationServerKey` is the VAPID key the push service bound it to. */
	options?: { applicationServerKey?: ArrayBuffer | null } | null;
};

export type PushStatus =
	| "unsupported" // no service worker, PushManager or Notification (or not https/localhost)
	| "denied" // the user blocked notifications in the browser
	| "off" // supported, not subscribed
	| "on"; // subscribed in this browser

/** Needs a service worker, PushManager and Notification in a secure context (iOS: only an installed home-screen app). */
export function pushSupported(env: PushEnv): boolean {
	return env.isSecureContext && !!env.serviceWorker && !!env.PushManager && !!env.Notification;
}

export function toBase64Url(buffer: ArrayBuffer): string {
	let text = "";
	for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function fromBase64Url(text: string): Uint8Array {
	const padded = text
		.replaceAll("-", "+")
		.replaceAll("_", "/")
		.padEnd(Math.ceil(text.length / 4) * 4, "=");
	return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/** The body `POST /api/push/subscribe` takes; undefined when the browser gave no keys. */
export function subscribeBody(
	subscription: PushSubscriptionLike,
): { endpoint: string; keys: { p256dh: string; auth: string } } | undefined {
	const p256dh = subscription.getKey("p256dh");
	const auth = subscription.getKey("auth");
	if (!p256dh || !auth) return undefined;
	return {
		endpoint: subscription.endpoint,
		keys: { p256dh: toBase64Url(p256dh), auth: toBase64Url(auth) },
	};
}

const JSON_POST = (body: unknown): RequestInit => ({
	method: "POST",
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify(body),
});

export async function getStatus(env: PushEnv): Promise<PushStatus> {
	if (!pushSupported(env)) return "unsupported";
	if (env.Notification?.permission === "denied") return "denied";
	try {
		const registration = await (env.serviceWorker as NonNullable<PushEnv["serviceWorker"]>).ready;
		return (await registration.pushManager.getSubscription()) ? "on" : "off";
	} catch {
		return "off";
	}
}

/** The same bytes? A subscription made with another VAPID key can never carry this server's pushes. */
function sameKey(current: ArrayBuffer | null | undefined, wanted: Uint8Array): boolean {
	if (!current) return false;
	const bytes = new Uint8Array(current);
	if (bytes.length !== wanted.length) return false;
	return bytes.every((byte, index) => byte === wanted[index]);
}

/**
 * The browser subscription for `key`: the one already there when it was made with the same key, otherwise a new one. A
 * subscription made with an older VAPID key is dropped first (M7b2 review: a lost `vapid.json` regenerates the key), since
 * `subscribe` then throws `InvalidStateError` or hands back a subscription this server can never encrypt for. Both the
 * reported options and a thrown error are handled: a browser may not tell us which key a subscription has.
 */
async function subscribeWithKey(
	registration: PushRegistration,
	key: Uint8Array,
): Promise<PushSubscriptionLike> {
	const options = { userVisibleOnly: true as const, applicationServerKey: key };
	const existing = await registration.pushManager.getSubscription().catch(() => null);
	if (existing && sameKey(existing.options?.applicationServerKey, key)) return existing;
	if (existing) await existing.unsubscribe().catch(() => {});
	try {
		return await registration.pushManager.subscribe(options);
	} catch (error) {
		// Still a stale one in the way: drop it and try once more, else it is a real refusal (the caller shows it).
		const stale = await registration.pushManager.getSubscription().catch(() => null);
		if (!stale) throw error;
		await stale.unsubscribe().catch(() => {});
		return await registration.pushManager.subscribe(options);
	}
}

/**
 * Subscribe in the browser and tell the server, with no permission request (the permission is the caller's business): the
 * half of `enablePush` after the answer, and all of `resubscribe`.
 */
async function subscribeAndTell(env: PushEnv): Promise<PushStatus> {
	const keyReply = await env.fetch("/api/push/key");
	if (!keyReply.ok) throw new Error(`could not read the push key (${keyReply.status})`);
	const { publicKey } = (await keyReply.json()) as { publicKey: string };
	const registration = await (env.serviceWorker as NonNullable<PushEnv["serviceWorker"]>).ready;
	const subscription = await subscribeWithKey(registration, fromBase64Url(publicKey));
	const body = subscribeBody(subscription);
	if (!body) {
		await subscription.unsubscribe().catch(() => {});
		throw new Error("the browser gave no push keys");
	}
	const reply = await env.fetch("/api/push/subscribe", JSON_POST(body));
	if (!reply.ok) {
		await subscription.unsubscribe().catch(() => {}); // the server does not know it: do not keep a dead one
		throw new Error(`the server refused the subscription (${reply.status})`);
	}
	return "on";
}

/**
 * Ask permission, subscribe and tell the server. Call it from a click handler. Resolves to the new status; throws when
 * the server or the push service refuses (the caller shows it). A refused permission leaves everything off.
 */
export async function enablePush(env: PushEnv): Promise<PushStatus> {
	if (!pushSupported(env)) return "unsupported";
	const permission = await (
		env.Notification as NonNullable<PushEnv["Notification"]>
	).requestPermission();
	if (permission !== "granted") return permission === "denied" ? "denied" : "off";
	return subscribeAndTell(env);
}

/**
 * Subscribe again after the push service rotated or dropped the browser's subscription (the worker's
 * `pushsubscriptionchange`), with no prompt: a browser that already granted notifications may be asked to subscribe
 * silently, and the owner turned notifications on for this device once. Anything else (no permission, an old key, a
 * refusing server) goes through the same cleanup as `enablePush`.
 */
export async function resubscribe(env: PushEnv): Promise<PushStatus> {
	if (!pushSupported(env)) return "unsupported";
	const permission = env.Notification?.permission;
	if (permission !== "granted") return permission === "denied" ? "denied" : "off";
	return subscribeAndTell(env);
}

/** Unsubscribe in the browser and on the server. */
export async function disablePush(env: PushEnv): Promise<PushStatus> {
	if (!pushSupported(env)) return "unsupported";
	const registration = await (env.serviceWorker as NonNullable<PushEnv["serviceWorker"]>).ready;
	const subscription = await registration.pushManager.getSubscription();
	if (subscription) {
		await env
			.fetch("/api/push/unsubscribe", JSON_POST({ endpoint: subscription.endpoint }))
			.catch(() => {});
		await subscription.unsubscribe();
	}
	return env.Notification?.permission === "denied" ? "denied" : "off";
}

/** The worker's `pushsubscriptionchange` message (`web/sw.js`; the payload is untrusted input). */
export function pushChangedInMessage(data: unknown): boolean {
	return (
		data !== null &&
		typeof data === "object" &&
		(data as { type?: unknown }).type === "pot-push-changed"
	);
}

/**
 * Is this an iPhone/iPad browser tab, where web push needs the app added to the Home Screen first (iOS 16.4+)? Answers
 * the page's values, so no DOM is needed: `standalone` is Safari's own flag and `displayStandalone` the media query.
 */
export function iosNeedsInstall(
	nav: { userAgent?: string; standalone?: boolean },
	displayStandalone: boolean,
): boolean {
	if (!/iPhone|iPad|iPod/.test(nav.userAgent ?? "")) return false;
	return nav.standalone !== true && !displayStandalone;
}

/** This device's own choice: notifications were turned on here, so a rotated subscription may be renewed without asking. */
export const PUSH_WANTED_STORE = "pibot.push-wanted";

type Store = Pick<Storage, "getItem" | "setItem">;

function defaultStore(): Store | undefined {
	try {
		return typeof localStorage === "undefined" ? undefined : localStorage;
	} catch {
		return undefined; // storage blocked
	}
}

/** Did the owner turn notifications on in this browser? (A missing or blocked store says no: nothing is renewed silently.) */
export function loadPushWanted(store: Store | undefined = defaultStore()): boolean {
	try {
		return store?.getItem(PUSH_WANTED_STORE) === "1";
	} catch {
		return false;
	}
}

/** Remember this device's choice (a blocked store forgets it on the next load: one rotation less is harmless). */
export function savePushWanted(wanted: boolean, store: Store | undefined = defaultStore()): void {
	try {
		if (wanted) store?.setItem(PUSH_WANTED_STORE, "1");
		else store?.setItem(PUSH_WANTED_STORE, "0");
	} catch {
		// not persisted
	}
}

/** The page's own browser objects (call it in the browser only). */
export function browserPushEnv(): PushEnv {
	const g = globalThis as unknown as {
		navigator: { serviceWorker?: PushEnv["serviceWorker"] };
		PushManager?: unknown;
		Notification?: PushEnv["Notification"];
		isSecureContext: boolean;
		fetch: (url: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;
	};
	return {
		serviceWorker: g.navigator.serviceWorker,
		PushManager: g.PushManager,
		Notification: g.Notification,
		fetch: (url, init) => g.fetch(url, { credentials: "same-origin", ...init }),
		isSecureContext: g.isSecureContext,
	};
}
