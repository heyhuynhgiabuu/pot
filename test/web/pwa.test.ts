// M7a, installable PWA (docs/m7-design.md): the manifest, icons, service worker and offline page are served from the
// static allowlist without the session cookie (and nothing else became public), the manifest and icons agree, the
// service worker caches only the offline page, and index.html and app.css carry the mobile-shell tags and rules.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildUi } from "../../scripts/build-ui.ts";
import { HTML_CSP, SIGN_IN_REQUIRED_HTML } from "../../src/web/page.ts";
import { PWA_FILES, UI_FILES } from "../../src/web/static.ts";
import { uiCss } from "../helpers/ui-css.ts";
import { withServer } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");
let uiDir = "";
before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-pwa-ui-"));
	await buildUi(uiDir);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

/** Width and height of a PNG from its IHDR, plus a check of the signature. */
function pngSize(file: string): { width: number; height: number } {
	const bytes = readFileSync(path.join(uiDir, file));
	assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${file} signature`);
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

test("the manifest is valid and every icon it names exists with the declared size", () => {
	const manifest = JSON.parse(readFileSync(path.join(uiDir, "manifest.webmanifest"), "utf8"));
	assert.equal(manifest.name, "Pot");
	assert.equal(manifest.short_name, "Pot");
	assert.equal(manifest.start_url, "/");
	assert.equal(manifest.scope, "/");
	assert.equal(manifest.display, "standalone");
	assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/);
	assert.match(manifest.background_color, /^#[0-9a-f]{6}$/);
	const css = uiCss();
	assert.ok(
		css.includes(`--canvas: ${manifest.theme_color}`),
		"theme colour is the light --canvas",
	);
	const seen = new Set<string>();
	for (const icon of manifest.icons) {
		const [w, h] = icon.sizes.split("x").map(Number);
		assert.deepEqual(pngSize(icon.src.slice(1)), { width: w, height: h }, icon.src);
		assert.equal(icon.type, "image/png");
		assert.ok(PWA_FILES.has(icon.src), `${icon.src} is allowlisted`);
		seen.add(`${icon.sizes} ${icon.purpose}`);
	}
	for (const need of ["192x192 any", "512x512 any", "512x512 maskable"])
		assert.ok(seen.has(need), need);
	assert.deepEqual(pngSize("apple-touch-icon.png"), { width: 180, height: 180 });
});

test("the icons are deterministic: a second build gives the same bytes", async () => {
	const again = mkdtempSync(path.join(os.tmpdir(), "pibot-pwa-ui2-"));
	try {
		await buildUi(again);
		for (const file of ["icon-192.png", "icon-512.png", "icon-maskable-512.png"]) {
			assert.ok(
				readFileSync(path.join(uiDir, file)).equals(readFileSync(path.join(again, file))),
				file,
			);
		}
	} finally {
		rmSync(again, { recursive: true, force: true });
	}
});

test("the PWA files are public with the right types; everything else still needs the cookie", async () => {
	await withServer(
		async (h) => {
			const publicFiles: [string, string][] = [
				["/manifest.webmanifest", "application/manifest+json"],
				["/sw.js", "text/javascript; charset=utf-8"],
				["/offline.html", "text/html; charset=utf-8"],
				["/icon-192.png", "image/png"],
				["/icon-512.png", "image/png"],
				["/icon-maskable-512.png", "image/png"],
				["/apple-touch-icon.png", "image/png"],
			];
			for (const [url, type] of publicFiles) {
				const reply = await h.request("GET", url, { cookie: false });
				assert.equal(reply.status, 200, url);
				assert.equal(reply.headers["content-type"], type, url);
				assert.equal(reply.headers["cache-control"], "no-cache", url);
				assert.equal(reply.headers["set-cookie"], undefined, url);
			}
			const sw = await h.request("GET", "/sw.js", { cookie: false });
			assert.equal(sw.headers["service-worker-allowed"], "/");
			const offline = await h.request("GET", "/offline.html", { cookie: false });
			assert.equal(offline.headers["content-security-policy"], HTML_CSP);
			assert.doesNotMatch(offline.text, /<script|<style|\sstyle=/i);
			// Only these seven paths are public: the rest of the allowlist and the API still answer 401.
			for (const url of [
				"/",
				"/appearance.js",
				"/app.js",
				"/app.css",
				"/app.js.map",
				"/voice-worklet.js",
				"/api/bots",
			]) {
				assert.equal((await h.request("GET", url, { cookie: false })).status, 401, url);
			}
			// Same whole-path lookup: look-alikes and traversal are 404.
			for (const bad of [
				"/manifest.webmanifest/",
				"/sw.js/../app.js",
				"/%2e%2e/package.json",
				"/SW.JS",
				"/icons/icon-192.png",
			]) {
				const reply = await h.request("GET", bad, { cookie: false });
				assert.ok([400, 401, 404].includes(reply.status), `${bad} → ${reply.status}`);
				assert.notEqual(reply.status, 200, bad);
			}
			assert.equal((await h.request("POST", "/sw.js", { cookie: false, body: {} })).status, 405);
		},
		{ uiDir },
	);
});

test("the public paths are exactly the PWA files, a separate allowlist from the app's", () => {
	assert.deepEqual([...PWA_FILES.keys()].sort(), [
		"/apple-touch-icon.png",
		"/icon-192.png",
		"/icon-512.png",
		"/icon-maskable-512.png",
		"/manifest.webmanifest",
		"/offline.html",
		"/sw.js",
	]);
	for (const url of PWA_FILES.keys()) assert.ok(!UI_FILES.has(url), url);
});

test("the sign-in page has a no-JS form that POSTs /signin with a token field", () => {
	assert.match(SIGN_IN_REQUIRED_HTML, /<form method="post" action="\/signin">/);
	assert.match(SIGN_IN_REQUIRED_HTML, /<input name="token"/);
	assert.match(SIGN_IN_REQUIRED_HTML, /<link rel="stylesheet" href="\/signin\.css">/);
	assert.match(SIGN_IN_REQUIRED_HTML, /<script src="\/signin\.js" defer><\/script>/);
	const withoutSigninScript = SIGN_IN_REQUIRED_HTML.replace(
		'<script src="/signin.js" defer></script>',
		"",
	);
	assert.doesNotMatch(withoutSigninScript, /<script|\sstyle=|\son[a-z]+\s*=/i);
});

test("the service worker caches only the offline page: no /api, no stream, no app.js", () => {
	const sw = readFileSync(path.join(root, "web/sw.js"), "utf8");
	const code = sw.replace(/^\s*\/\/.*$/gm, "");
	assert.doesNotMatch(code, /app\.js|app\.css|\/stream|cache\.put|addAll/);
	assert.doesNotMatch(
		code.replace('startsWith("/api/")', ""),
		/\/api/,
		"/api is only ever excluded",
	);
	assert.match(code, /startsWith\("\/api\/"\) \|\| pathname === "\/signin"\) return/);
	assert.match(code, /const OFFLINE = "\/offline\.html"/);
	assert.match(code, /request\.mode !== "navigate" \|\| request\.method !== "GET"/);
	assert.match(code, /const KILL = false;/, "kill switch ships off");
	assert.match(code, /const VERSION = \d+;/);
	assert.match(
		code,
		/fetch\(request\)\.catch\(/,
		"passed through unchanged; only a network failure falls back",
	);
	assert.equal(readFileSync(path.join(uiDir, "sw.js"), "utf8"), sw);
});

test("index.html: manifest, icons, theme colours, viewport-fit=cover, apple meta", () => {
	const html = readFileSync(path.join(root, "web/index.html"), "utf8");
	const css = uiCss();
	assert.match(html, /<meta name="viewport" content="[^"]*viewport-fit=cover[^"]*">/);
	assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
	assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png">/);
	assert.match(html, /<link rel="icon" type="image\/png"[^>]*href="\/icon-192\.png">/);
	assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
	assert.match(html, /<meta name="apple-mobile-web-app-title" content="Pot">/);
	const dark = css.match(/:root\[data-theme="dark"\] \{\s*--canvas: (#[0-9a-f]{6})/);
	assert.ok(dark?.[1]);
	assert.ok(html.includes(`content="#f5f4f2" media="(prefers-color-scheme: light)"`));
	assert.ok(html.includes(`content="${dark[1]}" media="(prefers-color-scheme: dark)"`));
	assert.doesNotMatch(html, /href="data:/);
});

test("app.css: safe-area insets on the page and the fixed layers, 16px fields on touch, no tap highlight", () => {
	const css = uiCss();
	for (const side of ["top", "right", "bottom", "left"]) {
		assert.ok(css.includes(`env(safe-area-inset-${side})`), side);
	}
	assert.match(css, /\.app \{[^}]*padding: env\(safe-area-inset-top\)/);
	assert.match(css, /\.sidebar \{\s*position: fixed;[^}]*env\(safe-area-inset-left\)/);
	assert.match(
		css,
		/@media \(hover: none\), \(max-width: 767px\) \{\s*:root :is\(input, textarea, select\) \{\s*font-size: 16px;/,
	);
	assert.match(css, /button \{[^}]*-webkit-tap-highlight-color: transparent/);
});

test("the client registers the worker only with serviceWorker and a secure context", async () => {
	const { registerServiceWorker } = await import("../../web/src/register-sw.ts");
	const calls: string[] = [];
	const nav = {
		serviceWorker: {
			register: (url: string) => {
				calls.push(url);
				return Promise.resolve();
			},
		},
	};
	assert.equal(
		registerServiceWorker(nav, false, (run) => run()),
		false,
		"insecure: no",
	);
	assert.equal(
		registerServiceWorker({}, true, (run) => run()),
		false,
		"no serviceWorker: no",
	);
	assert.deepEqual(calls, []);
	assert.equal(
		registerServiceWorker(nav, true, (run) => run()),
		true,
	);
	assert.deepEqual(calls, ["/sw.js"]);
});

/** Run the worker's push handlers against fakes: what it shows, and where a click goes. */
async function loadWorker(
	opts: { fetchFails?: boolean; cacheEmpty?: boolean; focusRejects?: boolean } = {},
) {
	const source = readFileSync(path.join(root, "web/sw.js"), "utf8");
	// biome-ignore lint/suspicious/noExplicitAny: a fake worker scope
	const handlers: Record<string, (event: any) => void> = {};
	const shown: { title: string; options: Record<string, unknown> }[] = [];
	const opened: string[] = [];
	const posted: unknown[] = [];
	const badgeCalls: { op: "set" | "clear"; count?: number }[] = [];
	let badgeShouldReject = false;
	let focused = 0;
	let windows: {
		url: string;
		visibilityState?: string;
		focused?: boolean;
		postMessage(m: unknown): void;
		focus(): Promise<void>;
	}[] = [];
	let notifications: { tag?: string; data?: Record<string, unknown>; close(): void }[] = [];
	const scope = {
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			handlers[type] = fn;
		},
		navigator: {
			setAppBadge: (count?: number) => {
				badgeCalls.push({ op: "set", count });
				return badgeShouldReject ? Promise.reject(new Error("badge fail")) : Promise.resolve();
			},
			clearAppBadge: () => {
				badgeCalls.push({ op: "clear" });
				return badgeShouldReject ? Promise.reject(new Error("clear fail")) : Promise.resolve();
			},
		},
		registration: {
			showNotification: (title: string, options: Record<string, unknown>) => {
				shown.push({ title, options });
				return Promise.resolve();
			},
			getNotifications: (filter?: { tag?: string }) =>
				Promise.resolve(
					filter?.tag ? notifications.filter((item) => item.tag === filter.tag) : notifications,
				),
			unregister: () => Promise.resolve(),
		},
		location: { origin: "https://pot.example" },
		clients: {
			claim: () => Promise.resolve(),
			matchAll: () => Promise.resolve(windows),
			openWindow: (url: string) => {
				opened.push(url);
				return Promise.resolve();
			},
		},
		skipWaiting: () => Promise.resolve(),
	};
	const fakeCaches = {
		match: () => Promise.resolve(opts.cacheEmpty ? undefined : new Response("cached")),
	};
	const fakeFetch = () =>
		opts.fetchFails ? Promise.reject(new Error("offline")) : Promise.resolve(new Response("ok"));
	new Function("self", "caches", "Request", "fetch", source)(
		scope,
		fakeCaches,
		class {},
		fakeFetch,
	);
	return {
		handlers,
		shown,
		opened,
		posted,
		badgeCalls,
		setBadgeShouldReject: (value: boolean) => {
			badgeShouldReject = value;
		},
		setNotifications: (list: { tag?: string; data?: Record<string, unknown>; close(): void }[]) => {
			notifications = list;
		},
		focused: () => focused,
		setWindows: (
			list: (string | { url: string; visibilityState?: string; focused?: boolean })[],
		) => {
			windows = list.map((entry) => {
				const url = typeof entry === "string" ? entry : entry.url;
				const visibilityState = typeof entry === "string" ? undefined : entry.visibilityState;
				const windowFocused = typeof entry === "string" ? undefined : entry.focused;
				return {
					url,
					visibilityState,
					...(windowFocused === undefined ? {} : { focused: windowFocused }),
					postMessage: (m) => posted.push(m),
					focus: () => {
						focused++;
						return opts.focusRejects
							? Promise.reject(new Error("cannot focus"))
							: Promise.resolve();
					},
				};
			});
		},
	};
}

async function push(worker: Awaited<ReturnType<typeof loadWorker>>, data: unknown, raw = false) {
	let waited: Promise<unknown> = Promise.resolve();
	worker.handlers.push?.({
		data: { json: () => (raw ? JSON.parse(data as string) : data) },
		waitUntil: (p: Promise<unknown>) => {
			waited = p;
		},
	});
	await waited;
}

test("the worker shows one generic notification per push: no message text, a tag per target", async () => {
	const worker = await loadWorker();
	await push(worker, { kind: "approval", target: "scout", text: "SECRET", name: "Scout" });
	await push(worker, { kind: "reply", target: "room:r12" });
	await push(worker, "not json{", true); // still visible: browsers require it
	await push(worker, { kind: "reply", target: "../evil" });
	assert.equal(worker.shown.length, 4);
	assert.deepEqual(
		worker.shown.map((n) => n.title),
		["A bot needs you", "New reply", "New reply", "New reply"],
	);
	assert.deepEqual(
		worker.shown.map((n) => n.options.tag),
		["pot:scout", "pot:room:r12", "pot", "pot"],
	);
	assert.equal(worker.shown[0]?.options.body, "Open Pot to see it.");
	assert.deepEqual(worker.shown[0]?.options.data, { kind: "approval", target: "scout" });
	assert.deepEqual(
		worker.shown[3]?.options.data,
		{ kind: "reply", target: "" },
		"a bad target is dropped",
	);
	assert.doesNotMatch(JSON.stringify(worker.shown), /SECRET|Scout/);
});

async function click(worker: Awaited<ReturnType<typeof loadWorker>>, data: unknown) {
	let closed = 0;
	let waited: Promise<unknown> = Promise.resolve();
	worker.handlers.notificationclick?.({
		notification: { close: () => closed++, data },
		waitUntil: (p: Promise<unknown>) => {
			waited = p;
		},
	});
	await waited;
	return closed;
}

test("a click closes the notification, then opens the app at the target or focuses an open window", async () => {
	const worker = await loadWorker();
	assert.equal(await click(worker, { kind: "reply", target: "scout" }), 1);
	assert.deepEqual(worker.opened, ["/#/open/scout"]);
	await click(worker, { kind: "reply", target: "room:r3" });
	assert.equal(worker.opened[1], "/#/open/room%3Ar3");
	await click(worker, { kind: "reply", target: "https://evil.example/x" });
	await click(worker, undefined);
	assert.deepEqual(
		worker.opened.slice(2),
		["/", "/"],
		"an invalid target is just the app, same origin",
	);
	worker.setWindows(["https://other.example/", "https://pot.example/#/settings/general"]);
	await click(worker, { kind: "approval", target: "scout" });
	assert.equal(worker.opened.length, 4, "no new window when one is open");
	assert.equal(worker.focused(), 1);
	assert.deepEqual(worker.posted, [{ type: "pot-open", target: "scout" }]);
});

test("push handlers do not touch fetch or caches; the version moved on", () => {
	const sw = readFileSync(path.join(root, "web/sw.js"), "utf8");
	const part = sw.slice(sw.indexOf('addEventListener("push"'));
	assert.doesNotMatch(part, /caches|fetch\(|cache\./);
	assert.match(sw, /const VERSION = 6;/);
});

test("push titles reflect closed kind/blockedKind, post to visible clients, or sync badge when hidden", async () => {
	const worker = await loadWorker();
	await push(worker, { kind: "approval", blockedKind: "auth", target: "pi", badgeCount: 2 });
	await push(worker, { kind: "approval", blockedKind: "question", target: "scout" });
	await push(worker, {
		kind: "approval",
		blockedKind: "permission",
		target: "ada",
		badgeCount: 0,
	});
	await push(worker, { kind: "error", target: "rex", blockedKind: "auth" });
	await push(worker, { kind: "approval", blockedKind: "evil", target: "pi", badgeCount: -1 });
	assert.deepEqual(
		worker.shown.map((n) => n.title),
		[
			"A bot needs sign-in",
			"A bot has a question",
			"A bot needs you",
			"A bot didn't finish",
			"A bot needs you",
		],
	);
	assert.deepEqual(worker.shown[0]?.options.data, {
		kind: "approval",
		target: "pi",
		blockedKind: "auth",
	});
	assert.deepEqual(worker.shown[3]?.options.data, { kind: "error", target: "rex" });
	assert.deepEqual(worker.shown[4]?.options.data, { kind: "approval", target: "pi" });
	assert.deepEqual(worker.badgeCalls, [{ op: "set", count: 2 }, { op: "clear" }]);

	// Rejected badge calls do not break push delivery.
	worker.setBadgeShouldReject(true);
	await push(worker, { kind: "reply", target: "pi", badgeCount: 4 });
	assert.equal(worker.shown.length, 6);
	worker.setBadgeShouldReject(false);

	// When a same-origin window is visible and focused, SW posts pot-push-received and lets React own the badge.
	worker.badgeCalls.length = 0;
	worker.setWindows([
		{ url: "https://other.example/", visibilityState: "visible", focused: true },
		{ url: "https://pot.example/", visibilityState: "visible", focused: true },
	]);
	await push(worker, { kind: "reply", target: "pi", badgeCount: 5 });
	assert.deepEqual(worker.posted, [{ type: "pot-push-received" }]);
	assert.deepEqual(worker.badgeCalls, []);

	// An unfocused visible desktop window must not suppress setAppBadge or claim pot-push-received.
	worker.posted.length = 0;
	worker.badgeCalls.length = 0;
	worker.setWindows([{ url: "https://pot.example/", visibilityState: "visible", focused: false }]);
	await push(worker, { kind: "reply", target: "pi", badgeCount: 3 });
	assert.deepEqual(worker.posted, []);
	assert.deepEqual(worker.badgeCalls, [{ op: "set", count: 3 }]);
});

test("message listener handles pot-dismiss and pot-dismiss-all with strict target/kind validation", async () => {
	const worker = await loadWorker();
	const closed: string[] = [];
	const items = [
		{
			tag: "pot:pi",
			data: { kind: "approval", target: "pi" },
			close: () => closed.push("pi:approval"),
		},
		{ tag: "pot:pi", data: { kind: "reply", target: "pi" }, close: () => closed.push("pi:reply") },
		{
			tag: "pot:room:r1",
			data: { kind: "reply", target: "room:r1" },
			close: () => closed.push("room:reply"),
		},
	];
	worker.setNotifications(items);

	const sendMsg = async (data: unknown) => {
		let waited: Promise<unknown> = Promise.resolve();
		worker.handlers.message?.({
			data,
			waitUntil: (p: Promise<unknown>) => {
				waited = p;
			},
		});
		await waited;
	};

	await sendMsg({ type: "pot-dismiss", target: "../bad" });
	await sendMsg({ type: "pot-dismiss", target: "pi", kind: "invalid" });
	assert.deepEqual(closed, []);

	await sendMsg({ type: "pot-dismiss", target: "pi", kind: "approval" });
	assert.deepEqual(closed, ["pi:approval"]);

	await sendMsg({ type: "pot-dismiss", target: "room:r1" });
	assert.deepEqual(closed, ["pi:approval", "room:reply"]);

	await sendMsg({ type: "pot-dismiss-all" });
	assert.deepEqual(closed, ["pi:approval", "room:reply", "pi:approval", "pi:reply", "room:reply"]);
});

test("message listener handles pot-reconcile-approvals, closing only stale approval notifications", async () => {
	const worker = await loadWorker();
	const closed: string[] = [];
	worker.setNotifications([
		{
			tag: "pot:pi",
			data: { kind: "approval", target: "pi" },
			close: () => closed.push("pi:approval"),
		},
		{
			tag: "pot:scout",
			data: { kind: "approval", target: "scout" },
			close: () => closed.push("scout:approval"),
		},
		{
			tag: "pot:room:r1",
			data: { kind: "approval", target: "room:r1" },
			close: () => closed.push("room:approval"),
		},
		{
			tag: "pot:scout",
			data: { kind: "reply", target: "scout" },
			close: () => closed.push("scout:reply"),
		},
		{
			tag: "pot:rex",
			data: { kind: "error", target: "rex" },
			close: () => closed.push("rex:error"),
		},
	]);

	const sendMsg = async (data: unknown) => {
		let waited: Promise<unknown> = Promise.resolve();
		worker.handlers.message?.({
			data,
			waitUntil: (p: Promise<unknown>) => {
				waited = p;
			},
		});
		await waited;
	};

	await sendMsg({ type: "pot-reconcile-approvals", activeTargets: "not-an-array" });
	assert.deepEqual(closed, []);

	// Invalid targets in activeTargets are ignored, so pi (still active) stays open while scout & room:r1 close.
	await sendMsg({
		type: "pot-reconcile-approvals",
		activeTargets: ["pi", "../evil", "room:r99"],
	});
	assert.deepEqual(closed, ["scout:approval", "room:approval"]);

	// Empty activeTargets closes every approval notification while leaving reply and error untouched.
	closed.length = 0;
	await sendMsg({ type: "pot-reconcile-approvals", activeTargets: [] });
	assert.deepEqual(closed, ["pi:approval", "scout:approval", "room:approval"]);
});

test("sw.js hardening: missing offline cache returns 503 Response, notificationclick survives malformed URL/focus rejection, and pushsubscriptionchange filters same-origin", async () => {
	// 1. Offline fetch fallback when cache misses returns a valid 503 Response (never undefined)
	const worker = await loadWorker({ fetchFails: true, cacheEmpty: true });
	let responsePromise: Promise<Response> | undefined;
	worker.handlers.fetch?.({
		request: { mode: "navigate", method: "GET", url: "https://pot.example/" },
		respondWith: (p: Promise<Response>) => {
			responsePromise = p;
		},
	});
	assert.ok(responsePromise);
	const res = await responsePromise;
	assert.equal(res.status, 503);

	// 2. notificationclick skips malformed client.url and falls back to openWindow when focus() rejects
	const worker2 = await loadWorker({ focusRejects: true });
	worker2.setWindows(["not a valid url", "https://pot.example/"]);
	await click(worker2, { kind: "reply", target: "scout" });
	assert.deepEqual(worker2.opened, ["/#/open/scout"]);

	// 3. pushsubscriptionchange only posts to same-origin windows
	const worker3 = await loadWorker();
	worker3.setWindows(["not a valid url", "https://other.example/", "https://pot.example/"]);
	let waited: Promise<unknown> = Promise.resolve();
	worker3.handlers.pushsubscriptionchange?.({
		waitUntil: (p: Promise<unknown>) => {
			waited = p;
		},
	});
	await waited;
	assert.deepEqual(worker3.posted, [{ type: "pot-push-changed" }]);

	// 4. bootLocale resets activeLocale to "en" if loadMessages rejects
	const { bootLocale, locale, LANG_KEY } = await import("../../web/src/i18n.ts");
	const g = globalThis as unknown as {
		localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void };
		document?: { documentElement?: { lang: string } };
	};
	const prevLs = g.localStorage;
	const prevDoc = g.document;
	try {
		g.localStorage = { getItem: (k) => (k === LANG_KEY ? "vi" : null), setItem() {} };
		g.document = { documentElement: { lang: "en" } };
		await assert.rejects(() => bootLocale(async () => Promise.reject(new Error("chunk 404"))));
		assert.equal(locale(), "en");
		assert.equal(g.document.documentElement?.lang, "en");
	} finally {
		if (prevLs === undefined) delete g.localStorage;
		else g.localStorage = prevLs;
		if (prevDoc === undefined) delete g.document;
		else g.document = prevDoc;
	}
});
