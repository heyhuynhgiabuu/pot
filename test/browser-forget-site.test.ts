// Tests for per-bot `forgetBotWebsites`, HTTP `POST /api/bots/:slug/browser/forget-site`, and real Chrome CDP
// cookie eviction when `state.tabs.length === 0` (PR 2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBot } from "../src/core/bots.ts";
import { serializeAxTree } from "../src/core/browser-ax.ts";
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

/** Start a local HTTP test server that reads/writes cookie, localStorage, sessionStorage (with tampered .clear), and IndexedDB. */
async function startSiteDataServer() {
	const server = http.createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const tag = url.searchParams.get("set") ?? "";
		const nocookie = url.searchParams.get("nocookie") === "1";
		const headers: Record<string, string> = { "Content-Type": "text/html; charset=utf-8" };
		if (tag && !nocookie) {
			headers["Set-Cookie"] = `sid=${encodeURIComponent(tag)}; Path=/`;
		}
		res.writeHead(200, headers);
		res.end(`<!doctype html><html><body><div id="state">LOADING</div><script>
(async () => {
  const tag = ${JSON.stringify(tag)};
  const openDb = () => new Promise((resolve, reject) => {
    const req = indexedDB.open("pot_test_db", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const readIdb = async () => {
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    if (!dbs.some((d) => d.name === "pot_test_db")) return "";
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction("kv", "readonly");
      const r = tx.objectStore("kv").get("tok");
      r.onsuccess = () => { db.close(); resolve(r.result || ""); };
      r.onerror = () => { db.close(); resolve(""); };
    });
  };
  const writeIdb = async (val) => {
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction("kv", "readwrite");
      tx.objectStore("kv").put(val, "tok");
      tx.oncomplete = () => { db.close(); resolve(undefined); };
      tx.onerror = () => { db.close(); resolve(undefined); };
    });
  };
  if (tag) {
    localStorage.setItem("ls_tok", tag);
    sessionStorage.setItem("ss_tok", tag);
    await writeIdb(tag);
  }
  // Tamper window.sessionStorage.clear to prove CDP DOMStorage.clear does not depend on page JS.
  try { Object.defineProperty(window.sessionStorage, "clear", { value: () => {} }); } catch {}
  const ls = localStorage.getItem("ls_tok") || "";
  const ss = sessionStorage.getItem("ss_tok") || "";
  const idb = await readIdb();
  const ck = document.cookie || "";
  document.getElementById("state").textContent =
    "CK=[" + ck + "] LS=[" + ls + "] SS=[" + ss + "] IDB=[" + idb + "]";
})();
</script></body></html>`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	return {
		port,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function waitStateText(
	engine: ReturnType<typeof createCdpBrowserEngine>,
	botKey: string,
): Promise<string> {
	for (let i = 0; i < 30; i += 1) {
		const snap = await engine.snapshot(botKey);
		const text = serializeAxTree(snap.nodes, { focus: "all" }).text;
		if (text.includes("CK=[")) return text;
		await new Promise((r) => setTimeout(r, 50));
	}
	const snap = await engine.snapshot(botKey);
	return serializeAxTree(snap.nodes, { focus: "all" }).text;
}

test("real Chrome CDP forgetBotWebsites evicts disk cookies after last-tab context disposal without affecting other sites or bots", {
	skip: findBrowserChrome() === undefined ? "Chrome/Chromium not installed" : false,
}, async () => {
	const dir = tempDir("browser-forget-cdp-disk-");
	const server = await startSiteDataServer();
	const store = createBrowserSessionStore(dir);
	store.save("bot-a", [
		{
			name: "sid",
			value: "a-secret",
			domain: "a.example",
			path: "/",
			secure: false,
			httpOnly: false,
		},
		{
			name: "keep",
			value: "b-keep",
			domain: "b.example",
			path: "/",
			secure: false,
			httpOnly: false,
		},
	]);
	store.save("bot-b", [
		{
			name: "sid",
			value: "other-bot",
			domain: "a.example",
			path: "/",
			secure: false,
			httpOnly: false,
		},
	]);

	const engine = createCdpBrowserEngine({
		sessionStore: store,
		navTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		proxyOptions: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			connectSocket: () => net.connect({ host: "127.0.0.1", port: server.port }),
		},
	});
	try {
		await engine.open("bot-a", "http://b.example/");
		await engine.open("bot-b", "http://a.example/");

		// Closing the last tab disposes bot-a's live browserContext, exercising the disk-only eviction path while Chrome stays up.
		const listed = await engine.tabs("bot-a", "list");
		for (const tab of listed.tabs) {
			await engine.tabs("bot-a", "close", tab.tabId);
		}
		assert.equal((await engine.tabs("bot-a", "list")).tabs.length, 0);

		const cleared = await engine.forgetBotWebsites?.("bot-a", ["a.example"]);
		assert.equal(cleared, true);

		const botADisk = store.load("bot-a")?.cookies ?? [];
		assert.equal(botADisk.length, 1);
		assert.equal(botADisk[0]?.domain, "b.example");
		assert.equal(botADisk[0]?.value, "b-keep");

		const botBDisk = store.load("bot-b")?.cookies ?? [];
		assert.equal(botBDisk.length, 1);
		assert.equal(botBDisk[0]?.value, "other-bot");
	} finally {
		await engine.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real Chrome CDP forgetBotWebsites and forgetWebsites clear cookies, localStorage, tampered sessionStorage, and IndexedDB with strict per-bot and per-origin isolation", {
	skip: findBrowserChrome() === undefined ? "Chrome/Chromium not installed" : false,
}, async () => {
	const dir = tempDir("browser-forget-cdp-spa-");
	const server = await startSiteDataServer();
	const store = createBrowserSessionStore(dir);
	const engine = createCdpBrowserEngine({
		sessionStore: store,
		navTimeoutMs: 10_000,
		actionTimeoutMs: 10_000,
		proxyOptions: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
			connectSocket: () => net.connect({ host: "127.0.0.1", port: server.port }),
		},
	});
	try {
		// 1. Seed bot-a and bot-b on the SAME origin (site-a.example), plus bot-a on site-b.example.
		await engine.open("bot-a", "http://site-a.example/?set=a-site-a");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[sid=a-site-a\] LS=\[a-site-a\] SS=\[a-site-a\] IDB=\[a-site-a\]/,
		);
		await engine.open("bot-b", "http://site-a.example/?set=b-site-a");
		assert.match(
			await waitStateText(engine, "bot-b"),
			/CK=\[sid=b-site-a\] LS=\[b-site-a\] SS=\[b-site-a\] IDB=\[b-site-a\]/,
		);
		await engine.open("bot-a", "http://site-b.example/?set=a-site-b");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[sid=a-site-b\] LS=\[a-site-b\] SS=\[a-site-b\] IDB=\[a-site-b\]/,
		);
		// Re-open site-a.example on bot-a so site-a.example is active with tampered sessionStorage.clear.
		await engine.open("bot-a", "http://site-a.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[sid=a-site-a\] LS=\[a-site-a\] SS=\[a-site-a\] IDB=\[a-site-a\]/,
		);

		// Clear site-a.example for bot-a only.
		assert.equal(await engine.forgetBotWebsites?.("bot-a", ["site-a.example"]), true);

		// bot-a on site-a.example must have empty cookies, localStorage, sessionStorage, AND IndexedDB.
		await engine.open("bot-a", "http://site-a.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[\] LS=\[\] SS=\[\] IDB=\[\]/,
			"bot-a site-a.example storage must be completely wiped",
		);

		// bot-a on site-b.example must stay 100% intact.
		await engine.open("bot-a", "http://site-b.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[sid=a-site-b\] LS=\[a-site-b\] SS=\[a-site-b\] IDB=\[a-site-b\]/,
			"bot-a site-b.example must not be affected",
		);

		// bot-b on site-a.example must stay 100% intact (proves sessionId -> browserContextId isolation).
		await engine.open("bot-b", "http://site-a.example/");
		assert.match(
			await waitStateText(engine, "bot-b"),
			/CK=\[sid=b-site-a\] LS=\[b-site-a\] SS=\[b-site-a\] IDB=\[b-site-a\]/,
			"bot-b site-a.example must not be affected by clearing bot-a",
		);

		// 2. Zero-cookie SPA case: only localStorage + sessionStorage + IndexedDB, 0 cookies.
		await engine.open("bot-a", "http://site-a.example/?set=spa-only&nocookie=1");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[\] LS=\[spa-only\] SS=\[spa-only\] IDB=\[spa-only\]/,
		);
		assert.equal(await engine.forgetBotWebsites?.("bot-a", ["site-a.example"]), true);
		await engine.open("bot-a", "http://site-a.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[\] LS=\[\] SS=\[\] IDB=\[\]/,
			"zero-cookie SPA storage must be wiped",
		);
		// Second call with nothing left must return false.
		assert.equal(await engine.forgetBotWebsites?.("bot-a", ["site-a.example"]), false);

		// 3. Visited navigated-away subdomain case: login.site-a.example -> navigate to site-b.example -> clear site-a.example.
		await engine.open("bot-a", "http://login.site-a.example/?set=sub-spa&nocookie=1");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[\] LS=\[sub-spa\] SS=\[sub-spa\] IDB=\[sub-spa\]/,
		);
		await engine.open("bot-a", "http://site-b.example/");
		await waitStateText(engine, "bot-a");
		await engine.forgetBotWebsites?.("bot-a", ["site-a.example"]);
		await engine.open("bot-a", "http://login.site-a.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[\] LS=\[\] SS=\[\] IDB=\[\]/,
			"navigated-away subdomain storage must be wiped via visitedOrigins",
		);

		// 4. forgetWebsites (Vault delete) clears site-a.example across BOTH bot-a and bot-b, keeping site-b.example intact.
		await engine.open("bot-a", "http://site-a.example/?set=vault-a");
		await waitStateText(engine, "bot-a");
		await engine.forgetWebsites?.(["site-a.example"]);
		await engine.open("bot-a", "http://site-a.example/");
		assert.match(await waitStateText(engine, "bot-a"), /CK=\[\] LS=\[\] SS=\[\] IDB=\[\]/);
		await engine.open("bot-b", "http://site-a.example/");
		assert.match(await waitStateText(engine, "bot-b"), /CK=\[\] LS=\[\] SS=\[\] IDB=\[\]/);
		await engine.open("bot-a", "http://site-b.example/");
		assert.match(
			await waitStateText(engine, "bot-a"),
			/CK=\[sid=a-site-b\] LS=\[a-site-b\] SS=\[a-site-b\] IDB=\[a-site-b\]/,
		);
	} finally {
		await engine.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
