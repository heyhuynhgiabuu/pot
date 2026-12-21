// M2b UI serving: the build, the strict CSP, the fixed asset allowlist, auth on `/`, logout.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { build } from "esbuild";
import { buildUi } from "../../scripts/build-ui.ts";
import {
	MAX_CSS_GZIP,
	MAX_FIRST_LOAD_JS_GZIP,
	MEASURED_CSS_GZIP,
	MEASURED_FIRST_LOAD_JS_GZIP,
} from "../../scripts/ui-budget.ts";
import { Auth, loadOwnerKey, SESSION_COOKIE } from "../../src/web/auth.ts";
import { APP_CSP, HTML_CSP } from "../../src/web/page.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { readUiManifest, UI_FILES, UI_MANIFEST_FILE } from "../../src/web/static.ts";
import type { Reply } from "./helpers.ts";
import { withServer } from "./helpers.ts";

const STRICT_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const APP_FRAME_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; media-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const ALLOWED_PATHS = [
	"/",
	"/app.css",
	"/app.js",
	"/app.js.map",
	"/appearance.js",
	"/voice-worklet.js",
];

let uiDir = "";
before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-ui-"));
	await buildUi(uiDir);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

/** A request with the path exactly as given (http.request(url) would normalize `..`). */
function rawGet(
	web: { port: number },
	rawPath: string,
	headers: Record<string, string>,
	method = "GET",
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ host: "127.0.0.1", port: web.port, path: rawPath, method, headers },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text: Buffer.concat(chunks).toString("utf8"),
						json: undefined,
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

test("the CSP is the strict policy: no unsafe-inline, no unsafe-eval; APP_CSP adds only frame-src 'self'", () => {
	assert.equal(HTML_CSP, STRICT_CSP);
	assert.equal(APP_CSP, APP_FRAME_CSP);
	assert.doesNotMatch(HTML_CSP, /unsafe-/);
	assert.doesNotMatch(APP_CSP, /unsafe-/);
});

test("build:ui produces index.html, app.js (+ map), chunks (+ manifest) and app.css; the page has no inline script or style", async () => {
	assert.deepEqual(readdirSync(uiDir).sort(), [
		"app.css",
		"app.js",
		"app.js.map",
		"appearance.js",
		"apple-touch-icon.png",
		"chunks",
		"icon-192.png",
		"icon-512.png",
		"icon-maskable-512.png",
		"index.html",
		"manifest.webmanifest",
		"offline.html",
		"signin.css",
		"signin.js",
		"sw.js",
		UI_MANIFEST_FILE,
		"voice-worklet.js",
	]);
	for (const name of readdirSync(uiDir)) {
		if (name === "chunks") continue;
		assert.ok(statSync(path.join(uiDir, name)).size > 100, name);
	}
	// app.css is the bundle of web/app.css's imports (docs/css-structure.md), not a copy of the @import list.
	const css = readFileSync(path.join(uiDir, "app.css"), "utf8");
	assert.doesNotMatch(css, /@import/);
	assert.match(css, /--canvas:/, "tokens.css, the first file");
	assert.match(css, /:root\[data-motion=reduced\]/, "reduce-motion.css, the last file");
	const manifest = await readUiManifest(uiDir);
	assert.ok(manifest.chunks.length > 0, "at least one split chunk");
	assert.ok(manifest.firstLoad.includes("app.js"), "entry is in firstLoad");
	for (const chunk of manifest.chunks) {
		const minBytes = chunk.endsWith(".map") ? 50 : 100;
		assert.ok(statSync(path.join(uiDir, chunk)).size > minBytes, chunk);
	}
	const html = readFileSync(path.join(uiDir, "index.html"), "utf8");
	assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
	assert.match(html, /<link rel="stylesheet" href="\/app\.css">/);
	assert.match(
		html,
		/<script src="\/appearance\.js"><\/script>\s*<link rel="stylesheet" href="\/app\.css">/,
	);
	assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, "no inline <script>");
	assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/i, "no inline style or handler");
	assert.doesNotMatch(html, /https?:\/\//, "no external URL");
	const map = JSON.parse(readFileSync(path.join(uiDir, "app.js.map"), "utf8"));
	assert.ok(map.sources.some((source: string) => source.endsWith("web/src/App.tsx")));
	const js = readFileSync(path.join(uiDir, "app.js"), "utf8");
	assert.match(js, /sourceMappingURL=app\.js\.map/);
});

test("the UI sources never use raw HTML or eval", () => {
	const dir = path.join(import.meta.dirname, "..", "..", "web", "src");
	const forbidden =
		/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|srcdoc/;
	let checked = 0;
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const fullPath = path.join(entry.parentPath, entry.name);
		assert.doesNotMatch(readFileSync(fullPath, "utf8"), forbidden, path.relative(dir, fullPath));
		checked++;
	}
	assert.ok(checked >= 8);
});

test("/ serves index.html with the strict CSP; assets have the right types and cache headers", async () => {
	await withServer(
		async (h) => {
			const index = await h.get("/");
			assert.equal(index.status, 200);
			assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
			assert.equal(index.headers["content-security-policy"], APP_FRAME_CSP);
			assert.equal(index.headers["cache-control"], "private, no-cache");
			assert.equal(index.headers["x-content-type-options"], "nosniff");
			assert.equal(index.headers["x-frame-options"], "DENY");
			assert.equal(index.text, readFileSync(path.join(uiDir, "index.html"), "utf8"));

			// Unauthenticated /, /signin, /offline.html, and /import keep strict HTML_CSP (no frame-src).
			for (const [route, cookie] of [
				["/", false],
				["/signin?token=bad", false],
				["/offline.html", false],
				["/import", false],
			] as const) {
				const strictReply = await h.request("GET", route, { cookie });
				assert.equal(strictReply.headers["content-security-policy"], STRICT_CSP, route);
			}

			const expected: [string, string][] = [
				["/appearance.js", "text/javascript; charset=utf-8"],
				["/app.js", "text/javascript; charset=utf-8"],
				["/app.css", "text/css; charset=utf-8"],
				["/app.js.map", "application/json; charset=utf-8"],
				["/voice-worklet.js", "text/javascript; charset=utf-8"],
			];
			for (const [url, type] of expected) {
				const reply = await h.get(url);
				assert.equal(reply.status, 200, url);
				assert.equal(reply.headers["content-type"], type, url);
				assert.equal(reply.headers["cache-control"], "private, no-cache", url);
				assert.equal(reply.text, readFileSync(path.join(uiDir, url.slice(1)), "utf8"), url);
			}

			// Revalidation: the ETag gives 304 with no body.
			const etag = index.headers.etag as string;
			assert.ok(etag);
			const again = await h.request("GET", "/", { headers: { "If-None-Match": etag } });
			assert.equal(again.status, 304);
			assert.equal(again.text, "");
			// HEAD: headers only.
			const head = await h.request("HEAD", "/app.js");
			assert.equal(head.status, 200);
			assert.equal(head.text, "");
			assert.ok(Number(head.headers["content-length"]) > 1000);
			// Not a GET/HEAD: refused.
			const post = await h.request("POST", "/app.js", { body: {} });
			assert.equal(post.status, 405);
		},
		{ uiDir },
	);
});

test("only the allowlisted paths exist; traversal and look-alikes are 404 (also when signed in)", async () => {
	assert.deepEqual([...UI_FILES.keys()].sort(), ALLOWED_PATHS);
	const manifest = await readUiManifest(uiDir);
	await withServer(
		async (h) => {
			// Generated chunks in the manifest are served with the right type and cache headers when signed in.
			for (const chunk of manifest.chunks) {
				const url = `/${chunk}`;
				const reply = await h.get(url);
				assert.equal(reply.status, 200, url);
				assert.equal(
					reply.headers["content-type"],
					chunk.endsWith(".js.map")
						? "application/json; charset=utf-8"
						: "text/javascript; charset=utf-8",
					url,
				);
				assert.equal(reply.headers["cache-control"], "private, max-age=31536000, immutable", url);
				assert.equal(reply.text, readFileSync(path.join(uiDir, chunk), "utf8"), url);
				// Unauthenticated chunk requests are refused with 401.
				assert.equal((await h.request("GET", url, { cookie: false })).status, 401, `${url} unauth`);
			}

			const paths = [
				"/../package.json",
				"/%2e%2e/package.json",
				"/..%2fpackage.json",
				"/%2e%2e%2f%2e%2e%2fetc/passwd",
				"/app.js/../../package.json",
				"/app.js/",
				"/app.js%00.txt",
				"/app.js%2f..%2fapp.css",
				"/APP.JS",
				"/index.html",
				"/web/index.html",
				"/dist/ui/app.js",
				"/src/server.ts",
				"/package.json",
				"/.env",
				"/__proto__",
				"/constructor",
				"/toString",
				"/\\..\\package.json",
				"/%5c..%5cpackage.json",
				"/ui-manifest.json",
				"/chunks/not-a-built-chunk.js",
				"/chunks/../package.json",
				"/chunks/%2e%2e%2fapp.js",
				"/chunks/..%2fapp.js",
				"/chunks/%2e%2e/package.json",
				"/chunks/%5c..%5cpackage.json",
				"/chunks/Settings-FAKE.js/",
			];
			for (const rawPath of paths) {
				const reply = await rawGet(h.web, rawPath, { Cookie: h.cookie });
				assert.ok(reply.status === 404 || reply.status === 400, `${rawPath} → ${reply.status}`);
				assert.doesNotMatch(reply.text, /"name": "pi-bot"|<div id="root">/, rawPath);
			}
		},
		{ uiDir },
	);
});

test("without a session: / is a 401 sign-in page (strict CSP), assets and the API are 401", async () => {
	await withServer(
		async (h) => {
			const index = await h.request("GET", "/", { cookie: false });
			assert.equal(index.status, 401);
			assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
			assert.equal(index.headers["content-security-policy"], STRICT_CSP);
			assert.match(index.text, /one-time sign-in link/);
			assert.match(index.text, /<link rel="stylesheet" href="\/signin\.css">/);
			assert.match(index.text, /<script src="\/signin\.js" defer><\/script>/);
			const withoutSigninScript = index.text.replace(
				'<script src="/signin.js" defer></script>',
				"",
			);
			assert.doesNotMatch(withoutSigninScript, /<script|\sstyle=|\son[a-z]+\s*=/i);
			for (const url of ["/app.js", "/app.css", "/app.js.map", "/api/bots"]) {
				assert.equal((await h.request("GET", url, { cookie: false })).status, 401, url);
			}
			const forged = await h.request("GET", "/", {
				cookie: `${SESSION_COOKIE}=v1.9999999999999.x.y`,
			});
			assert.equal(forged.status, 401);
			// The sign-in landing page has the strict CSP too.
			const landing = await rawGet(
				h.web,
				new URL(h.web.signinUrl()).pathname + new URL(h.web.signinUrl()).search,
				{},
			);
			assert.equal(landing.status, 200);
			assert.equal(landing.headers["content-security-policy"], STRICT_CSP);
		},
		{ uiDir },
	);
});

test("a missing build is a clear 503, not a crash", async () => {
	const empty = mkdtempSync(path.join(os.tmpdir(), "pibot-ui-empty-"));
	try {
		await withServer(
			async (h) => {
				const reply = await h.get("/");
				assert.equal(reply.status, 503);
				assert.match(reply.json.error, /npm run build:ui/);
				assert.equal((await h.get("/api/bots")).status, 200, "the API is unaffected");
			},
			{ uiDir: empty },
		);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});

test("logout: clears the cookie (Max-Age=0), revokes it, follows the CSRF rules; sign-in works again", async () => {
	await withServer(
		async (h) => {
			assert.equal((await h.get("/api/bots")).status, 200);
			// CSRF rules: Origin must match, content type must be JSON, method POST.
			assert.equal((await h.request("POST", "/api/logout", { proper: false })).status, 403);
			assert.equal(
				(await h.request("POST", "/api/logout", { headers: { Origin: "http://evil.example" } }))
					.status,
				403,
			);
			assert.equal(
				(await h.request("POST", "/api/logout", { headers: { "Content-Type": "text/plain" } }))
					.status,
				415,
			);
			assert.equal((await h.request("GET", "/api/logout")).status, 405);
			assert.equal((await h.get("/api/bots")).status, 200, "refused logouts changed nothing");

			const out = await h.post("/api/logout");
			assert.equal(out.status, 200);
			assert.deepEqual(out.json, { ok: true });
			const cleared = out.headers["set-cookie"]?.[0] ?? "";
			assert.match(cleared, new RegExp(`^${SESSION_COOKIE}=;`));
			assert.match(cleared, /; Max-Age=0/);
			assert.match(cleared, /; Path=\//);
			assert.match(cleared, /; HttpOnly/);
			assert.match(cleared, /; SameSite=Lax/);

			// Server-side: the old cookie value no longer works (its record left sessions.json, so a restart keeps it dead).
			assert.equal((await h.get("/api/bots")).status, 401);
			assert.equal((await h.get("/")).status, 401);
			// Logging out again, or with no cookie at all, still clears the browser's cookie.
			const again = await h.request("POST", "/api/logout", { body: {}, cookie: false });
			assert.equal(again.status, 200);
			assert.match(again.headers["set-cookie"]?.[0] ?? "", /Max-Age=0/);

			// Restart: a new Auth over the same state dir still refuses the logged-out cookie.
			const restarted = new Auth(loadOwnerKey(h.bot.stateDir), new SessionStore(h.bot.stateDir));
			assert.equal(restarted.verifySession(h.cookie.slice(`${SESSION_COOKIE}=`.length)), false);

			// A fresh sign-in gets a different, working cookie.
			const fresh = h.auth.createSession();
			assert.equal(
				(await h.request("GET", "/api/bots", { cookie: `${SESSION_COOKIE}=${fresh}` })).status,
				200,
			);
		},
		{ uiDir },
	);
});

test("malformed ui-manifest.json falls back to an empty manifest and 404 on /chunks/* (never 500)", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-ui-bad-manifest-"));
	try {
		for (const payload of [
			"{truncated",
			"null",
			"[]",
			"42",
			'"string"',
			JSON.stringify({ chunks: ["../escape.js", 123], firstLoad: [null, "../x.js"] }),
		]) {
			writeFileSync(path.join(dir, UI_MANIFEST_FILE), payload);
			const manifest = await readUiManifest(dir);
			assert.deepEqual(manifest, { chunks: [], firstLoad: [] }, payload);
		}
		writeFileSync(path.join(dir, UI_MANIFEST_FILE), "{bad json");
		await withServer(
			async (h) => {
				const reply = await h.get("/chunks/Settings-ANY.js");
				assert.equal(reply.status, 404);
			},
			{ uiDir: dir },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("scripts/ui-budget.ts is safe to import and uses exact integer ceiling math", () => {
	assert.equal(MAX_FIRST_LOAD_JS_GZIP, Math.floor((MEASURED_FIRST_LOAD_JS_GZIP * 11 + 9) / 10));
	assert.equal(MAX_FIRST_LOAD_JS_GZIP, 213_858);
	assert.equal(MAX_CSS_GZIP, Math.floor((MEASURED_CSS_GZIP * 11 + 9) / 10));
	assert.equal(MAX_CSS_GZIP, 43_823);
});

function dummyScreen() {
	return null;
}

test("LazyBoundary renders an accessible Reload/Close modal on rejected lazy import and sits outside inert .app", async () => {
	const root = path.resolve(import.meta.dirname, "../..");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-boundary-"));
	try {
		const outfile = path.join(dir, "boundary.cjs");
		await build({
			stdin: {
				contents: `
					import { renderToString } from "react-dom/server";
					import { createElement } from "react";
					import { LazyBoundary, lazyScreen } from "./web/src/LazyBoundary.tsx";
					export { LazyBoundary, lazyScreen };
					export function renderError(title) {
						const boundary = new LazyBoundary({ title, active: true, onClose: () => {}, children: null });
						boundary.state = { error: new Error("chunk 404"), prevActive: true };
						return renderToString(boundary.render());
					}
				`,
				resolveDir: root,
				loader: "ts",
				sourcefile: "boundary-entry.ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const mod = createRequire(import.meta.url)(outfile) as {
			LazyBoundary: {
				new (props: {
					title: string;
					active: boolean;
					onClose: () => void;
					onReload?: () => void;
					children: unknown;
				}): {
					state: { error: Error | undefined; prevActive: boolean };
					setState: (s: unknown) => void;
					render: () => unknown;
				};
				getDerivedStateFromError: (error: Error) => { error: Error };
				getDerivedStateFromProps: (
					props: { active: boolean },
					state: { error: Error | undefined; prevActive: boolean },
				) => { prevActive: boolean; error: Error | undefined } | null;
			};
			lazyScreen: (
				load: () => Promise<() => null>,
			) => [(props: Record<string, never>) => unknown, () => void];
			renderError: (title: string) => string;
		};

		// Error fallback renders an accessible dialog + alert with manual Close & Reload page buttons.
		const html = mod.renderError("Settings");
		assert.match(html, /<dialog\b[^>]*aria-labelledby="lazy-error-settings-title"/);
		assert.match(html, /aria-describedby="lazy-error-settings-desc"/);
		assert.match(html, /role="alert"/);
		assert.match(html, /Couldn&#x27;t open Settings/);
		assert.match(html, />Close<\/button>/);
		assert.match(html, />Reload page<\/button>/);

		// getDerivedStateFromError captures error; getDerivedStateFromProps clears it when active becomes false.
		const err = new Error("Failed to fetch dynamically imported module");
		const derived = mod.LazyBoundary.getDerivedStateFromError(err);
		assert.equal(derived.error, err);
		assert.deepEqual(
			mod.LazyBoundary.getDerivedStateFromProps(
				{ active: false },
				{ error: err, prevActive: true },
			),
			{ prevActive: false, error: undefined },
		);

		// Close and Reload callbacks work and reset state without auto-reloading.
		let closed = 0;
		let reloaded = 0;
		const states: unknown[] = [];
		const instance = new mod.LazyBoundary({
			title: "Connect apps",
			active: true,
			onClose: () => closed++,
			onReload: () => reloaded++,
			children: null,
		});
		instance.state = { error: err, prevActive: true };
		instance.setState = (next) => states.push(next);
		const tree = instance.render() as {
			props: { children: unknown[] };
		};
		const actions = tree.props.children[2] as {
			props: { children: [{ props: { onClick: () => void } }, { props: { onClick: () => void } }] };
		};
		actions.props.children[0].props.onClick();
		assert.equal(closed, 1);
		assert.equal(reloaded, 0);
		assert.deepEqual(states, [{ error: undefined }]);
		actions.props.children[1].props.onClick();
		assert.equal(reloaded, 1);

		// lazyScreen rejects on failed import and resets on reset() so a subsequent attempt retries.
		let tries = 0;
		const [Screen, reset] = mod.lazyScreen(() => {
			tries++;
			if (tries === 1) return Promise.reject(new Error("chunk 404"));
			return Promise.resolve(dummyScreen);
		});
		const first = Screen({}) as { type: { _init: (p: unknown) => unknown; _payload: unknown } };
		await assert.rejects(async () => {
			try {
				first.type._init(first.type._payload);
			} catch (thrown) {
				if (thrown && typeof (thrown as PromiseLike<unknown>).then === "function") {
					await thrown;
				} else {
					throw thrown;
				}
			}
			first.type._init(first.type._payload);
		}, /chunk 404/);
		assert.equal(tries, 1);
		reset();
		const second = Screen({}) as { type: { _init: (p: unknown) => unknown; _payload: unknown } };
		let resolved: unknown;
		try {
			resolved = second.type._init(second.type._payload);
		} catch (thrown) {
			if (thrown && typeof (thrown as PromiseLike<unknown>).then === "function") {
				await thrown;
				resolved = second.type._init(second.type._payload);
			} else {
				throw thrown;
			}
		}
		assert.equal(tries, 2);
		assert.equal(resolved, dummyScreen);

		// App.tsx puts both LazyBoundary wrappers outside the inert .app container.
		const appSource = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
		assert.ok(
			appSource.search(/<LazyBoundary\s+title="Settings"/) > appSource.indexOf("</main>"),
			"Settings LazyBoundary is outside the inert .app shell",
		);
		assert.ok(
			appSource.search(/<LazyBoundary\s+title="Connect apps"/) > appSource.indexOf("</main>"),
			"Connect apps LazyBoundary is outside the inert .app shell",
		);
		assert.doesNotMatch(
			readFileSync(path.join(root, "web/src/LazyBoundary.tsx"), "utf8"),
			/setTimeout|setInterval/,
			"no auto-reload timer",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("QueuedBoundary renders inline Retry/Reload without Modal when chunk fails and clears when count is 0", async () => {
	const { pathToFileURL } = await import("node:url");
	const root = path.resolve(".");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-queued-boundary-"));
	try {
		const entry = path.join(dir, "entry.tsx");
		writeFileSync(
			entry,
			`
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueuedBoundary } from ${JSON.stringify(path.join(root, "web/src/Chat.tsx"))};
export function check() {
	const failedState = QueuedBoundary.getDerivedStateFromError();
	const instance = new QueuedBoundary({
		count: 2,
		resetKey: "pi",
		onReset: () => {},
		children: createElement("div", null, "ok"),
	});
	instance.state = { failed: true, prevKey: "pi" };
	const html = renderToStaticMarkup(instance.render() as React.ReactElement);
	const clearedOnZero = QueuedBoundary.getDerivedStateFromProps(
		{ count: 0, resetKey: "pi", onReset: () => {}, children: null },
		{ failed: true, prevKey: "pi" },
	);
	const clearedOnSlug = QueuedBoundary.getDerivedStateFromProps(
		{ count: 2, resetKey: "scout", onReset: () => {}, children: null },
		{ failed: true, prevKey: "pi" },
	);
	return { failedState, html, clearedOnZero, clearedOnSlug };
}
`,
		);
		const outFile = path.join(dir, "bundle.cjs");
		await build({
			entryPoints: [entry],
			bundle: true,
			platform: "node",
			format: "cjs",
			nodePaths: [path.join(root, "node_modules")],
			outfile: outFile,
			jsx: "automatic",
			logLevel: "error",
		});
		const mod = (await import(pathToFileURL(outFile).href)) as {
			check?: () => {
				failedState: { failed?: boolean };
				html: string;
				clearedOnZero: unknown;
				clearedOnSlug: unknown;
			};
			default?: {
				check?: () => {
					failedState: { failed?: boolean };
					html: string;
					clearedOnZero: unknown;
					clearedOnSlug: unknown;
				};
			};
		};
		const check = mod.check ?? mod.default?.check;
		assert.ok(check);
		const res = check();
		assert.equal(res.failedState.failed, true);
		assert.match(res.html, /queued-tray/);
		assert.match(res.html, /Queued messages \(2\) couldn&#x27;t load\./);
		assert.match(res.html, />Retry</);
		assert.match(res.html, />Reload page</);
		assert.doesNotMatch(
			res.html,
			/<dialog\b/i,
			"QueuedBoundary must never render a blocking Modal",
		);
		assert.deepEqual(res.clearedOnZero, { failed: false, prevKey: "pi" });
		assert.deepEqual(res.clearedOnSlug, { failed: false, prevKey: "scout" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TimelineCardBoundary clears per-entry error on resetKey, retryGen, and failed unmount; lazyScreen resets only after failure", async () => {
	const { pathToFileURL } = await import("node:url");
	const root = path.resolve(".");
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-card-boundary-"));
	try {
		const entry = path.join(dir, "entry.tsx");
		writeFileSync(
			entry,
			`
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TimelineCardBoundary } from ${JSON.stringify(path.join(root, "web/src/Chat.tsx"))};
import { lazyScreen } from ${JSON.stringify(path.join(root, "web/src/LazyBoundary.tsx"))};
export async function check() {
	const err = new Error("chunk failed");
	const failedState = TimelineCardBoundary.getDerivedStateFromError(err);
	const calls: string[] = [];
	const instance = new TimelineCardBoundary({
		resetKey: "pi",
		retryGen: 0,
		onReset: () => calls.push("reset"),
		onClearError: () => calls.push("clear"),
		children: createElement("div", null, "ok"),
	});
	instance.setState = (next) => calls.push("setState:" + JSON.stringify(next));
	instance.state = { error: err };
	const html = renderToStaticMarkup(instance.render() as React.ReactElement);

	// Same props -> no-op.
	instance.componentDidUpdate(
		{ resetKey: "pi", retryGen: 0, onReset: () => {}, children: null },
		{ error: err },
	);
	const afterSame = [...calls];

	// Sibling retryGen bump clears local error state without double-calling onReset().
	calls.length = 0;
	instance.props = { ...instance.props, retryGen: 1 };
	instance.componentDidUpdate(
		{ resetKey: "pi", retryGen: 0, onReset: () => {}, children: null },
		{ error: err },
	);
	const afterRetryGen = [...calls];

	// resetKey change resets lazyScreen and clears error BEFORE clearing local error state.
	calls.length = 0;
	instance.props = { ...instance.props, resetKey: "scout" };
	instance.componentDidUpdate(
		{ resetKey: "pi", retryGen: 1, onReset: () => {}, children: null },
		{ error: err },
	);
	const afterResetKey = [...calls];

	// Unmount while failed calls onReset() and onClearError(); unmount while healthy does neither.
	calls.length = 0;
	instance.componentWillUnmount();
	const afterUnmountFailed = [...calls];
	calls.length = 0;
	instance.state = { error: undefined };
	instance.componentWillUnmount();
	const afterUnmountHealthy = [...calls];

	// lazyScreen.reset() is a no-op after a successful load, and bumps generation after a rejection.
	const okComp = () => null;
	let okLoads = 0;
	const [OkScreen, resetOk] = lazyScreen(async () => {
		okLoads += 1;
		return okComp;
	});
	const okEl = OkScreen({}) as { type: { _init: (p: unknown) => unknown; _payload: unknown } };
	try {
		okEl.type._init(okEl.type._payload);
	} catch (thrown) {
		if (thrown && typeof (thrown as PromiseLike<unknown>).then === "function") await thrown;
		okEl.type._init(okEl.type._payload);
	}
	const okGenBefore = resetOk.generation?.();
	resetOk();
	const okGenAfter = resetOk.generation?.();

	let badLoads = 0;
	const [BadScreen, resetBad] = lazyScreen(async () => {
		badLoads += 1;
		if (badLoads === 1) throw new Error("boom");
		return okComp;
	});
	const badEl = BadScreen({}) as { type: { _init: (p: unknown) => unknown; _payload: unknown } };
	try {
		badEl.type._init(badEl.type._payload);
	} catch (thrown) {
		if (thrown && typeof (thrown as PromiseLike<unknown>).then === "function") {
			try {
				await thrown;
			} catch {}
		}
	}
	try {
		badEl.type._init(badEl.type._payload);
	} catch {}
	const badGenBefore = resetBad.generation?.();
	resetBad();
	const badGenAfter = resetBad.generation?.();

	return {
		failed: failedState.error === err,
		html,
		afterSame,
		afterRetryGen,
		afterResetKey,
		afterUnmountFailed,
		afterUnmountHealthy,
		okLoads,
		okGenBefore,
		okGenAfter,
		badGenBefore,
		badGenAfter,
	};
}
`,
		);
		const outFile = path.join(dir, "bundle.cjs");
		await build({
			entryPoints: [entry],
			bundle: true,
			platform: "node",
			format: "cjs",
			nodePaths: [path.join(root, "node_modules")],
			outfile: outFile,
			jsx: "automatic",
			logLevel: "error",
		});
		const mod = (await import(pathToFileURL(outFile).href)) as {
			check?: () => Promise<{
				failed: boolean;
				html: string;
				afterSame: string[];
				afterRetryGen: string[];
				afterResetKey: string[];
				afterUnmountFailed: string[];
				afterUnmountHealthy: string[];
				okLoads: number;
				okGenBefore: number;
				okGenAfter: number;
				badGenBefore: number;
				badGenAfter: number;
			}>;
			default?: {
				check?: () => Promise<{
					failed: boolean;
					html: string;
					afterSame: string[];
					afterRetryGen: string[];
					afterResetKey: string[];
					afterUnmountFailed: string[];
					afterUnmountHealthy: string[];
					okLoads: number;
					okGenBefore: number;
					okGenAfter: number;
					badGenBefore: number;
					badGenAfter: number;
				}>;
			};
		};
		const check = mod.check ?? mod.default?.check;
		assert.ok(check);
		const res = await check();
		assert.equal(res.failed, true);
		assert.match(res.html, /class="note" role="alert"/);
		assert.match(res.html, /This card couldn&#x27;t load\./);
		assert.match(res.html, />Retry</);
		assert.match(res.html, />Reload page</);
		assert.doesNotMatch(
			res.html,
			/<dialog\b/i,
			"TimelineCardBoundary must never render a blocking Modal",
		);
		assert.deepEqual(res.afterSame, []);
		assert.deepEqual(res.afterRetryGen, ["clear", "setState:{}"]);
		assert.deepEqual(res.afterResetKey, ["reset", "clear", "setState:{}"]);
		assert.deepEqual(res.afterUnmountFailed, ["reset", "clear"]);
		assert.deepEqual(res.afterUnmountHealthy, []);
		assert.equal(res.okLoads, 1);
		assert.equal(res.okGenBefore, 0);
		assert.equal(res.okGenAfter, 0);
		assert.equal(res.badGenBefore, 0);
		assert.equal(res.badGenAfter, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
