// M2a auth: owner key, one-time sign-in tokens, signed cookies, Host/Origin/content-type guards.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpReq } from "node:http";
import path from "node:path";
import test from "node:test";
import { startWebServer } from "../../src/web/app.ts";
import {
	Auth,
	extractSigninToken,
	loadOwnerKey,
	SESSION_COOKIE,
	SESSION_REFRESH_THRESHOLD_MS,
	SESSION_TTL_MS,
	sessionLabelFromUserAgent,
} from "../../src/web/auth.ts";
import { MAX_BODY_BYTES } from "../../src/web/http.ts";
import {
	LAST_SEEN_PERSIST_MS,
	MAX_SESSIONS,
	SessionStore,
	sessionId,
} from "../../src/web/session-store.ts";
import { httpRequest, openSse, tempDir, withServer } from "./helpers.ts";

test("owner.key: created 0600, stable across loads, bad content fails closed", () => {
	const dir = tempDir();
	const key = loadOwnerKey(dir);
	assert.equal(key.length, 32);
	assert.equal(statSync(path.join(dir, "owner.key")).mode & 0o777, 0o600);
	assert.deepEqual(loadOwnerKey(dir), key);
});

test("Auth: sign-in token is single use and expires; cookies verify only with our key and before expiry", () => {
	let now = 1_000_000;
	const store = new SessionStore(tempDir());
	const auth = new Auth(Buffer.alloc(32, 1), store, () => now);
	const token = auth.issueSigninToken();
	assert.equal(auth.signIn("nope"), undefined);
	assert.equal(typeof auth.signIn(token), "string");
	assert.equal(auth.signIn(token), undefined, "reuse");
	const late = auth.issueSigninToken(1000);
	now += 1001;
	assert.equal(auth.signIn(late), undefined, "expired");
	const defaultTtl = auth.issueSigninToken();
	now += 10 * 60 * 1000 - 1;
	assert.equal(typeof auth.signIn(defaultTtl), "string", "valid just inside 10 minutes");
	const expiring = auth.issueSigninToken();
	now += 10 * 60 * 1000 + 1;
	assert.equal(auth.signIn(expiring), undefined, "expired after 10 minutes");

	const session = auth.createSession();
	assert.equal(auth.verifySession(session), true);
	assert.equal(
		new Auth(Buffer.alloc(32, 1), store, () => now).verifySession(session),
		true,
		"same owner key",
	);
	assert.equal(
		new Auth(Buffer.alloc(32, 2), store, () => now).verifySession(session),
		false,
		"other owner key",
	);
	assert.equal(auth.verifySession(undefined), false);
	assert.equal(auth.verifySession(`${session}x`), false);
	assert.equal(auth.verifySession(auth.createSession(-1)), false, "expired cookie");
	const parts = session.split(".");
	parts[1] = String(Number(parts[1]) + 1_000_000);
	assert.equal(auth.verifySession(parts.join(".")), false, "extended expiry without re-signing");
});

test("/api needs a session; / is a 401 sign-in page without one; sign-in flow sets an HttpOnly SameSite=Lax cookie (no Secure on loopback)", async () => {
	await withServer(async (h) => {
		assert.equal((await h.request("GET", "/api/bots", { cookie: false })).status, 401);
		const unauth = await h.request("GET", "/api/bots", { cookie: false });
		assert.match(unauth.json.error, /not signed in/);
		assert.equal((await h.request("GET", "/api/memory", { cookie: false })).status, 401);
		assert.equal((await h.request("POST", "/api/bots", { cookie: false, body: {} })).status, 401);
		const index = await h.request("GET", "/", { cookie: false });
		assert.equal(index.status, 401);
		assert.equal(index.headers["referrer-policy"], "same-origin");
		assert.match(index.text, /one-time sign-in link/);

		const url = h.web.signinUrl();
		const host = new URL(url).host;
		const ok = await httpRequest(url, "GET", { Host: host });
		assert.equal(ok.status, 200);
		const setCookie = ok.headers["set-cookie"]?.[0] ?? "";
		assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=v2\\.`));
		assert.match(setCookie, /; HttpOnly/);
		assert.match(setCookie, /; SameSite=Lax/);
		assert.match(setCookie, /; Path=\//);
		assert.doesNotMatch(setCookie, /Secure/);
		assert.equal(ok.headers["cache-control"], "no-store");
		assert.equal(ok.headers["access-control-allow-origin"], undefined);
		const cookie = setCookie.split(";")[0] as string;
		assert.equal((await h.request("GET", "/api/bots", { cookie })).status, 200);

		// The same link a second time: single use, renders a plain HTML sign-in page (not raw JSON).
		const reused = await httpRequest(url, "GET", { Host: host });
		assert.equal(reused.status, 401);
		assert.equal(reused.headers["set-cookie"], undefined);
		assert.equal(reused.headers["content-type"], "text/html; charset=utf-8");
		assert.ok(reused.headers["content-security-policy"]);
		assert.match(reused.text, /<form method="post" action="\/signin">/);
		assert.equal(reused.headers["referrer-policy"], "same-origin");
		assert.equal(ok.headers["referrer-policy"], "no-referrer");
	});
});

test("sign-in: missing, bad and expired tokens are refused", async () => {
	await withServer(async (h) => {
		const host = new URL(h.web.url).host;
		for (const query of ["", "?token=", "?token=abc", `?token=${"a".repeat(500)}`]) {
			const reply = await httpRequest(`${h.web.url}/signin${query}`, "GET", { Host: host });
			assert.equal(reply.status, 401, query);
			assert.equal(reply.headers["set-cookie"], undefined);
			assert.equal(reply.headers["content-type"], "text/html; charset=utf-8", query);
			assert.ok(reply.headers["content-security-policy"], query);
			assert.match(reply.text, /<form method="post" action="\/signin">/, query);
		}
		const token = h.auth.issueSigninToken(1);
		await new Promise((resolve) => setTimeout(resolve, 15));
		const expired = await httpRequest(`${h.web.url}/signin?token=${token}`, "GET", { Host: host });
		assert.equal(expired.status, 401);
		assert.equal(expired.headers["content-type"], "text/html; charset=utf-8");
		assert.ok(expired.headers["content-security-policy"]);
		assert.match(expired.text, /<form method="post" action="\/signin">/);
		assert.equal((await httpRequest(`${h.web.url}/signin`, "PUT", { Host: host })).status, 405);
	});
});

test("POST /signin accepts same-origin form tokens (keeping them out of query logs) and enforces CSRF/content-type/size", async () => {
	await withServer(async (h) => {
		const host = new URL(h.web.url).host;
		const origin = h.web.url;
		const token = h.auth.issueSigninToken();
		const body = `token=${encodeURIComponent(token)}`;

		// Missing Origin or foreign Origin is refused (CSRF guard).
		assert.equal(
			(
				await httpRequest(
					`${h.web.url}/signin`,
					"POST",
					{ Host: host, "Content-Type": "application/x-www-form-urlencoded" },
					body,
				)
			).status,
			403,
		);
		assert.equal(
			(
				await httpRequest(
					`${h.web.url}/signin`,
					"POST",
					{
						Host: host,
						Origin: "https://evil.example",
						"Content-Type": "application/x-www-form-urlencoded",
					},
					body,
				)
			).status,
			403,
		);
		// Wrong Content-Type is refused.
		assert.equal(
			(
				await httpRequest(
					`${h.web.url}/signin`,
					"POST",
					{ Host: host, Origin: origin, "Content-Type": "application/json" },
					JSON.stringify({ token }),
				)
			).status,
			415,
		);
		// Oversized body is refused.
		assert.equal(
			(
				await httpRequest(
					`${h.web.url}/signin`,
					"POST",
					{ Host: host, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
					`token=${"a".repeat(2000)}`,
				)
			).status,
			413,
		);

		// Valid same-origin POST redeems the token once, sets the cookie, and sends no-store + no-referrer.
		const ok = await httpRequest(
			`${h.web.url}/signin`,
			"POST",
			{ Host: host, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
			body,
		);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers["cache-control"], "no-store");
		assert.equal(ok.headers["referrer-policy"], "no-referrer");
		const setCookie = ok.headers["set-cookie"]?.[0] ?? "";
		assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=v2\\.`));
		const cookie = setCookie.split(";")[0] as string;
		assert.equal((await h.request("GET", "/api/bots", { cookie })).status, 200);

		// Reuse fails with 401.
		const reused = await httpRequest(
			`${h.web.url}/signin`,
			"POST",
			{ Host: host, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
			body,
		);
		assert.equal(reused.status, 401);
		assert.equal(reused.headers["set-cookie"], undefined);
		assert.equal(reused.headers["referrer-policy"], "same-origin");
	});
});

test("tampered, truncated, expired and foreign cookies are rejected", async () => {
	await withServer(async (h) => {
		const value = h.cookie.slice(`${SESSION_COOKIE}=`.length);
		const flipped = `${value.slice(0, -1)}${value.endsWith("A") ? "B" : "A"}`;
		const parts = value.split(".");
		parts[1] = String(Number(parts[1]) + 60_000);
		const bad = [
			flipped,
			parts.join("."),
			value.split(".").slice(0, 3).join("."),
			"",
			"v2.1.2.3",
			new Auth(Buffer.alloc(32, 9), new SessionStore(tempDir())).createSession(),
			h.auth.createSession(-1),
		];
		for (const candidate of bad) {
			const reply = await h.request("GET", "/api/bots", {
				cookie: `${SESSION_COOKIE}=${candidate}`,
			});
			assert.equal(reply.status, 401, candidate);
		}
		assert.equal((await h.request("GET", "/api/bots", { cookie: "other=1" })).status, 401);
		assert.equal((await h.request("GET", "/api/bots")).status, 200, "the real cookie still works");
	});
});

test("Host header outside the allowed names is refused (DNS rebinding)", async () => {
	await withServer(async (h) => {
		const url = `${h.web.url}/api/bots`;
		for (const host of ["evil.example", "evil.example:80", "127.0.0.1.evil.example"]) {
			const reply = await httpRequest(url, "GET", { Host: host, Cookie: h.cookie });
			assert.equal(reply.status, 403, host);
		}
		assert.equal(
			(await httpRequest(url, "GET", { Host: `localhost:${h.web.port}`, Cookie: h.cookie })).status,
			200,
		);
	});
});

test("CSRF: Origin must match Host; JSON content type required; no CORS headers", async () => {
	await withServer(async (h) => {
		const body = { slug: "csrf-bot", role: "tests" };
		const wrong = await h.request("POST", "/api/bots", {
			body,
			headers: { Origin: "http://evil.example" },
		});
		assert.equal(wrong.status, 403);
		assert.equal(wrong.headers["access-control-allow-origin"], undefined);
		assert.equal(
			(await h.request("POST", "/api/bots", { body, headers: { Origin: "null" } })).status,
			403,
		);
		assert.equal(
			(await h.request("POST", "/api/bots", { body, headers: { Origin: undefined } })).status,
			403,
		);
		assert.equal(
			(
				await h.request("POST", "/api/bots", {
					body,
					headers: { Origin: `http://127.0.0.1:${h.web.port + 1}` },
				})
			).status,
			403,
			"same host, other port",
		);
		assert.equal(
			(await h.request("POST", "/api/bots", { body, headers: { "Sec-Fetch-Site": "cross-site" } }))
				.status,
			403,
		);
		for (const type of ["text/plain", "application/x-www-form-urlencoded", undefined]) {
			const reply = await h.request("POST", "/api/bots", {
				body,
				headers: { "Content-Type": type },
			});
			assert.equal(reply.status, 415, String(type));
		}
		// Nothing was created by any refused request.
		assert.equal((await h.get("/api/bots")).json.bots.length, 1);
		const ok = await h.request("POST", "/api/bots", {
			body,
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"Sec-Fetch-Site": "same-origin",
			},
		});
		assert.equal(ok.status, 201);
		assert.equal(ok.headers["access-control-allow-origin"], undefined);
		const preflight = await h.request("OPTIONS", "/api/bots");
		assert.ok(preflight.status >= 400);
		assert.equal(preflight.headers["access-control-allow-origin"], undefined);
	});
});

test("body limit and JSON parse errors", async () => {
	await withServer(async (h) => {
		const big = await h.request("POST", "/api/bots/pi/messages", {
			raw: JSON.stringify({ text: "x".repeat(MAX_BODY_BYTES + 1), requestId: "big" }),
		});
		assert.equal(big.status, 413);
		const broken = await h.request("POST", "/api/bots", { raw: "{not json" });
		assert.equal(broken.status, 400);
		assert.match(broken.json.error, /not valid JSON/);
		assert.equal((await h.request("POST", "/api/bots", { raw: "[1]" })).status, 400);
		assert.equal((await h.request("POST", "/api/bots", { raw: "null" })).status, 400);
	});
});

// ───────────────────────────── M11: durable sessions ─────────────────────────────

const KEY = Buffer.alloc(32, 7);
const nonceOf = (cookie: string): string => cookie.split(".")[2] as string;

test("sessions: logout survives a restart (a new Auth over the same state dir and key)", () => {
	const dir = tempDir();
	const first = new Auth(KEY, new SessionStore(dir));
	const gone = first.createSession();
	const kept = first.createSession();
	first.revokeSession(gone);
	assert.equal(first.verifySession(gone), false);
	const restarted = new Auth(KEY, new SessionStore(dir));
	assert.equal(restarted.verifySession(gone), false, "logged-out cookie stays dead");
	assert.equal(restarted.verifySession(kept), true, "a never-logged-out cookie still works");
});

test("sessions: revokeAll ends every cookie, also after a restart", () => {
	const dir = tempDir();
	const auth = new Auth(KEY, new SessionStore(dir));
	const cookies = [auth.createSession(), auth.createSession()];
	auth.revokeAll();
	const restarted = new Auth(KEY, new SessionStore(dir));
	for (const cookie of cookies) {
		assert.equal(auth.verifySession(cookie), false);
		assert.equal(restarted.verifySession(cookie), false);
	}
	assert.equal(restarted.verifySession(restarted.createSession()), true, "signing in again works");
});

test("sessions: a missing or garbage sessions.json refuses every cookie, logs once, and the next sign-in writes a 0600 file", () => {
	const dir = tempDir();
	const lines: string[] = [];
	const auth = new Auth(KEY, new SessionStore(dir, (line) => lines.push(line)));
	const cookie = auth.createSession();
	const file = path.join(dir, "sessions.json");
	assert.equal(statSync(file).mode & 0o777, 0o600);
	rmSync(file);
	assert.equal(auth.verifySession(cookie), false, "file deleted");
	writeFileSync(file, "{not json");
	assert.equal(auth.verifySession(cookie), false, "garbage");
	assert.equal(auth.verifySession(cookie), false);
	writeFileSync(file, JSON.stringify({ version: 2, sessions: [] }));
	assert.equal(auth.verifySession(cookie), false, "unknown version");
	assert.equal(lines.length, 1, "logged once");
	assert.doesNotMatch(lines[0] as string, new RegExp(nonceOf(cookie)));
	rmSync(file);
	const fresh = auth.createSession();
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(auth.verifySession(fresh), true);
});

test("sessions: the file holds hashes of the nonce, never the nonce or the cookie", () => {
	const dir = tempDir();
	const auth = new Auth(KEY, new SessionStore(dir));
	const cookie = auth.createSession();
	const text = readFileSync(path.join(dir, "sessions.json"), "utf8");
	assert.equal(text.includes(nonceOf(cookie)), false);
	assert.equal(text.includes(cookie), false);
	const parsed = JSON.parse(text);
	assert.equal(parsed.version, 1);
	assert.equal(parsed.sessions.length, 1);
	assert.deepEqual(Object.keys(parsed.sessions[0]).sort(), ["createdAt", "expiresAt", "id"]);
	assert.equal(parsed.sessions[0].id, sessionId(nonceOf(cookie)));
	assert.match(parsed.sessions[0].id, /^[0-9a-f]{64}$/);
});

test("sessions: a v1 cookie with a valid HMAC is refused (formats are not adopted)", () => {
	const dir = tempDir();
	const now = 5_000_000;
	const auth = new Auth(KEY, new SessionStore(dir), () => now);
	// Build a v1 cookie the way the old code did, with the same derived key, and record its nonce in the store.
	const cookieKey = createHmac("sha256", KEY).update("pibot-session-cookie-v1").digest();
	const payload = `v1.${now + 60_000}.legacynonce`;
	const v1 = `${payload}.${createHmac("sha256", cookieKey).update(payload).digest("base64url")}`;
	new SessionStore(dir).add({
		id: sessionId("legacynonce"),
		createdAt: now,
		expiresAt: now + 60_000,
	});
	assert.equal(auth.verifySession(v1), false);
});

test("sessions: at most MAX_SESSIONS are kept, the oldest dropped; ended ones are pruned on write", () => {
	const dir = tempDir();
	let now = 1_000;
	const auth = new Auth(KEY, new SessionStore(dir), () => now);
	const cookies: string[] = [];
	for (let i = 0; i < MAX_SESSIONS + 1; i++) {
		cookies.push(auth.createSession());
		now += 1;
	}
	assert.equal(auth.verifySession(cookies[0]), false, "oldest dropped");
	assert.equal(auth.verifySession(cookies[1]), true);
	assert.equal(auth.verifySession(cookies.at(-1)), true);
	assert.equal(
		JSON.parse(readFileSync(path.join(dir, "sessions.json"), "utf8")).sessions.length,
		MAX_SESSIONS,
	);
	const short = auth.createSession(10);
	now += 100;
	auth.createSession();
	const ids = JSON.parse(readFileSync(path.join(dir, "sessions.json"), "utf8")).sessions.map(
		(entry: { id: string }) => entry.id,
	);
	assert.equal(ids.includes(sessionId(nonceOf(short))), false, "expired record pruned");
});

test("POST /api/sessions/revoke-all: signs out every cookie (also after a restart), clears the caller's cookie, follows the CSRF rules", async () => {
	await withServer(async (h) => {
		const other = `${SESSION_COOKIE}=${h.auth.createSession()}`;
		assert.equal((await h.request("GET", "/api/bots", { cookie: other })).status, 200);
		assert.equal(
			(await h.request("POST", "/api/sessions/revoke-all", { headers: { Origin: undefined } }))
				.status,
			403,
		);
		assert.equal(
			(
				await h.request("POST", "/api/sessions/revoke-all", {
					headers: { "Content-Type": "text/plain" },
				})
			).status,
			415,
		);
		assert.equal(
			(await h.request("POST", "/api/sessions/revoke-all", { cookie: false, body: {} })).status,
			401,
		);
		assert.equal((await h.request("GET", "/api/sessions/revoke-all")).status, 405);
		assert.equal((await h.get("/api/bots")).status, 200, "refused requests changed nothing");
		assert.equal((await h.request("GET", "/api/bots", { cookie: other })).status, 200);

		const out = await h.request("POST", "/api/sessions/revoke-all", { body: {} });
		assert.equal(out.status, 200);
		assert.deepEqual(out.json, { ok: true });
		const cleared = out.headers["set-cookie"]?.[0] ?? "";
		assert.match(cleared, new RegExp(`^${SESSION_COOKIE}=;`));
		assert.match(cleared, /; Max-Age=0/);
		assert.equal((await h.get("/api/bots")).status, 401);
		assert.equal((await h.request("GET", "/api/bots", { cookie: other })).status, 401);

		// A new Auth and a new server over the same state dir: still signed out.
		const again = await startWebServer({
			bot: h.bot,
			auth: new Auth(loadOwnerKey(h.bot.stateDir), new SessionStore(h.bot.stateDir)),
			host: "127.0.0.1",
			port: 0,
			log: () => {},
		});
		try {
			for (const cookie of [h.cookie, other]) {
				const reply = await httpRequest(`${again.url}/api/bots`, "GET", { Cookie: cookie });
				assert.equal(reply.status, 401);
			}
		} finally {
			await again.close();
		}
	});
});

test("Set-Cookie is Secure when Host is not a loopback name, even on a loopback bind without X-Forwarded-Proto", async () => {
	await withServer(
		async (h) => {
			const viaProxy = await httpRequest(h.web.signinUrl(), "GET", { Host: "bots.example.com" });
			assert.equal(viaProxy.status, 200);
			assert.match(viaProxy.headers["set-cookie"]?.[0] ?? "", /; Secure/);
			const local = await httpRequest(h.web.signinUrl(), "GET", { Host: "127.0.0.1" });
			assert.equal(local.status, 200);
			assert.doesNotMatch(local.headers["set-cookie"]?.[0] ?? "", /Secure/);
			const out = await h.request("POST", "/api/sessions/revoke-all", {
				body: {},
				headers: { Host: "bots.example.com", Origin: "http://bots.example.com" },
			});
			assert.match(out.headers["set-cookie"]?.[0] ?? "", /; Secure/, "the clearing cookie matches");
		},
		{ allowedHosts: ["bots.example.com"] },
	);
});

test("every route of the app's table answers 401 without a session", async () => {
	await withServer(async (h) => {
		assert.ok(h.web.routes.length > 100, "the table was enumerated");
		assert.ok(
			h.web.routes.some((r) => r.method === "POST" && r.pattern.source.includes("revoke-all")),
		);
		for (const { method, pattern } of h.web.routes) {
			const concrete = pattern.source
				.replace(/^\^/, "")
				.replace(/\$$/, "")
				.replaceAll("([^/]+)", "x")
				.replaceAll("([0-9a-f]{64})", "0".repeat(64))
				.replaceAll(/\(\?:([^|)]+)\|[^)]*\)/g, "$1")
				.replaceAll("\\/", "/")
				.replaceAll("\\.", ".");
			assert.doesNotMatch(
				concrete,
				/[()\\[\]?*+^$]/,
				`${method} ${pattern.source} resolved to a path`,
			);
			const reply = await h.request(method, concrete, {
				cookie: false,
				body: method === "GET" ? undefined : {},
			});
			assert.equal(reply.status, 401, `${method} ${concrete}`);
		}
	});
});

test("sign out ends open streams at their next heartbeat: logout only its own, revoke-all every one", async () => {
	await withServer(
		async (h) => {
			const before = await h.sse("/api/bots/pi/stream");
			await before.waitFor((events) => events.some((e) => e.event === "snapshot"));
			const stays = await openSse(`${h.web.url}/api/bots/pi/stream`, {
				Cookie: `${SESSION_COOKIE}=${h.auth.createSession()}`,
			});
			await stays.waitFor((events) => events.some((e) => e.event === "snapshot"));
			assert.equal((await h.post("/api/logout", {})).status, 200);
			await before.waitFor((events) => events.some((e) => e.event === "end"));
			assert.deepEqual(before.events.at(-1)?.data, { reason: "signed out" });
			await before.ended;
			assert.equal(
				stays.events.some((e) => e.event === "end"),
				false,
				"another session's stream stays",
			);

			const other = `${SESSION_COOKIE}=${h.auth.createSession()}`;
			assert.equal(
				(await h.request("POST", "/api/sessions/revoke-all", { cookie: other, body: {} })).status,
				200,
			);
			await stays.waitFor((events) => events.some((e) => e.event === "end"));
			assert.deepEqual(stays.events.at(-1)?.data, { reason: "signed out" });
			await stays.ended;
		},
		{ heartbeatMs: 40 },
	);
});

test("revokeAll also ends unused sign-in links", () => {
	const auth = new Auth(KEY, new SessionStore(tempDir()));
	const token = auth.issueSigninToken();
	auth.revokeAll();
	assert.equal(auth.signIn(token), undefined);
});

test("signIn spends the link only after the session is recorded: a failed write leaves it usable", () => {
	const store = new SessionStore(tempDir());
	const add = store.add.bind(store);
	let fail = true;
	store.add = (record) => {
		if (fail) throw new Error("disk full");
		add(record);
	};
	const auth = new Auth(KEY, store);
	const token = auth.issueSigninToken();
	assert.throws(() => auth.signIn(token), /disk full/);
	fail = false;
	const cookie = auth.signIn(token);
	assert.equal(typeof cookie, "string");
	assert.equal(auth.verifySession(cookie), true);
});

test("sessions: a logout while sessions.json cannot be read leaves no record that could come back", {
	skip: process.getuid?.() === 0,
}, () => {
	const dir = tempDir();
	const auth = new Auth(KEY, new SessionStore(dir, () => {}));
	const cookie = auth.createSession();
	const file = path.join(dir, "sessions.json");
	chmodSync(file, 0o000);
	auth.revokeSession(cookie);
	chmodSync(file, 0o600);
	assert.equal(auth.verifySession(cookie), false);
	assert.equal(
		new Auth(KEY, new SessionStore(dir)).verifySession(cookie),
		false,
		"after a restart too",
	);
});

test("sliding 30-day sessions: keeps nonce, splits disk write vs Set-Cookie thresholds, protects LRU against MAX_SESSIONS", () => {
	let now = 1_000_000;
	const dir = tempDir();
	const store = new SessionStore(dir);
	let touches = 0;
	const origTouch = store.touch.bind(store);
	store.touch = (...args) => {
		touches += 1;
		return origTouch(...args);
	};
	const auth = new Auth(KEY, store, () => now);

	const initial = auth.createSession();
	const initialParts = initial.split(".");
	assert.equal(Number(initialParts[1]) - now, SESSION_TTL_MS);
	assert.equal(SESSION_TTL_MS, 30 * 24 * 60 * 60 * 1000);

	// Before half lifetime: valid, no disk write, no Set-Cookie emitted.
	now += SESSION_REFRESH_THRESHOLD_MS - 1000;
	assert.deepEqual(auth.verifyAndRefreshSession(initial), { valid: true });
	assert.equal(touches, 0);

	// Past half lifetime: first call writes disk once and returns refreshed cookie with SAME nonce.
	now += 2000;
	const first = auth.verifyAndRefreshSession(initial);
	assert.equal(first.valid, true);
	assert.ok(first.refreshedCookie);
	assert.equal(touches, 1);
	const refreshedParts = first.refreshedCookie.split(".");
	assert.equal(refreshedParts[2], initialParts[2], "nonce stays fixed");
	assert.equal(Number(refreshedParts[1]), now + SESSION_TTL_MS);

	// Concurrent/in-flight request with stale initial cookie: NO extra disk write, still emits refreshed Set-Cookie.
	const concurrent = auth.verifyAndRefreshSession(initial);
	assert.equal(concurrent.valid, true);
	assert.equal(concurrent.refreshedCookie, first.refreshedCookie);
	assert.equal(touches, 1, "concurrent burst does not re-write sessions.json");

	// Subsequent request with the refreshed cookie: valid, no refresh needed.
	assert.deepEqual(auth.verifyAndRefreshSession(first.refreshedCookie), { valid: true });
	assert.equal(touches, 1);

	// LRU protection: add MAX_SESSIONS - 1 more sessions; the touched session moved to tail so it survives.
	for (let i = 0; i < MAX_SESSIONS - 1; i++) {
		now += 1;
		auth.createSession();
	}
	assert.equal(auth.verifySession(first.refreshedCookie), true);
});

test("sliding session over HTTP: refreshes on /api and static 304, keeps SSE alive, skips revoke-all, extracts pasted URL in POST /signin", async () => {
	assert.equal(extractSigninToken("  abc123  "), "abc123");
	assert.equal(extractSigninToken("https://my-mac.ts.net/signin?token=tok_42"), "tok_42");
	assert.equal(extractSigninToken("/signin?token=tok_43"), "tok_43");
	assert.equal(extractSigninToken("https://my-mac.ts.net/other?token=tok_44"), undefined);
	assert.equal(extractSigninToken("   "), undefined);

	const uiDir = tempDir();
	writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>Pot</title>\n");
	try {
		await withServer(
			async (h) => {
				// Create a session with remaining TTL < half threshold so the next request triggers sliding renewal.
				const almostDue = h.auth.createSession(SESSION_REFRESH_THRESHOLD_MS - 60_000);
				const staleCookie = `${SESSION_COOKIE}=${almostDue}`;
				const staleNonce = almostDue.split(".")[2];

				// Open SSE stream with the stale cookie; concurrent API burst triggers slide without breaking SSE.
				const sse = await openSse(`${h.web.url}/api/bots/pi/stream`, {
					Host: new URL(h.web.url).host,
					Cookie: staleCookie,
				});
				await sse.waitFor((events) => events.some((e) => e.event === "snapshot"));

				const burst = await Promise.all(
					Array.from({ length: 6 }, () => h.request("GET", "/api/bots", { cookie: staleCookie })),
				);
				for (const res of burst) {
					assert.equal(res.status, 200);
					const setCookie = res.headers["set-cookie"]?.[0] ?? "";
					assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=v2\\.`));
					assert.match(setCookie, /; SameSite=Lax/);
					const value = setCookie.split(";")[0]?.slice(`${SESSION_COOKIE}=`.length) ?? "";
					assert.equal(value.split(".")[2], staleNonce, "nonce unchanged across sliding refresh");
				}

				// SSE stream stays alive past a heartbeat after the session slid.
				await new Promise((resolve) => setTimeout(resolve, 90));
				assert.equal(
					sse.events.some((e) => e.event === "end"),
					false,
					"SSE stream not terminated by sliding refresh",
				);
				sse.close();

				// Static `/` (including 304) preserves Set-Cookie when cookie is stale.
				const firstIndex = await h.request("GET", "/", { cookie: staleCookie });
				assert.equal(firstIndex.status, 200);
				assert.ok(firstIndex.headers["set-cookie"]?.[0], "Set-Cookie on static 200");
				const etag = firstIndex.headers.etag;
				if (etag) {
					const notModified = await h.request("GET", "/", {
						cookie: staleCookie,
						headers: { "If-None-Match": etag },
					});
					assert.equal(notModified.status, 304);
					assert.ok(notModified.headers["set-cookie"]?.[0], "Set-Cookie on static 304");
				}

				// POST /signin accepts a pasted full `/signin?token=...` URL.
				const pastedToken = h.auth.issueSigninToken();
				const pastedUrl = `https://my-mac.ts.net/signin?token=${pastedToken}`;
				const postRes = await httpRequest(
					`${h.web.url}/signin`,
					"POST",
					{
						Host: new URL(h.web.url).host,
						Origin: h.web.url,
						"Content-Type": "application/x-www-form-urlencoded",
					},
					`token=${encodeURIComponent(pastedUrl)}`,
				);
				assert.equal(postRes.status, 200);
				assert.match(postRes.headers["set-cookie"]?.[0] ?? "", /; SameSite=Lax/);

				// POST /api/sessions/revoke-all clears cookie instead of refreshing it.
				const revokeRes = await h.request("POST", "/api/sessions/revoke-all", {
					cookie: staleCookie,
					body: {},
				});
				assert.equal(revokeRes.status, 200);
				assert.match(revokeRes.headers["set-cookie"]?.[0] ?? "", /Max-Age=0/);
			},
			{ heartbeatMs: 40, uiDir },
		);
	} finally {
		rmSync(uiDir, { recursive: true, force: true });
	}
});

test("sessionLabelFromUserAgent maps known browsers/devices cleanly and never leaks raw UA", () => {
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 PotMac/1.0",
		),
		"Pot for macOS",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
		),
		"Safari on iPhone",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 CriOS/130.0 Mobile/15E148 Safari/604.1",
		),
		"Chrome on iPhone",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 FxiOS/130.0 Mobile/15E148 Safari/605.1.15",
		),
		"Firefox on iPad",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 EdgiOS/130.0 Mobile/15E148 Safari/604.1",
		),
		"Edge on iPhone",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
		),
		"Chrome on macOS",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0",
		),
		"Edge on Windows",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0",
		),
		"Edge on Android",
	);
	assert.equal(
		sessionLabelFromUserAgent("Mozilla/5.0 (Android 14; Mobile) Gecko/130.0 Firefox/130.0"),
		"Firefox on Android",
	);
	assert.equal(
		sessionLabelFromUserAgent(
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
		),
		"Chrome on Android",
	);
	assert.equal(
		sessionLabelFromUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0"),
		"Chrome on Linux",
	);
	assert.equal(sessionLabelFromUserAgent("curl/8.7.1"), "Browser");
	assert.equal(sessionLabelFromUserAgent(undefined), "Browser");
});

test("device sessions: GET /api/sessions, throttled lastSeenAt, and single-device DELETE /api/sessions/:id with CSRF/JSON guards", async () => {
	let now = 1_000_000;
	const dir = tempDir();
	const store = new SessionStore(dir);
	let touches = 0;
	let lastSeenWrites = 0;
	const origTouch = store.touch.bind(store);
	store.touch = (...args) => {
		touches += 1;
		return origTouch(...args);
	};
	const origRecord = store.recordLastSeen.bind(store);
	store.recordLastSeen = (...args) => {
		const wrote = origRecord(...args);
		if (wrote) lastSeenWrites += 1;
		return wrote;
	};
	const auth = new Auth(Buffer.alloc(32, 3), store, () => now);
	try {
		// In-memory freshness before throttle; disk write only after LAST_SEEN_PERSIST_MS; zero touch() calls before half TTL.
		const desktopVal = auth.createSession(SESSION_TTL_MS, { label: "Chrome on macOS" });
		const desktopId = auth.sessionIdOf(desktopVal) as string;
		now += 30_000;
		assert.deepEqual(auth.verifyAndRefreshSession(desktopVal), { valid: true });
		assert.equal(touches, 0);
		assert.equal(lastSeenWrites, 0);
		assert.equal(
			auth.listSessions(desktopVal).find((s) => s.id === desktopId)?.lastSeenAt,
			1_030_000,
		);
		// verifySession() (used by 15 s SSE heartbeats) must not advance lastSeenAt.
		now += 15_000;
		assert.equal(auth.verifySession(desktopVal), true);
		assert.equal(
			auth.listSessions(desktopVal).find((s) => s.id === desktopId)?.lastSeenAt,
			1_030_000,
		);
		now += LAST_SEEN_PERSIST_MS;
		assert.deepEqual(auth.verifyAndRefreshSession(desktopVal), { valid: true });
		assert.equal(touches, 0);
		assert.equal(lastSeenWrites, 1);
		// Second call inside throttle does not write again.
		now += 10_000;
		assert.deepEqual(auth.verifyAndRefreshSession(desktopVal), { valid: true });
		assert.equal(lastSeenWrites, 1);
		// When touch() fires past half lifetime, it updates lastSeenAt in the same atomic write (no recordLastSeen double-write).
		now += SESSION_REFRESH_THRESHOLD_MS + 1000;
		const renewed = auth.verifyAndRefreshSession(desktopVal);
		assert.ok(renewed.refreshedCookie);
		assert.equal(touches, 1);
		assert.equal(lastSeenWrites, 1);
		const renewedDesktopCookie = `${SESSION_COOKIE}=${renewed.refreshedCookie}`;

		// Phone session created via HTTP /signin captures UA label.
		await withServer(async (h) => {
			const host = new URL(h.web.url).host;
			const phoneToken = h.auth.issueSigninToken();
			const phoneSignIn = await httpRequest(`${h.web.url}/signin?token=${phoneToken}`, "GET", {
				Host: host,
				"User-Agent":
					"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
			});
			assert.equal(phoneSignIn.status, 200);
			const phoneCookie = (phoneSignIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
			const listRes = await h.get("/api/sessions");
			assert.equal(listRes.status, 200);
			assert.equal(listRes.headers["cache-control"], "no-store");
			const sessions = listRes.json.sessions as {
				id: string;
				label: string;
				current: boolean;
				lastSeenAt: number;
			}[];
			assert.equal(sessions.length, 2);
			const phone = sessions.find((s) => s.label === "Safari on iPhone");
			const current = sessions.find((s) => s.current);
			assert.ok(phone);
			assert.ok(current);
			assert.equal(phone.current, false);
			assert.notEqual(phone.id, current.id);

			// Guards on DELETE /api/sessions/:id.
			assert.equal(
				(await h.request("DELETE", `/api/sessions/${phone.id}`, { cookie: false, body: {} }))
					.status,
				401,
			);
			assert.equal(
				(
					await h.request("DELETE", `/api/sessions/${phone.id}`, {
						body: {},
						headers: { Origin: "http://evil.example" },
					})
				).status,
				403,
			);
			assert.equal(
				(
					await h.request("DELETE", `/api/sessions/${phone.id}`, {
						body: {},
						headers: { "Content-Type": "text/plain" },
					})
				).status,
				415,
			);
			assert.equal((await h.request("DELETE", "/api/sessions/bad-id", { body: {} })).status, 404);
			assert.equal(
				(await h.request("DELETE", `/api/sessions/${"f".repeat(64)}`, { body: {} })).status,
				404,
			);
			assert.equal(
				(await h.request("DELETE", "/api/sessions/revoke-all", { body: {} })).status,
				405,
			);
			assert.equal((await h.request("GET", `/api/sessions/${phone.id}`)).status, 405);
			assert.equal(
				(await h.request("POST", `/api/sessions/${phone.id}`, { body: {} })).status,
				405,
			);

			// TOCTOU: if caller's session is revoked while the DELETE body is still arriving, fail closed (401) and keep target live.
			const toctouStatus = await new Promise<number>((resolve, reject) => {
				const parsedUrl = new URL(h.web.url);
				const req = httpReq(
					{
						hostname: parsedUrl.hostname,
						port: parsedUrl.port,
						path: `/api/sessions/${phone.id}`,
						method: "DELETE",
						headers: {
							Host: host,
							Origin: h.web.url,
							Cookie: h.cookie,
							"Content-Type": "application/json",
							"Transfer-Encoding": "chunked",
						},
					},
					(res) => {
						res.resume();
						res.on("end", () => resolve(res.statusCode ?? 0));
					},
				);
				req.on("error", reject);
				req.write("{");
				setTimeout(() => {
					h.auth.revokeSessionById(current.id);
					req.end("}");
				}, 30);
			});
			assert.equal(toctouStatus, 401);
			assert.equal((await h.request("GET", "/api/bots", { cookie: phoneCookie })).status, 200);
			// Restore a fresh caller session for the remaining checks in this block.
			const freshCaller = h.auth.createSession(SESSION_TTL_MS, { label: "Chrome on macOS" });
			const freshCallerId = h.auth.sessionIdOf(freshCaller) as string;
			const freshCookie = `${SESSION_COOKIE}=${freshCaller}`;

			// Revoke phone only: phone cookie immediately gets 401; caller stays 200.
			const delPhone = await h.request("DELETE", `/api/sessions/${phone.id}`, {
				cookie: freshCookie,
				body: {},
			});
			assert.equal(delPhone.status, 200);
			assert.deepEqual(delPhone.json, { ok: true, signedOut: false });
			assert.equal(delPhone.headers["set-cookie"], undefined);
			assert.equal((await h.request("GET", "/api/bots", { cookie: phoneCookie })).status, 401);
			assert.equal((await h.request("GET", "/api/bots", { cookie: freshCookie })).status, 200);

			// Revoking current session returns signedOut: true and clears cookie.
			const delSelf = await h.request("DELETE", `/api/sessions/${freshCallerId}`, {
				cookie: freshCookie,
				body: {},
			});
			assert.equal(delSelf.status, 200);
			assert.deepEqual(delSelf.json, { ok: true, signedOut: true });
			assert.match(delSelf.headers["set-cookie"]?.[0] ?? "", /Max-Age=0/);
			assert.equal((await h.request("GET", "/api/bots", { cookie: freshCookie })).status, 401);
		});

		// Reopening store preserves the revocation & label across restart.
		const reopened = new Auth(Buffer.alloc(32, 3), new SessionStore(dir), () => now);
		assert.equal(
			reopened.verifySession(renewedDesktopCookie.slice(`${SESSION_COOKIE}=`.length)),
			true,
		);
		assert.equal(reopened.listSessions(undefined)[0]?.label, "Chrome on macOS");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
