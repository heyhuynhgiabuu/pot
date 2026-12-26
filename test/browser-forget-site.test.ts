// Tests for per-bot `forgetBotWebsites`, HTTP `POST /api/bots/:slug/browser/forget-site`, and real Chrome CDP
// cookie eviction when `state.tabs.length === 0` (PR 2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBot } from "../src/core/bots.ts";
import { createCdpBrowserEngine, findBrowserChrome } from "../src/core/browser-cdp.ts";
import { createBrowserSessionStore } from "../src/core/browser-sessions.ts";
import { withServer } from "./web/helpers.ts";

function tempDir(prefix: string) {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("BrowserSessionStore.forgetBotWebsites evicts matching cookies only for the named bot", () => {
	const dir = tempDir("browser-forget-store-");
	try {
		const store = createBrowserSessionStore(dir);
		store.save("alpha", [
			{
				name: "sid",
				value: "a1",
				domain: "shop.example.com",
				path: "/",
				secure: true,
				httpOnly: true,
			},
			{
				name: "pref",
				value: "p1",
				domain: "docs.other.org",
				path: "/",
				secure: true,
				httpOnly: false,
			},
		]);
		store.save("beta", [
			{
				name: "sid",
				value: "b1",
				domain: "shop.example.com",
				path: "/",
				secure: true,
				httpOnly: true,
			},
		]);

		assert.equal(store.forgetBotWebsites("alpha", ["shop.example.com"]), true);
		assert.equal(store.forgetBotWebsites("alpha", ["shop.example.com"]), false);

		const alphaAfter = store.load("alpha");
		assert.equal(alphaAfter?.cookies.length, 1);
		assert.equal(alphaAfter?.cookies[0]?.domain, "docs.other.org");

		// Beta's cookies on the exact same site MUST remain untouched.
		const betaAfter = store.load("beta");
		assert.equal(betaAfter?.cookies.length, 1);
		assert.equal(betaAfter?.cookies[0]?.value, "b1");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("POST /api/bots/:slug/browser/forget-site validates host, clears only that bot's browser + cookieJar sessions, and leaves other bots untouched", async () => {
	await withServer(async (h) => {
		await createBot(h.bot.harness, { name: "Beta", role: "Helper" });
		const store = createBrowserSessionStore(h.dataDir);
		store.save("pi", [
			{
				name: "sid",
				value: "pi-1",
				domain: "shop.example.com",
				path: "/",
				secure: true,
				httpOnly: true,
			},
			{
				name: "keep",
				value: "pi-2",
				domain: "keep.example.org",
				path: "/",
				secure: true,
				httpOnly: false,
			},
		]);
		store.save("beta", [
			{
				name: "sid",
				value: "beta-1",
				domain: "shop.example.com",
				path: "/",
				secure: true,
				httpOnly: true,
			},
		]);

		// Seed web_fetch CookieJar for both bots on shop.example.com.
		const shopUrl = new URL("https://shop.example.com/account");
		h.bot.cookies.signIn("pi", "shop.example.com");
		h.bot.cookies.store("pi", shopUrl, ["sess=pi_jar; Path=/; Secure"]);
		h.bot.cookies.signIn("beta", "shop.example.com");
		h.bot.cookies.store("beta", shopUrl, ["sess=beta_jar; Path=/; Secure"]);

		// Validation rejects invalid hosts.
		for (const badHost of [
			"",
			"https://shop.example.com",
			"shop.example.com/path",
			"shop.example.com:8080",
			"bad host",
		]) {
			const res = await h.post("/api/bots/pi/browser/forget-site", { host: badHost });
			assert.equal(res.status, 400, `expected 400 for host=${JSON.stringify(badHost)}`);
		}

		// Clear shop.example.com for `pi` only.
		const ok = await h.post("/api/bots/pi/browser/forget-site", { host: "SHOP.EXAMPLE.COM" });
		assert.equal(ok.status, 200);
		assert.deepEqual(ok.json, { ok: true, cleared: true, host: "shop.example.com" });

		// `pi`'s browser cookies for shop.example.com and web_fetch cookieJar are gone; keep.example.org remains.
		const piCookies = store.load("pi")?.cookies ?? [];
		assert.equal(piCookies.length, 1);
		assert.equal(piCookies[0]?.domain, "keep.example.org");
		assert.equal(h.bot.cookies.signedIn("pi", "shop.example.com"), false);
		assert.equal(h.bot.cookies.header("pi", shopUrl), undefined);

		// `beta`'s browser cookies AND web_fetch cookieJar are completely untouched.
		const betaCookies = store.load("beta")?.cookies ?? [];
		assert.equal(betaCookies.length, 1);
		assert.equal(betaCookies[0]?.value, "beta-1");
		assert.equal(h.bot.cookies.signedIn("beta", "shop.example.com"), true);
		assert.equal(h.bot.cookies.header("beta", shopUrl), "sess=beta_jar");
	});
});

test("real Chrome CDP forgetBotWebsites evicts matching cookies even when state.tabs.length === 0 without affecting other sites or bots", {
	skip: findBrowserChrome() === undefined ? "Chrome/Chromium not installed" : false,
}, async () => {
	const dir = tempDir("browser-forget-cdp-");
	const store = createBrowserSessionStore(dir);
	store.save("bot-a", [
		{
			name: "sid",
			value: "a-secret",
			domain: "a.example",
			path: "/",
			secure: true,
			httpOnly: true,
		},
		{
			name: "keep",
			value: "b-keep",
			domain: "b.example",
			path: "/",
			secure: true,
			httpOnly: false,
		},
	]);
	store.save("bot-b", [
		{
			name: "sid",
			value: "other-bot",
			domain: "a.example",
			path: "/",
			secure: true,
			httpOnly: true,
		},
	]);

	const engine = createCdpBrowserEngine({
		sessionStore: store,
		resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
	});
	try {
		// Boot both bot contexts via data/blank navigation? Use open on about:blank? No, open requires http(s).
		// Open a local test page via mock? Wait: `open` blocks loopback SSRF, so verify both bots with persisted
		// cookies + a real live context via `tabs`? Actually `open` to an allowlisted/mocked public IP fails TCP
		// quickly after creating the browser context & restoring cookies! Even better: spin up a local HTTP server
		// is blocked by SSRF proxy; `engine.open` creates the browserContext and restores cookies BEFORE navigation
		// completes (even if navigation errors), leaving `state.tabs` with 1 tab which we then close to get `tabs.length === 0`!
		await engine.open("bot-a", "https://b.example/").catch(() => {});
		await engine.open("bot-b", "https://a.example/").catch(() => {});

		// Close all tabs on bot-a so state.tabs.length === 0 while bot-a's live browserContext still exists.
		const listed = await engine.tabs("bot-a", "list");
		for (const tab of listed.tabs) {
			await engine.tabs("bot-a", "close", tab.tabId);
		}
		const afterClose = await engine.tabs("bot-a", "list");
		assert.equal(
			afterClose.tabs.length,
			0,
			"bot-a must have 0 open tabs to exercise Storage.clearCookies path",
		);

		// Evict a.example for bot-a only.
		const cleared = await engine.forgetBotWebsites?.("bot-a", ["a.example"]);
		assert.equal(cleared, true);

		// Disk file for bot-a must have ONLY b.example (never overwritten with live a.example cookies!).
		const botADisk = store.load("bot-a")?.cookies ?? [];
		assert.equal(
			botADisk.length,
			1,
			`expected only b.example cookie on disk, got ${JSON.stringify(botADisk)}`,
		);
		assert.equal(botADisk[0]?.domain, "b.example");
		assert.equal(botADisk[0]?.value, "b-keep");

		// bot-b's a.example cookie must remain completely untouched.
		const botBDisk = store.load("bot-b")?.cookies ?? [];
		assert.equal(botBDisk.length, 1);
		assert.equal(botBDisk[0]?.domain, "a.example");
		assert.equal(botBDisk[0]?.value, "other-bot");
	} finally {
		await engine.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
