// M7b2: /api/push/{key,subscribe,unsubscribe}: session and Origin rules, the endpoint allowlist (the SSRF defence), key
// shapes, the cap, dedupe and persistence across a restart.
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parsePushHosts, parsePushSubject } from "../../src/core/push.ts";
import { b64u } from "../../src/core/webpush.ts";
import { withServer } from "./helpers.ts";

function keys() {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(Buffer.alloc(16, 7)) };
}
const GOOD = "https://fcm.googleapis.com/fcm/send/abc";

test("key: the public key only; 401 without the cookie", async () => {
	await withServer(async (h) => {
		const reply = await h.get("/api/push/key");
		assert.equal(reply.status, 200);
		assert.deepEqual(Object.keys(reply.json), ["publicKey"]);
		assert.equal(Buffer.from(reply.json.publicKey, "base64url").length, 65);
		assert.equal((await h.request("GET", "/api/push/key", { cookie: false })).status, 401);
		assert.doesNotMatch(reply.text, /"d"/);
	});
});

test("subscribe/unsubscribe need the cookie and a same-origin JSON request", async () => {
	await withServer(async (h) => {
		const body = { endpoint: GOOD, keys: keys() };
		for (const path of ["/api/push/subscribe", "/api/push/unsubscribe"])
			assert.equal((await h.request("POST", path, { body, cookie: false })).status, 401, path);
		const noOrigin = await h.request("POST", "/api/push/subscribe", {
			body,
			headers: { Origin: undefined },
		});
		assert.equal(noOrigin.status, 403);
		const foreign = await h.request("POST", "/api/push/subscribe", {
			body,
			headers: { Origin: "https://evil.example" },
		});
		assert.equal(foreign.status, 403);
		assert.equal(
			(
				await h.request("POST", "/api/push/subscribe", {
					body,
					headers: { "Content-Type": "text/plain" },
				})
			).status,
			415,
		);
		assert.equal(h.bot.push.count(), 0);
		assert.equal((await h.post("/api/push/subscribe", body)).status, 200);
		assert.equal(h.bot.push.count(), 1);
	});
});

test("endpoints outside the push services are refused: http, private IPs, userinfo, look-alikes, ports", async () => {
	await withServer(async (h) => {
		const bad = [
			"http://fcm.googleapis.com/fcm/send/abc",
			"https://127.0.0.1/x",
			"https://localhost/x",
			"https://10.0.0.5/x",
			"https://192.168.1.1/x",
			"https://[::1]/x",
			"https://169.254.169.254/latest/meta-data",
			"https://user:pw@fcm.googleapis.com/x",
			"https://fcm.googleapis.com@evil.com/x",
			"https://fcm.googleapis.com.evil.com/x",
			"https://evilfcm.googleapis.com/x",
			"https://notfcm.googleapis.com/x",
			"https://push.apple.com/x", // *.push.apple.com needs a label in front
			"https://evil.com/?h=fcm.googleapis.com",
			"https://fcm.googleapis.com:8443/x",
			"https://updates.push.services.mozilla.com.evil.com/",
			"ftp://fcm.googleapis.com/x",
			"file:///etc/passwd",
			"//fcm.googleapis.com/x",
			"not a url",
			"",
			`https://fcm.googleapis.com/${"a".repeat(2100)}`,
		];
		for (const endpoint of bad) {
			const reply = await h.post("/api/push/subscribe", { endpoint, keys: keys() });
			assert.equal(reply.status, 400, endpoint.slice(0, 60));
		}
		const good = [
			GOOD,
			"https://updates.push.services.mozilla.com/wpush/v2/x",
			"https://a.push.services.mozilla.com/x",
			"https://web.push.apple.com/x",
			"https://x.push.apple.com/x",
			"https://wns2-par02p.notify.windows.com/x",
			"https://FCM.googleapis.com:443/x",
		];
		for (const endpoint of good) {
			assert.equal(
				(await h.post("/api/push/subscribe", { endpoint, keys: keys() })).status,
				200,
				endpoint,
			);
		}
		assert.equal(h.bot.push.count(), good.length);
	});
});

test("key and field validation", async () => {
	await withServer(async (h) => {
		const k = keys();
		const cases: [string, unknown][] = [
			["no keys", { endpoint: GOOD }],
			["keys not an object", { endpoint: GOOD, keys: "x" }],
			["unknown field", { endpoint: GOOD, keys: k, extra: 1 }],
			["unknown key field", { endpoint: GOOD, keys: { ...k, extra: 1 } }],
			["short p256dh", { endpoint: GOOD, keys: { ...k, p256dh: k.p256dh.slice(0, 80) } }],
			["p256dh padded", { endpoint: GOOD, keys: { ...k, p256dh: `${k.p256dh}=` } }],
			[
				"p256dh not on the curve",
				{
					endpoint: GOOD,
					keys: { ...k, p256dh: b64u(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])) },
				},
			],
			["p256dh compressed", { endpoint: GOOD, keys: { ...k, p256dh: b64u(Buffer.alloc(65, 2)) } }],
			["auth 15 bytes", { endpoint: GOOD, keys: { ...k, auth: b64u(Buffer.alloc(15)) } }],
			["auth bad alphabet", { endpoint: GOOD, keys: { ...k, auth: "!".repeat(22) } }],
			["endpoint number", { endpoint: 5, keys: k }],
		];
		for (const [name, body] of cases)
			assert.equal((await h.post("/api/push/subscribe", body)).status, 400, name);
		assert.equal(h.bot.push.count(), 0);
	});
});

test("dedupe by endpoint, the cap, unsubscribe, and persistence across a restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-push-api-"));
	try {
		await withServer(
			async (h) => {
				await h.post("/api/push/subscribe", { endpoint: GOOD, keys: keys() });
				await h.post("/api/push/subscribe", { endpoint: GOOD, keys: keys() });
				assert.equal(h.bot.push.count(), 1);
				for (let i = 1; i < 20; i++)
					assert.equal(
						(
							await h.post("/api/push/subscribe", {
								endpoint: `https://fcm.googleapis.com/${i}`,
								keys: keys(),
							})
						).status,
						200,
					);
				assert.equal(h.bot.push.count(), 20);
				const over = await h.post("/api/push/subscribe", {
					endpoint: "https://fcm.googleapis.com/over",
					keys: keys(),
				});
				assert.equal(over.status, 409);
				assert.equal(
					(await h.post("/api/push/subscribe", { endpoint: GOOD, keys: keys() })).status,
					200,
					"known endpoint still updates at the cap",
				);
			},
			{ dataDir },
		);
		let publicKey = "";
		await withServer(
			async (h) => {
				assert.equal(h.bot.push.count(), 20, "survived the restart");
				publicKey = (await h.get("/api/push/key")).json.publicKey;
				const gone = await h.post("/api/push/unsubscribe", { endpoint: GOOD });
				assert.deepEqual(gone.json, { ok: true, removed: true });
				assert.deepEqual((await h.post("/api/push/unsubscribe", { endpoint: GOOD })).json, {
					ok: true,
					removed: false,
				});
				assert.equal((await h.post("/api/push/unsubscribe", { endpoint: GOOD, x: 1 })).status, 400);
				assert.equal((await h.post("/api/push/unsubscribe", {})).status, 400);
			},
			{ dataDir },
		);
		await withServer(
			async (h) => {
				assert.equal(h.bot.push.count(), 19);
				assert.equal((await h.get("/api/push/key")).json.publicKey, publicKey, "same VAPID key");
			},
			{ dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a request can never widen the allowlist; only the explicit test option can", async () => {
	await withServer(async (h) => {
		const reply = await h.post("/api/push/subscribe", {
			endpoint: "http://127.0.0.1:9/x",
			keys: keys(),
			allow: true,
		});
		assert.equal(reply.status, 400);
		assert.equal(h.bot.push.count(), 0);
	}, {});
	await withServer(
		async (h) => {
			assert.equal(
				(await h.post("/api/push/subscribe", { endpoint: "http://127.0.0.1:9/x", keys: keys() }))
					.status,
				200,
			);
		},
		{ push: { testAllowEndpoint: (url) => url.hostname === "127.0.0.1" } },
	);
});

test("PI_BOT_PUSH_HOSTS and PI_BOT_PUSH_SUBJECT parsing", () => {
	assert.deepEqual(parsePushHosts(" push.example.org, *.up.example.net ,"), [
		"push.example.org",
		"*.up.example.net",
	]);
	assert.deepEqual(parsePushHosts(undefined), []);
	for (const bad of ["127.0.0.1", "localhost", "http://x.com", "a b.com", "*.*.com", "*.1.2"])
		assert.throws(() => parsePushHosts(bad), bad);
	assert.equal(parsePushSubject("mailto:me@mine.org"), "mailto:me@mine.org");
	assert.equal(parsePushSubject("https://mine.org/contact"), "https://mine.org/contact");
	assert.equal(parsePushSubject("https://mine.org"), "https://mine.org");
	assert.match(parsePushSubject(undefined), /^mailto:/);
	assert.throws(() => parsePushSubject("http://x.org"));
	assert.throws(() => parsePushSubject("me@mine.org"));
	assert.throws(() => parsePushSubject("https://mine.org/a b"));
	assert.throws(() => parsePushSubject("https://mine.org\nExecStart=/bin/evil"));
	assert.throws(() => parsePushSubject("https://mine.org/\x00foo"));
	assert.throws(() => parsePushSubject("https://exa<mple.org"));
});

test("createPush logs a placeholder VAPID subject warning once on subscribe, silent with a real subject", async () => {
	const { createECDH, randomBytes } = await import("node:crypto");
	const { createPush, DEFAULT_PUSH_SUBJECT } = await import("../../src/core/push.ts");
	const { tempDir } = await import("./helpers.ts");
	const makeSub = (suffix: string) => {
		const ecdh = createECDH("prime256v1");
		ecdh.generateKeys();
		return {
			endpoint: `https://web.push.apple.com/sub/${suffix}`,
			p256dh: ecdh.getPublicKey().toString("base64url"),
			auth: randomBytes(16).toString("base64url"),
		};
	};
	const dirDefault = tempDir();
	const dirReal = tempDir();
	let pushDefault: ReturnType<typeof createPush> | undefined;
	let pushReal: ReturnType<typeof createPush> | undefined;
	try {
		const warnings: string[] = [];
		pushDefault = createPush({
			stateDir: dirDefault,
			subject: DEFAULT_PUSH_SUBJECT,
			log: (line) => warnings.push(line),
		});
		assert.equal(warnings.length, 0, "silent with zero subscriptions");
		pushDefault.subscribe(makeSub("one"));
		pushDefault.subscribe(makeSub("two"));
		assert.equal(warnings.length, 1, "warned once");
		assert.match(warnings[0] ?? "", /PI_BOT_PUSH_SUBJECT/);

		const realWarnings: string[] = [];
		pushReal = createPush({
			stateDir: dirReal,
			subject: "mailto:owner@example.org",
			log: (line) => realWarnings.push(line),
		});
		pushReal.subscribe(makeSub("three"));
		assert.equal(realWarnings.length, 0);
	} finally {
		await pushDefault?.close();
		await pushReal?.close();
		rmSync(dirDefault, { recursive: true, force: true });
		rmSync(dirReal, { recursive: true, force: true });
	}
});
