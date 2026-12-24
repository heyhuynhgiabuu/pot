// PR A remote-auth foundation tests: loopback-aware clientIp, /signin rate limiting (trustProxy on/off),
// conditional externalUrl in GET /api/server, POST /api/sessions/handoff, PI_BOT_TRUST_PROXY forwarding,
// and AccountGroup SSR visibility.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, SESSION_COOKIE } from "../../src/web/auth.ts";
import { HTML_CSP, SIGN_IN_RATE_LIMITED_HTML } from "../../src/web/page.ts";
import { clientIp, isLoopbackSocketAddress } from "../../src/web/rate-limit.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { tempDir } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

function fakeReq(
	remoteAddress: string | undefined,
	xff?: string | string[],
	cfConnectingIp?: string | string[],
): IncomingMessage {
	const headers: Record<string, string | string[]> = {};
	if (xff !== undefined) headers["x-forwarded-for"] = xff;
	if (cfConnectingIp !== undefined) headers["cf-connecting-ip"] = cfConnectingIp;
	return {
		socket: { remoteAddress },
		headers,
	} as unknown as IncomingMessage;
}

async function rawRequest(
	url: string,
	options: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	} = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			url,
			{ method: options.method ?? "GET", headers: options.headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

async function renderAccountGroup(externalUrl?: string): Promise<string> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-account-ssr-"));
	const out = path.join(dir, "bundle.cjs");
	try {
		await build({
			stdin: {
				contents: `
					import React from "react";
					import { renderToStaticMarkup } from "react-dom/server";
					import { AccountGroup } from "./web/src/AccountGroup.tsx";
					export function render(externalUrl) {
						return renderToStaticMarkup(
							React.createElement(AccountGroup, {
								onSignOutEverywhere: async () => undefined,
								onUnauthorized: () => undefined,
								...(externalUrl ? { externalUrl } : {}),
							}),
						);
					}
				`,
				resolveDir: root,
				loader: "tsx",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile: out,
		});
		const req = createRequire(import.meta.url);
		const mod = req(out) as { render: (url?: string) => string };
		return mod.render(externalUrl);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("isLoopbackSocketAddress and clientIp enforce trustProxy and loopback peer checks", () => {
	for (const addr of ["127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"]) {
		assert.equal(isLoopbackSocketAddress(addr), true, addr);
	}
	for (const addr of ["203.0.113.10", "::ffff:203.0.113.10", "::ffff:localhost", "", undefined]) {
		assert.equal(isLoopbackSocketAddress(addr), false, String(addr));
	}

	assert.equal(
		clientIp(fakeReq("127.0.0.1", "198.51.100.9, 198.51.100.1"), {
			trustProxy: true,
			requireLoopbackPeer: true,
		}),
		"198.51.100.1",
	);
	assert.equal(
		clientIp(fakeReq("::ffff:127.0.0.1", "198.51.100.2"), {
			trustProxy: true,
			requireLoopbackPeer: true,
		}),
		"198.51.100.2",
	);
	assert.equal(
		clientIp(fakeReq("203.0.113.5", "198.51.100.2"), {
			trustProxy: true,
			requireLoopbackPeer: true,
		}),
		"203.0.113.5",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", "198.51.100.2"), {
			trustProxy: false,
			requireLoopbackPeer: true,
		}),
		"127.0.0.1",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", "x".repeat(80)), {
			trustProxy: true,
			requireLoopbackPeer: true,
		}),
		"unknown",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", "198.51.100.9, 10.0.0.1", "203.0.113.42"), {
			trustProxy: true,
			trustCfConnectingIp: true,
			requireLoopbackPeer: true,
		}),
		"203.0.113.42",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", "198.51.100.9", "2001:db8::7"), {
			trustProxy: true,
			trustCfConnectingIp: true,
			requireLoopbackPeer: true,
		}),
		"2001:db8::7",
	);
	assert.equal(
		clientIp(fakeReq("203.0.113.5", "198.51.100.9", "203.0.113.42"), {
			trustProxy: true,
			trustCfConnectingIp: true,
			requireLoopbackPeer: true,
		}),
		"203.0.113.5",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", "198.51.100.9", "not-an-ip"), {
			trustProxy: true,
			trustCfConnectingIp: true,
			requireLoopbackPeer: true,
		}),
		"198.51.100.9",
	);
	assert.equal(
		clientIp(fakeReq("127.0.0.1", undefined, ["203.0.113.1", "203.0.113.2"]), {
			trustProxy: false,
			trustCfConnectingIp: true,
			requireLoopbackPeer: true,
		}),
		"127.0.0.1",
	);
});

test("/signin rate limits GET and POST per IP with trustProxy isolation and never limits / or PWA assets", async () => {
	const dir = tempDir();
	let now = 1_700_000_000_000;
	const bot = await openFauxBot(dir, { now: () => now });
	const auth = new Auth(Buffer.alloc(32, 7), new SessionStore(bot.stateDir), () => now);
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		trustProxy: true,
		authRate: { burst: 2, perMinute: 1, globalBurst: 100, globalPerMinute: 300 },
	});
	try {
		// IP A exhausts GET + POST burst of 2.
		const a1 = await rawRequest(`${web.url}/signin?token=bad1`, {
			headers: { "X-Forwarded-For": "spoofed, 198.51.100.1" },
		});
		assert.equal(a1.status, 401);
		const a2 = await rawRequest(`${web.url}/signin`, {
			method: "POST",
			headers: {
				Origin: web.url,
				"Content-Type": "application/x-www-form-urlencoded",
				"X-Forwarded-For": "198.51.100.1",
			},
			body: "token=bad2",
		});
		assert.equal(a2.status, 401);
		const a3 = await rawRequest(`${web.url}/signin?token=bad3`, {
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		assert.equal(a3.status, 429);
		assert.ok(Number(a3.headers["retry-after"]) >= 1);
		assert.equal(a3.headers["content-security-policy"], HTML_CSP);
		assert.equal(a3.headers["cache-control"], "no-store");
		assert.equal(a3.headers["referrer-policy"], "no-referrer");
		assert.equal(a3.text, SIGN_IN_RATE_LIMITED_HTML);

		// IP B is completely unaffected; HEAD /signin returns 405 without spending a rate-limit token.
		const headB = await rawRequest(`${web.url}/signin`, {
			method: "HEAD",
			headers: { "X-Forwarded-For": "198.51.100.2" },
		});
		assert.equal(headB.status, 405);
		assert.equal(headB.headers.allow, "GET, POST");
		const b1 = await rawRequest(`${web.url}/signin?token=bad-b1`, {
			headers: { "X-Forwarded-For": "198.51.100.2" },
		});
		assert.equal(b1.status, 401);
		const b2 = await rawRequest(`${web.url}/signin?token=bad-b2`, {
			headers: { "X-Forwarded-For": "198.51.100.2" },
		});
		assert.equal(b2.status, 401);
		const b3 = await rawRequest(`${web.url}/signin?token=bad-b3`, {
			headers: { "X-Forwarded-For": "198.51.100.2" },
		});
		assert.equal(b3.status, 429);

		// `/` and PWA manifest are never rate-limited even for IP A.
		const home = await rawRequest(`${web.url}/`, {
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		assert.equal(home.status, 401);
		const manifest = await rawRequest(`${web.url}/manifest.webmanifest`, {
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		assert.notEqual(manifest.status, 429);

		// Advancing clock restores IP A.
		now += 61_000;
		const a4 = await rawRequest(`${web.url}/signin?token=bad4`, {
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		assert.equal(a4.status, 401);
	} finally {
		await web.close();
		await bot.close();
	}
});

test("/signin ignores X-Forwarded-For when trustProxy is false", async () => {
	const dir = tempDir();
	const now = 1_700_000_000_000;
	const bot = await openFauxBot(dir, { now: () => now });
	const auth = new Auth(Buffer.alloc(32, 8), new SessionStore(bot.stateDir), () => now);
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		trustProxy: false,
		authRate: { burst: 1, perMinute: 1, globalBurst: 100, globalPerMinute: 300 },
	});
	try {
		const first = await rawRequest(`${web.url}/signin?token=bad1`, {
			headers: { "X-Forwarded-For": "198.51.100.1" },
		});
		assert.equal(first.status, 401);
		const second = await rawRequest(`${web.url}/signin?token=bad2`, {
			headers: { "X-Forwarded-For": "198.51.100.99" },
		});
		assert.equal(second.status, 429);
	} finally {
		await web.close();
		await bot.close();
	}
});

test("GET /api/server and POST /api/sessions/handoff enforce externalUrl, Host, Origin, session, and mint usable tokens", async () => {
	const dirNoExt = tempDir();
	const botNoExt = await openFauxBot(dirNoExt);
	const authNoExt = new Auth(Buffer.alloc(32, 9), new SessionStore(botNoExt.stateDir));
	const webNoExt = await startWebServer({
		bot: botNoExt,
		auth: authNoExt,
		host: "127.0.0.1",
		port: 0,
	});
	try {
		const linkNoExt = new URL(webNoExt.signinUrl());
		const signin = await rawRequest(`${webNoExt.url}${linkNoExt.pathname}${linkNoExt.search}`);
		const cookie = signin.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
		const srv = await rawRequest(`${webNoExt.url}/api/server`, { headers: { Cookie: cookie } });
		assert.equal(srv.status, 200);
		assert.equal("externalUrl" in JSON.parse(srv.text), false);

		const handoff = await rawRequest(`${webNoExt.url}/api/sessions/handoff`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: webNoExt.url, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(handoff.status, 404);
	} finally {
		await webNoExt.close();
		await botNoExt.close();
	}

	const externalUrl = "https://pot.example.test";
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(Buffer.alloc(32, 10), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		externalUrl,
		allowedHosts: ["pot.example.test", "other.example.test"],
	});
	try {
		const unauth = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: { Origin: web.url, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(unauth.status, 401);

		const firstLink = new URL(web.signinUrl());
		const signed = await rawRequest(`${web.url}${firstLink.pathname}${firstLink.search}`);
		const cookie = signed.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
		assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`));

		const srv = await rawRequest(`${web.url}/api/server`, { headers: { Cookie: cookie } });
		assert.equal(srv.status, 200);
		assert.equal(JSON.parse(srv.text).externalUrl, externalUrl);

		// Foreign Origin -> 403.
		const foreignOrigin = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: {
				Cookie: cookie,
				Origin: "https://evil.example",
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(foreignOrigin.status, 403);

		// Unexpected body field -> 400.
		const extraField = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
			body: '{"url":"https://evil.example"}',
		});
		assert.equal(extraField.status, 400);

		// Unrelated allowed Host (neither loopback nor externalUrl host) -> 403.
		const wrongHost = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: {
				Host: "other.example.test",
				Origin: "http://other.example.test",
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(wrongHost.status, 403);

		// Valid handoff from loopback returns usable one-time token on externalUrl with no-store.
		const ok = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
			body: "{}",
		});
		assert.equal(ok.status, 200);
		assert.equal(ok.headers["cache-control"], "no-store");
		const parsed = JSON.parse(ok.text) as { url: string; address: string };
		assert.equal(parsed.address, externalUrl);
		const minted = new URL(parsed.url);
		assert.equal(minted.origin, externalUrl);
		assert.equal(minted.pathname, "/signin");
		const token = minted.searchParams.get("token");
		assert.ok(token && token.length >= 32);

		// Redeeming the minted token through the external HTTPS host sets a Secure v2 session cookie.
		const redeem = await rawRequest(`${web.url}/signin?token=${encodeURIComponent(token)}`, {
			headers: { Host: "pot.example.test", "X-Forwarded-Proto": "https" },
		});
		assert.equal(redeem.status, 200);
		const setCookie = redeem.headers["set-cookie"]?.[0] ?? "";
		assert.ok(setCookie.startsWith(`${SESSION_COOKIE}=v2.`));
		assert.match(setCookie, /;\s*Secure\b/);

		// X-Forwarded-Proto: https alone sets Secure even on a loopback Host.
		const loopLink = new URL(web.signinUrl());
		const loopRedeem = await rawRequest(`${web.url}${loopLink.pathname}${loopLink.search}`, {
			headers: { "X-Forwarded-Proto": "https" },
		});
		assert.equal(loopRedeem.status, 200);
		assert.match(loopRedeem.headers["set-cookie"]?.[0] ?? "", /;\s*Secure\b/);

		// Valid handoff also succeeds when Host matches externalUrl.
		const okExternalHost = await rawRequest(`${web.url}/api/sessions/handoff`, {
			method: "POST",
			headers: {
				Host: "pot.example.test",
				Origin: "https://pot.example.test",
				Cookie: cookie,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		assert.equal(okExternalHost.status, 200);
	} finally {
		await web.close();
		await bot.close();
	}
});

test("pot service install --dry-run forwards PI_BOT_TRUST_PROXY=1 and PI_BOT_TRUST_CF_CONNECTING_IP=1", () => {
	const out = execFileSync(process.execPath, ["scripts/service-cli.ts", "install", "--dry-run"], {
		encoding: "utf8",
		env: {
			...process.env,
			PI_BOT_EXTERNAL_URL: "https://pot.example.test",
			PI_BOT_TRUST_PROXY: "1",
			PI_BOT_TRUST_CF_CONNECTING_IP: "1",
		},
	});
	assert.match(out, /PI_BOT_TRUST_PROXY/);
	assert.match(out, /PI_BOT_TRUST_CF_CONNECTING_IP/);
	assert.match(out, /PI_BOT_EXTERNAL_URL/);
});

test("AccountGroup SSR shows Sign in another device only when externalUrl is configured", async () => {
	const withoutExt = await renderAccountGroup();
	assert.doesNotMatch(withoutExt, /Sign in another device/);

	const withExt = await renderAccountGroup("https://pot.example.test");
	assert.match(withExt, /Sign in another device/);
	assert.match(withExt, /Show QR code/);
});

test("/signin and /api/auth/passkey/options isolate rate-limit buckets by CF-Connecting-IP when enabled", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const auth = new Auth(Buffer.alloc(32, 9), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		trustProxy: true,
		trustCfConnectingIp: true,
		authRate: { burst: 1, perMinute: 1, globalBurst: 50, globalPerMinute: 50 },
		log: () => {},
	});
	try {
		const localHost = `localhost:${web.port}`;
		const localOrigin = `http://${localHost}`;
		const firstSignin = await rawRequest(`${web.url}/signin?token=bad`, {
			headers: {
				Host: localHost,
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.11",
			},
		});
		assert.equal(firstSignin.status, 401);
		const limitedSignin = await rawRequest(`${web.url}/signin?token=bad`, {
			headers: {
				Host: localHost,
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.11",
			},
		});
		assert.equal(limitedSignin.status, 429);
		const otherSignin = await rawRequest(`${web.url}/signin?token=bad`, {
			headers: {
				Host: localHost,
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.12",
			},
		});
		assert.equal(otherSignin.status, 401);

		const passkeyOther = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.13",
			},
			body: "{}",
		});
		assert.equal(passkeyOther.status, 409);
		const passkeyBlocked = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.13",
			},
			body: "{}",
		});
		assert.equal(passkeyBlocked.status, 429);
		const passkeyFresh = await rawRequest(`${web.url}/api/auth/passkey/options`, {
			method: "POST",
			headers: {
				Host: localHost,
				Origin: localOrigin,
				"Content-Type": "application/json",
				"X-Forwarded-For": "10.0.0.1",
				"CF-Connecting-IP": "198.51.100.14",
			},
			body: "{}",
		});
		assert.equal(passkeyFresh.status, 409);
	} finally {
		await web.close();
		await bot.close();
	}
});
