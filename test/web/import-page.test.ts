// The recipient's way in (docs/share-plan.md D5, slice S5): a published link's "Add to my Pi Bot" opens this app's
// `/import#t=<base64url snapshot>`. The page is the app's own shell, served WITHOUT the session cookie (a cross-site
// top-level navigation drops the SameSite=Strict cookie), and it carries nothing: the payload rides in the URL fragment,
// which no server ever sees. Here: without a cookie `/import` is a 200 with the shell's own headers and the shell's own
// bytes (NOT the 401 sign-in page), it sets no cookie, GET/HEAD only, and a query is ignored and never echoed. Also: the
// public listener has no `/import` at all, and the client (web/src/import-link.ts) decodes what the fragment held.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { buildUi } from "../../scripts/build-ui.ts";
import { SESSION_COOKIE } from "../../src/web/auth.ts";
import { HTML_CSP } from "../../src/web/page.ts";
import { IMPORT_FILES, IMPORT_PATH, UI_FILES } from "../../src/web/static.ts";
import type { Reply } from "./helpers.ts";
import { withServer } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "../..");

/** A request with the path exactly as given (a query, a `#…`, whatever the caller wants to try). */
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

let uiDir = "";
before(async () => {
	uiDir = mkdtempSync(path.join(os.tmpdir(), "pibot-import-ui-"));
	await buildUi(uiDir);
});
after(() => rmSync(uiDir, { recursive: true, force: true }));

/** The import shell is the app's index plus one line inside its empty root; take the line out to compare the rest. */
function withoutFallback(html: string): string {
	return html.replace(/<p>[^<]*<\/p>/, "");
}

test("the import page is exactly one allowlisted path: the app's own index, and nothing else", () => {
	assert.equal(IMPORT_PATH, "/import");
	assert.deepEqual([...IMPORT_FILES.keys()], ["/import"]);
	assert.equal(IMPORT_FILES.get("/import")?.file, UI_FILES.get("/")?.file, "the shell `/` serves");
	// The app's own paths are untouched by the import route (the PWA files have their own list: PWA_FILES).
	assert.deepEqual([...UI_FILES.keys()].sort(), [
		"/",
		"/app.css",
		"/app.js",
		"/app.js.map",
		"/appearance.js",
		"/voice-worklet.js",
	]);
});

test("/import without a cookie: the shell, 200, the shell's headers, no Set-Cookie (not the 401 page)", async () => {
	await withServer(
		async (h) => {
			const index = await rawGet(h.web, "/import", {});
			assert.equal(index.status, 200, "a cross-site navigation arrives without the Strict cookie");
			assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
			assert.equal(index.headers["content-security-policy"], HTML_CSP);
			assert.equal(index.headers["x-content-type-options"], "nosniff");
			assert.equal(index.headers["x-frame-options"], "DENY");
			assert.equal(index.headers["referrer-policy"], "no-referrer");
			assert.equal(index.headers["cache-control"], "private, no-cache");
			assert.equal(index.headers["set-cookie"], undefined, "no cookie is ever set here");
			// The shell itself — the document `/` serves when signed in — plus a line in its empty root for a recipient who
			// is not signed in (the script that hops is behind the cookie, so without the line the page would be blank).
			const shell = readFileSync(path.join(uiDir, "index.html"), "utf8");
			assert.equal(withoutFallback(index.text), shell);
			assert.match(
				index.text,
				/<div id="root"><p>Opening your Pi Bot… [^<]*one-time sign-in link[^<]*<\/p><\/div>/,
			);
			assert.match(index.text, /<script type="module" src="\/app\.js"><\/script>/);
			// The 401 page is still what `/` answers without the cookie: `/import` is a narrow exception, not a new gate.
			assert.equal((await rawGet(h.web, "/", {})).status, 401);
			// The assets are still the owner's: they are fetched by the shell as same-site requests, which carry the cookie.
			assert.equal((await rawGet(h.web, "/app.js", {})).status, 401);
		},
		{ uiDir },
	);
});

test("/import: HEAD answers with headers only; POST/PUT/DELETE are 405; a query is ignored and never echoed", async () => {
	await withServer(
		async (h) => {
			const head = await rawGet(h.web, "/import", {}, "HEAD");
			assert.equal(head.status, 200);
			assert.equal(head.text, "");
			assert.ok(Number(head.headers["content-length"]) > 100);
			for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
				const reply = await rawGet(h.web, "/import", {}, method);
				assert.equal(reply.status, 405, `${method} → ${reply.status}`);
				assert.equal(reply.headers.allow, "GET, HEAD");
			}
			// A query — a stale `?t=`, an attack — changes nothing and is never reflected back.
			for (const raw of [
				"/import?t=AAAA",
				"/import?x=%3Cscript%3Ealert(1)%3C/script%3E",
				"/import?",
			]) {
				const reply = await rawGet(h.web, raw, {});
				assert.equal(reply.status, 200, raw);
				assert.equal(
					withoutFallback(reply.text),
					readFileSync(path.join(uiDir, "index.html"), "utf8"),
					raw,
				);
				assert.doesNotMatch(reply.text, /AAAA|alert\(1\)/, "the query is not echoed");
				assert.equal(reply.headers.location, undefined, "no redirect: no open-redirect surface");
			}
			// Only the exact path: look-alikes are not the import page (and are the app's own 404).
			for (const other of ["/import/", "/Import", "/import.html", "/import.js", "/importx"]) {
				const reply = await rawGet(h.web, other, {});
				assert.ok(reply.status === 401 || reply.status === 404, `${other} → ${reply.status}`);
				assert.doesNotMatch(reply.text, /<div id="root">/, other);
			}
		},
		{ uiDir },
	);
});

test("/import with a session works the same; a stale or forged cookie changes nothing", async () => {
	await withServer(
		async (h) => {
			const signedIn = await h.get("/import");
			assert.equal(signedIn.status, 200);
			assert.equal(signedIn.headers["content-security-policy"], HTML_CSP);
			assert.equal(
				withoutFallback(signedIn.text),
				readFileSync(path.join(uiDir, "index.html"), "utf8"),
			);
			const forged = await h.request("GET", "/import", {
				cookie: `${SESSION_COOKIE}=v1.9999999999999.x.y`,
			});
			assert.equal(
				forged.status,
				200,
				"the import page never reads the cookie, so it cannot depend on it",
			);
			assert.equal(forged.headers["set-cookie"], undefined);
			// The `/import` page's own assets are what make it work: the app bundle the shell loads.
			assert.equal((await h.get("/app.js")).status, 200);
		},
		{ uiDir },
	);
});

test("/import serves only the build's index: a missing build is the same clear 503 as `/`", async () => {
	const empty = mkdtempSync(path.join(os.tmpdir(), "pibot-import-empty-"));
	try {
		await withServer(
			async (h) => {
				const reply = await rawGet(h.web, "/import", {});
				assert.equal(reply.status, 503);
				assert.match(reply.text, /npm run build:ui/);
			},
			{ uiDir: empty },
		);
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
});

test("/import sends the shell and nothing from any template: the server never receives the fragment", async () => {
	// A browser never sends a fragment: `GET /import#t=<payload>` reaches the server as `GET /import`. Written out here
	// so the claim is checked against a real request with a real-looking payload attached as a query as well.
	const fresh = mkdtempSync(path.join(os.tmpdir(), "pibot-import-echo-"));
	try {
		writeFileSync(path.join(fresh, "index.html"), '<!doctype html><div id="root"></div>');
		writeFileSync(path.join(fresh, "app.js"), "// the app");
		await withServer(
			async (h) => {
				const payload = Buffer.from(
					JSON.stringify({ format: "pibot.template", version: 1, name: "Leak me" }),
				).toString("base64url");
				for (const raw of [`/import#t=${payload}`, `/import?t=${payload}`]) {
					const reply = await rawGet(h.web, raw, {});
					assert.equal(reply.status, 200, raw);
					assert.equal(withoutFallback(reply.text), '<!doctype html><div id="root"></div>', raw);
					assert.doesNotMatch(
						reply.text,
						/Leak me|pibot\.template/,
						"nothing from the payload is echoed",
					);
				}
			},
			{ uiDir: fresh },
		);
	} finally {
		rmSync(fresh, { recursive: true, force: true });
	}
});

test("the public listener has no /import (it is the recipient's own app, D5)", () => {
	// The landing page links to `<recipient app origin>/import#t=…`; the public listener answers only `/t/<id>` (S4).
	// A source check keeps the two apart: the public listener never grows an import route.
	const publicApp = readFileSync(path.join(root, "src", "web", "public-app.ts"), "utf8");
	assert.doesNotMatch(publicApp, /["'`]\/import["'`]/, "no /import route on the public listener");
	assert.match(publicApp, /\/import#t=/, "it only links to the recipient's app");
});
