// M7b2: the browser side of Web Push (web/src/push.ts, open-target.ts) against fakes: no prompt without a call, the
// permission/subscribe/POST order, cleanup on refusal, unsubscribe on both sides.
import assert from "node:assert/strict";
import test from "node:test";
import {
	openTargetInHash,
	openTargetInMessage,
	parseOpenTarget,
} from "../../web/src/open-target.ts";
import {
	disablePush,
	enablePush,
	fromBase64Url,
	getStatus,
	iosNeedsInstall,
	loadPushWanted,
	type PushEnv,
	type PushSubscriptionLike,
	pushChangedInMessage,
	pushSupported,
	resubscribe,
	savePushWanted,
	toBase64Url,
} from "../../web/src/push.ts";

function fake(
	options: {
		permission?: "default" | "denied" | "granted";
		subscribed?: boolean;
		serverOk?: boolean;
		/** The VAPID byte the server's `GET /api/push/key` answers (the default 4, matching the fake keys). */
		serverKey?: number;
		/** The byte the browser's existing subscription was made with; absent = the browser tells us nothing. */
		existingKey?: number;
	} = {},
) {
	const log: string[] = [];
	const bytes = (n: number, v: number) => new Uint8Array(n).fill(v).buffer;
	function makeSub(keyByte: number | undefined): PushSubscriptionLike {
		return {
			endpoint: "https://fcm.googleapis.com/x",
			getKey: (name) => (name === "p256dh" ? bytes(65, 4) : bytes(16, 9)),
			unsubscribe: async () => {
				log.push("unsubscribe");
				current = null;
				return true;
			},
			...(keyByte === undefined ? {} : { options: { applicationServerKey: bytes(65, keyByte) } }),
		};
	}
	let current: PushSubscriptionLike | null = options.subscribed
		? makeSub(options.existingKey)
		: null;
	const env: PushEnv = {
		isSecureContext: true,
		PushManager: {},
		Notification: {
			permission: options.permission ?? "default",
			requestPermission: async () => {
				log.push("permission");
				return options.permission === "denied" ? "denied" : "granted";
			},
		},
		serviceWorker: {
			ready: Promise.resolve({
				pushManager: {
					getSubscription: async () => current,
					subscribe: async (o) => {
						log.push(
							`subscribe userVisibleOnly=${o.userVisibleOnly} key=${o.applicationServerKey.length}`,
						);
						current = makeSub(o.applicationServerKey[0]);
						return current;
					},
				},
			}),
		},
		fetch: async (url, init) => {
			log.push(`${init?.method ?? "GET"} ${url}${init?.body ? ` ${init.body}` : ""}`);
			return {
				ok: url === "/api/push/subscribe" ? options.serverOk !== false : true,
				status: 200,
				json: async () => ({
					publicKey: toBase64Url(new Uint8Array(65).fill(options.serverKey ?? 4).buffer),
				}),
			};
		},
	};
	return { env, log };
}

test("support needs a secure context, serviceWorker, PushManager and Notification", () => {
	const { env } = fake();
	assert.equal(pushSupported(env), true);
	for (const drop of ["serviceWorker", "PushManager", "Notification"] as const)
		assert.equal(pushSupported({ ...env, [drop]: undefined }), false, drop);
	assert.equal(pushSupported({ ...env, isSecureContext: false }), false);
});

test("getStatus never prompts and reports unsupported / denied / off / on", async () => {
	const base = fake();
	assert.equal(await getStatus({ ...base.env, PushManager: undefined }), "unsupported");
	assert.equal(await getStatus(fake({ permission: "denied" }).env), "denied");
	assert.equal(await getStatus(base.env), "off");
	assert.equal(await getStatus(fake({ subscribed: true }).env), "on");
	assert.deepEqual(base.log, [], "no permission request, no subscribe");
});

test("enablePush: permission, key, subscribe (userVisibleOnly), then POST with base64url keys", async () => {
	const { env, log } = fake();
	assert.equal(await enablePush(env), "on");
	assert.equal(log[0], "permission");
	assert.equal(log[1], "GET /api/push/key");
	assert.equal(log[2], "subscribe userVisibleOnly=true key=65");
	const posted = JSON.parse((log[3] as string).replace("POST /api/push/subscribe ", ""));
	assert.equal(posted.endpoint, "https://fcm.googleapis.com/x");
	assert.equal(fromBase64Url(posted.keys.p256dh).length, 65);
	assert.equal(fromBase64Url(posted.keys.auth).length, 16);
});

test("enablePush: a refused permission stops there; a refusing server undoes the subscription", async () => {
	const denied = fake({ permission: "denied" });
	assert.equal(await enablePush(denied.env), "denied");
	assert.deepEqual(denied.log, ["permission"]);
	const refused = fake({ serverOk: false });
	await assert.rejects(enablePush(refused.env), /refused/);
	assert.equal(refused.log.at(-1), "unsubscribe");
});

test("enablePush: a browser subscription made with an older VAPID key is dropped and made again (M7b2 review)", async () => {
	// The server's key is 9 now; the browser's subscription was made with 4 (a lost vapid.json). Reusing it would leave a
	// subscription this server can never encrypt for, so `enablePush` drops it and subscribes with the new key.
	const stale = fake({ subscribed: true, existingKey: 4, serverKey: 9 });
	assert.equal(await enablePush(stale.env), "on");
	const staleOrder = stale.log.map((line) => line.split(" ")[0]);
	assert.deepEqual(
		stale.log.filter((line) => !line.startsWith("subscription")),
		[
			"permission",
			"GET /api/push/key",
			"unsubscribe",
			"subscribe userVisibleOnly=true key=65",
			stale.log.find((line) => line.startsWith("POST /api/push/subscribe")),
		],
		`the old one goes before the new one (${staleOrder.join(",")})`,
	);

	// The same key: the subscription that is already there is kept and only reported (a browser never re-subscribes needlessly).
	const same = fake({ subscribed: true, existingKey: 4, serverKey: 4 });
	assert.equal(await enablePush(same.env), "on");
	assert.deepEqual(
		same.log.map((line) => line.split(" ").slice(0, 2).join(" ")),
		["permission", "GET /api/push/key", "POST /api/push/subscribe"],
		"no unsubscribe and no subscribe for the same key",
	);

	// A browser that cannot say which key its subscription has (`options` is not part of every implementation): drop and
	// subscribe again, rather than gamble on a subscription that may be dead for this server.
	const silent = fake({ subscribed: true, serverKey: 4 });
	assert.equal(await enablePush(silent.env), "on");
	assert.ok(silent.log.includes("unsubscribe"), "an unknown key is replaced, not trusted");
});

test("enablePush: a subscribe that throws on a stale subscription is retried after dropping it; a real refusal still throws", async () => {
	// A browser whose first `unsubscribe()` did not really take the old subscription away: the first `subscribe` throws
	// InvalidStateError, the stale one is still there, and one more attempt after dropping it again succeeds.
	const stubborn = stubbornBrowser({ unsubscribeTakesAt: 2 });
	assert.equal(await enablePush(stubborn.env), "on");
	// The key differs, so the old subscription is dropped first; that drop is refused by this fake, the first subscribe
	// throws, and the retry drops it again (which takes) and subscribes.
	assert.deepEqual(stubborn.log, [
		"GET /api/push/key",
		"unsubscribe",
		"subscribe:throw",
		"unsubscribe",
		"subscribe",
		"POST /api/push/subscribe",
	]);

	// It never takes: the error reaches the caller after one retry (the settings row shows it).
	const broken = stubbornBrowser({ unsubscribeTakesAt: 0 });
	await assert.rejects(enablePush(broken.env), /InvalidStateError/);
	assert.deepEqual(broken.log, [
		"GET /api/push/key",
		"unsubscribe",
		"subscribe:throw",
		"unsubscribe",
		"subscribe:throw",
	]);
});

/**
 * A fake browser with a subscription made with another VAPID key that `unsubscribe()` only removes on the given call
 * (`unsubscribeTakesAt`: 0 = never); `subscribe` throws `InvalidStateError` while it is there, as Chrome does.
 */
function stubbornBrowser(options: { unsubscribeTakesAt: number }) {
	const log: string[] = [];
	const make = (): PushSubscriptionLike => ({
		endpoint: "https://fcm.googleapis.com/x",
		getKey: (name) => new Uint8Array(name === "p256dh" ? 65 : 16).fill(4).buffer,
		unsubscribe: async () => {
			log.push("unsubscribe");
			unsubscribes++;
			if (unsubscribes === options.unsubscribeTakesAt) current = null;
			return true;
		},
		options: { applicationServerKey: new Uint8Array(65).fill(7).buffer },
	});
	let unsubscribes = 0;
	let current: PushSubscriptionLike | null = make();
	const registration = {
		pushManager: {
			getSubscription: async () => current,
			subscribe: async () => {
				if (current) {
					log.push("subscribe:throw");
					throw new Error("InvalidStateError: a subscription with another key exists");
				}
				log.push("subscribe");
				current = make();
				return current;
			},
		},
	};
	const env: PushEnv = {
		isSecureContext: true,
		PushManager: {},
		Notification: { permission: "default", requestPermission: async () => "granted" },
		serviceWorker: { ready: Promise.resolve(registration) },
		fetch: async (url, init) => {
			log.push(`${init?.method ?? "GET"} ${url}`);
			return {
				ok: true,
				status: 200,
				json: async () => ({ publicKey: toBase64Url(new Uint8Array(65).fill(4).buffer) }),
			};
		},
	};
	return { env, log };
}

test("resubscribe: no prompt, and only for a browser that already allows notifications", async () => {
	// The worker's `pushsubscriptionchange` (M7c): subscribe again without asking, since the permission is already given.
	const env = fake({ permission: "granted" });
	assert.equal(await resubscribe(env.env), "on");
	assert.deepEqual(
		env.log.map((line) => line.split(" ")[0]),
		["GET", "subscribe", "POST"],
		"no permission request: the browser granted it already",
	);
	assert.equal(await resubscribe(fake({ permission: "denied" }).env), "denied");
	assert.equal(await resubscribe(fake({ permission: "default" }).env), "off");
	assert.deepEqual(fake({ permission: "default" }).log, [], "nothing is asked without a grant");
});

test("the worker's rotation message and this device's own choice are read as plain values", () => {
	assert.equal(pushChangedInMessage({ type: "pot-push-changed" }), true);
	for (const bad of [null, "pot-push-changed", {}, { type: "pot-open" }, 5])
		assert.equal(pushChangedInMessage(bad), false, JSON.stringify(bad));
	const store = new Map<string, string>();
	const fake_ = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
	};
	assert.equal(loadPushWanted(fake_), false, "off until the owner turns it on here");
	savePushWanted(true, fake_);
	assert.equal(loadPushWanted(fake_), true);
	savePushWanted(false, fake_);
	assert.equal(loadPushWanted(fake_), false);
	const blocked = {
		getItem: () => {
			throw new Error("blocked");
		},
		setItem: () => {
			throw new Error("blocked");
		},
	};
	assert.equal(loadPushWanted(blocked), false);
	savePushWanted(true, blocked); // no throw: a blocked store loses the choice, nothing else
	assert.equal(loadPushWanted(undefined), false);
});

test("iosNeedsInstall: an iPhone/iPad tab, not the Home Screen app", () => {
	const iphone = { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari" };
	assert.equal(iosNeedsInstall(iphone, false), true);
	assert.equal(iosNeedsInstall(iphone, true), false, "the Home Screen app may push");
	assert.equal(iosNeedsInstall({ ...iphone, standalone: true }, false), false);
	assert.equal(
		iosNeedsInstall({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)" }, false),
		false,
	);
	assert.equal(iosNeedsInstall({}, false), false);
});

test("disablePush unsubscribes on the server and in the browser", async () => {
	const { env, log } = fake({ subscribed: true });
	assert.equal(await disablePush(env), "off");
	assert.deepEqual(log, [
		'POST /api/push/unsubscribe {"endpoint":"https://fcm.googleapis.com/x"}',
		"unsubscribe",
	]);
	assert.equal(await getStatus(env), "off");
});

test("open targets: only a bot address or room:r<n>, from a hash or a worker message", () => {
	assert.deepEqual(parseOpenTarget("scout"), { kind: "bot", slug: "scout" });
	assert.deepEqual(parseOpenTarget("room:r12"), { kind: "room", id: "r12" });
	for (const bad of [
		"",
		"Scout",
		"room:",
		"room:x",
		"a/b",
		"https://x",
		"1bot",
		"a".repeat(33),
		5,
		null,
	])
		assert.equal(parseOpenTarget(bad), undefined, String(bad));
	assert.deepEqual(openTargetInHash("#/open/room%3Ar1"), { kind: "room", id: "r1" });
	assert.equal(openTargetInHash("#/open/%E0%A4%A"), undefined);
	assert.equal(openTargetInHash("#/settings/general"), undefined);
	assert.deepEqual(openTargetInMessage({ type: "pot-open", target: "scout" }), {
		kind: "bot",
		slug: "scout",
	});
	assert.equal(openTargetInMessage({ type: "other", target: "scout" }), undefined);
	assert.equal(openTargetInMessage("scout"), undefined);
});
