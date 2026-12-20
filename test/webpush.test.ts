// M7b2: the Web Push crypto against RFC 8291 Appendix A, a round trip with the subscriber's side, VAPID, and the sender
// with a fake transport (no network).
import assert from "node:assert/strict";
import { createECDH, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createPush, PUSH_TTL_SECONDS, topicFor } from "../src/core/push.ts";
import {
	b64u,
	decryptPayload,
	encryptPayload,
	fromB64u,
	generateVapidKeys,
	vapidAuthorization,
} from "../src/core/webpush.ts";

const f = (text: string): Buffer => fromB64u(text) as Buffer;

test("RFC 8291 Appendix A: the example message encrypts to the published bytes", () => {
	const body = encryptPayload(
		Buffer.from("When I grow up, I want to be a watermelon"),
		f("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		f("BTBZMqHH6r4Tts7J_aSIgg"),
		{
			senderPrivateKey: f("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
			salt: f("DGv6ra1nlYgDCS1FRnbzlw"),
		},
	);
	assert.equal(
		b64u(body),
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
	);
	// and the subscriber's side of the same vector reads it back
	const plain = decryptPayload(
		body,
		f("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
		f("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		f("BTBZMqHH6r4Tts7J_aSIgg"),
	);
	assert.equal(plain.toString(), "When I grow up, I want to be a watermelon");
});

/** A throwaway subscriber. */
function subscriber() {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	const auth = Buffer.from(Array.from({ length: 16 }, (_, i) => i + 1));
	return { ecdh, p256dh: ecdh.getPublicKey(), auth };
}

test("round trip with random keys and salt", () => {
	const s = subscriber();
	const text = JSON.stringify({ kind: "reply", target: "pi" });
	const body = encryptPayload(Buffer.from(text), s.p256dh, s.auth);
	assert.equal(decryptPayload(body, s.ecdh.getPrivateKey(), s.p256dh, s.auth).toString(), text);
	assert.notEqual(
		b64u(body),
		b64u(encryptPayload(Buffer.from(text), s.p256dh, s.auth)),
		"fresh salt and key each time",
	);
	const tampered = Buffer.from(body);
	tampered[tampered.length - 1] ^= 1;
	assert.throws(() => decryptPayload(tampered, s.ecdh.getPrivateKey(), s.p256dh, s.auth));
});

test("VAPID: a signed ES256 token for the endpoint's origin, 12 h, with the subject and the public key", () => {
	const keys = generateVapidKeys();
	const header = vapidAuthorization(
		keys,
		"https://fcm.googleapis.com/fcm/send/abc",
		"mailto:a@b.co",
		1_000_000,
	);
	const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header) as RegExpExecArray;
	assert.equal(k, keys.publicKey);
	const [h, c, sig] = (t as string).split(".") as [string, string, string];
	assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), {
		typ: "JWT",
		alg: "ES256",
	});
	assert.deepEqual(JSON.parse(Buffer.from(c, "base64url").toString()), {
		aud: "https://fcm.googleapis.com",
		exp: 1000 + 43200,
		sub: "mailto:a@b.co",
	});
	const point = f(keys.publicKey);
	const pub = createPublicKey({
		format: "jwk",
		key: {
			kty: "EC",
			crv: "P-256",
			x: b64u(point.subarray(1, 33)),
			y: b64u(point.subarray(33, 65)),
		},
	});
	assert.equal(f(sig).length, 64);
	assert.ok(
		verify("sha256", Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, f(sig)),
	);
});

function setup(
	options: Parameters<typeof createPush>[0] extends infer O ? Partial<O> : never = {},
) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-push-"));
	const calls: { url: string; init: RequestInit }[] = [];
	let status = 201;
	const push = createPush({
		stateDir: dir,
		log: () => {},
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url, init });
			return new Response(null, { status });
		}) as unknown as typeof fetch,
		...options,
	});
	return { dir, push, calls, setStatus: (n: number) => (status = n) };
}
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/xyz";

test("the sender posts only {kind,target}, encrypted, with TTL, Urgency, Topic and VAPID; no redirects", async () => {
	const { dir, push, calls } = setup();
	try {
		const s = subscriber();
		push.subscribe({ endpoint: ENDPOINT, p256dh: b64u(s.p256dh), auth: b64u(s.auth) });
		push.notifier.notify({ kind: "approval", target: "room:r1", entryId: "5" });
		await push.idle();
		assert.equal(calls.length, 1);
		const { url, init } = calls[0] as (typeof calls)[0];
		assert.equal(url, ENDPOINT);
		assert.equal(init.method, "POST");
		assert.equal(init.redirect, "manual");
		assert.ok(init.signal);
		const headers = init.headers as Record<string, string>;
		assert.equal(headers.TTL, String(PUSH_TTL_SECONDS));
		assert.equal(headers.Urgency, "normal");
		assert.equal(headers.Topic, topicFor("room:r1"));
		assert.match(headers.Topic as string, /^[A-Za-z0-9_-]{1,32}$/);
		assert.equal(headers["Content-Encoding"], "aes128gcm");
		assert.match(headers.Authorization as string, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
		const plain = JSON.parse(
			decryptPayload(init.body as Buffer, s.ecdh.getPrivateKey(), s.p256dh, s.auth).toString(),
		);
		assert.deepEqual(plain, { kind: "approval", target: "room:r1" }, "exactly kind and target");
		assert.notEqual(topicFor("a"), topicFor("b"));
		assert.equal(topicFor("a"), topicFor("a"));
	} finally {
		await push.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("404 and 410 remove the subscription; other failures keep it and log only the host", async () => {
	const lines: string[] = [];
	const { dir, push, setStatus } = setup({
		subject: "mailto:owner@example.org",
		log: (line) => lines.push(line),
	});
	try {
		const s = subscriber();
		const sub = { endpoint: ENDPOINT, p256dh: b64u(s.p256dh), auth: b64u(s.auth) };
		push.subscribe(sub);
		setStatus(500);
		push.notifier.notify({ kind: "reply", target: "pi", entryId: "1" });
		await push.idle();
		assert.equal(push.count(), 1);
		assert.deepEqual(lines, ["pi-bot push: fcm.googleapis.com answered 500"]);
		for (const gone of [410, 404]) {
			push.subscribe(sub);
			setStatus(gone);
			push.notifier.notify({ kind: "reply", target: "pi", entryId: "2" });
			await push.idle();
			assert.equal(push.count(), 0, String(gone));
		}
		setStatus(302); // a redirect is a failure, never followed
		push.subscribe(sub);
		push.notifier.notify({ kind: "reply", target: "pi", entryId: "3" });
		await push.idle();
		assert.equal(push.count(), 1);
	} finally {
		await push.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a hung service is cut off by the timeout and does not throw", async () => {
	const lines: string[] = [];
	const { dir, push } = setup({
		subject: "mailto:owner@example.org",
		timeoutMs: 30,
		log: (line) => lines.push(line),
		fetch: ((_url: string, init: RequestInit) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			})) as unknown as typeof fetch,
	});
	// A real pending request holds the event loop open. The fake promise does not, and
	// AbortSignal.timeout() uses an unref'ed timer.
	const keepAlive = setInterval(() => {}, 1_000);
	try {
		const s = subscriber();
		push.subscribe({ endpoint: ENDPOINT, p256dh: b64u(s.p256dh), auth: b64u(s.auth) });
		push.notifier.notify({ kind: "reply", target: "pi", entryId: "1" });
		await push.idle();
		assert.equal(push.count(), 1);
		assert.equal(lines.length, 1);
		assert.match(lines[0] as string, /^pi-bot push: fcm\.googleapis\.com: \w+$/);
		assert.doesNotMatch(lines[0] as string, /xyz|\/fcm/);
	} finally {
		clearInterval(keepAlive);
		await push.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the VAPID key is made once (0600), reused after a restart, and subscriptions persist (0600)", async () => {
	const { dir, push } = setup();
	let again: ReturnType<typeof createPush> | undefined;
	try {
		const s = subscriber();
		push.subscribe({ endpoint: ENDPOINT, p256dh: b64u(s.p256dh), auth: b64u(s.auth) });
		for (const file of ["vapid.json", "push-subscriptions.json"])
			assert.equal(statSync(path.join(dir, file)).mode & 0o777, 0o600, file);
		again = createPush({ stateDir: dir, log: () => {} });
		assert.equal(again.publicKey, push.publicKey);
		assert.equal(again.count(), 1);
		assert.equal(f(push.publicKey).length, 65);
	} finally {
		await again?.close();
		await push.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a stored endpoint that is not allowed is never fetched (re-checked at send time)", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-push-"));
	let push: ReturnType<typeof createPush> | undefined;
	try {
		const s = subscriber();
		const bad = {
			endpoint: "https://evil.example.com/x",
			p256dh: b64u(s.p256dh),
			auth: b64u(s.auth),
			createdAt: 1,
		};
		const good = { ...bad, endpoint: ENDPOINT };
		writeFileSync(path.join(dir, "push-subscriptions.json"), JSON.stringify([bad, good]));
		const urls: string[] = [];
		push = createPush({
			stateDir: dir,
			log: () => {},
			fetch: (async (url: string) => {
				urls.push(url);
				return new Response(null, { status: 201 });
			}) as unknown as typeof fetch,
		});
		push.notifier.notify({ kind: "reply", target: "pi", entryId: "1" });
		await push.idle();
		assert.deepEqual(urls, [ENDPOINT]);
	} finally {
		await push?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("push payload forwards blockedKind and badgeCount without leaking secrets, and omits badgeCount on provider error", async () => {
	const { dir, push, calls } = setup({
		getBadgeCount: async () => 3,
	});
	try {
		const s = subscriber();
		push.subscribe({ endpoint: ENDPOINT, p256dh: b64u(s.p256dh), auth: b64u(s.auth) });
		push.notifier.notify({
			kind: "approval",
			target: "scout",
			entryId: "12",
			blockedKind: "auth",
		});
		await push.idle();
		assert.equal(calls.length, 1);
		const first = JSON.parse(
			decryptPayload(
				calls[0]?.init.body as Buffer,
				s.ecdh.getPrivateKey(),
				s.p256dh,
				s.auth,
			).toString(),
		);
		assert.deepEqual(first, {
			kind: "approval",
			target: "scout",
			blockedKind: "auth",
			badgeCount: 3,
		});

		// setBadgeCountProvider overrides and throwing omits badgeCount while still delivering push.
		push.setBadgeCountProvider(async () => {
			throw new Error("INTERNAL_DB_ERR");
		});
		push.notifier.notify({ kind: "error", target: "pi", entryId: "13" });
		await push.idle();
		assert.equal(calls.length, 2);
		const second = JSON.parse(
			decryptPayload(
				calls[1]?.init.body as Buffer,
				s.ecdh.getPrivateKey(),
				s.p256dh,
				s.auth,
			).toString(),
		);
		assert.deepEqual(second, { kind: "error", target: "pi" });
		assert.doesNotMatch(JSON.stringify(second), /INTERNAL_DB_ERR/);
	} finally {
		await push.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
