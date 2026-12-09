// The public template listener (docs/share-plan.md D1, D3, D4, D5, D11, slice S4) behind two real HTTP servers: the app's
// own listener and this second, public-only one. `/t/<id>` is the escaped landing page (one fixed inline style, its
// sha256 in the CSP, no script, no instructions or memories in full) and `/t/<id>.json` the stored snapshot byte for byte.
// Everything else — an unknown id, a deleted id, a malformed id, another path, a foreign `Host` — is ONE byte-identical
// 404; there are no cookies, no session and no API on this listener; the rate limit refuses with 429 and a `Retry-After`;
// Update keeps the link and Delete kills it at once (a new Publish makes a new id). Also: the main server has no `/t`, and
// `src/server.ts` starts the public listener only when `PI_BOT_PUBLIC_URL` is set.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { serializeTemplate } from "../../src/core/bot-template.ts";
import { botBySlug, createBot } from "../../src/core/bots.ts";
import { BotMemoryDoc } from "../../src/core/memory.ts";
import { stageBotTemplate } from "../../src/core/share.ts";
import { ShareDoc } from "../../src/core/share-store.ts";
import { loadPublicListenerConfig, loadWebConfig } from "../../src/web/config.ts";
import {
	IMPORT_LINK_MAX_BYTES,
	importHref,
	MAX_CLIENT_BUCKETS,
	PAGE_STYLE,
	PAGE_STYLE_HASH,
	PerClientLimiter,
	PUBLIC_CSP,
	safeFilename,
	shareLinkReader,
	startPublicServer,
} from "../../src/web/public-app.ts";
import {
	type Harnessed,
	httpRequest,
	noTailscale,
	type Reply,
	tempDir,
	until,
	withServer,
} from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

/** The public address the test servers are configured with (D1): the host a browser reaches the listener on. */
const PUBLIC_URL = "https://bots.example.com";

/** The recipient's own app, the "Add to my Pi Bot" target (D5). */
const IMPORT_ORIGIN = "http://127.0.0.1:8787";

const DRAFT = {
	name: "Night Shift Editor",
	description: "Reads drafts and says what is unclear.",
	instructions: "You are a night-shift editor. Answer with the three clearest problems.",
};

const NOTES = ["Review a pull request: read the diff, then the tests.", "Never suggest em dashes."];

/** Functional tests make more requests than a real visitor ever would: they lift the limiter (which has its own test). */
const NO_LIMIT = { burst: 5_000, perMinute: 100_000, globalBurst: 5_000, globalPerMinute: 100_000 };

/** A mutable clock, so a rate-limit test never sleeps. */
function clock(start = 1_800_000_000_000) {
	const state = { at: start };
	return { now: () => state.at, advance: (ms: number) => (state.at += ms) };
}

/** Stage `keep` of the bot's notes into a draft with `fields` (the real tool, so the draft is exactly what it writes). */
async function stageFor(
	h: Harnessed,
	slug: string,
	notes: string[],
	keep: string[],
	fields: typeof DRAFT = DRAFT,
	_taskId = 4_242,
): Promise<void> {
	const record = await botBySlug(h.bot.harness, slug);
	assert.ok(record);
	await h.bot.harness.commit(async (tx) => {
		const memory = await tx.doc(BotMemoryDoc, record.conversationId);
		memory.notes = notes.map((text, index) => ({
			id: `b${index + 1}`,
			text,
			at: 1_700_000_000_000 + index,
			task: 0,
		}));
		memory.next = notes.length + 1;
	}, ctx);
	await stageBotTemplate(h.bot.harness, slug, {
		...fields,
		keepMemoryIds: keep,
		now: () => 1_700_000_000_000,
	});
}

/** A bot `slug` with a staged draft of every note, published: the link id. */
async function publishedLink(
	h: Harnessed,
	slug = "scout",
	extra: { author?: string; removedMemoryIds?: string[] } = {},
): Promise<string> {
	await createBot(h.bot.harness, { slug, role: "Scout.", dataDir: h.dataDir });
	await stageFor(h, slug, NOTES, ["b1", "b2"]);
	const state = await h.get(`/api/bots/${slug}/share`);
	assert.equal(state.status, 200, state.text);
	const reply = await h.post(`/api/bots/${slug}/share/publish`, {
		draftId: state.json.draft.draftId,
		removedMemoryIds: extra.removedMemoryIds ?? [],
		contentHash: state.json.draft.contentHash,
		...(extra.author === undefined ? {} : { author: extra.author }),
	});
	assert.equal(reply.status, 201, reply.text);
	return reply.json.published.linkId as string;
}

/** The stored snapshot text of bot `slug` (what a link serves, byte for byte). */
async function storedSnapshot(h: Harnessed, slug = "scout"): Promise<string> {
	const share = await h.bot.harness.snapshot(ShareDoc, slug, ctx);
	assert.ok(share?.published, "a template should be published");
	return share.published.snapshot;
}

/** Start the public listener over `h`'s store (`shareLinkReader` is the only thing it is given). */
async function startPublic(
	h: Harnessed,
	options: Partial<Parameters<typeof startPublicServer>[0]> = {},
) {
	return startPublicServer({
		link: shareLinkReader(h.bot),
		publicUrl: PUBLIC_URL,
		host: "127.0.0.1",
		port: 0,
		importOrigin: IMPORT_ORIGIN,
		rate: NO_LIMIT,
		log: () => {},
		...options,
	});
}

/** `GET`/`HEAD`/… to the public listener, with the `Host` a browser reaching it through the proxy would send. */
function publicRequest(
	server: { port: number },
	method: string,
	requestPath: string,
	options: { headers?: Record<string, string>; host?: string } = {},
): Promise<Reply> {
	const headers: Record<string, string> = { Host: options.host ?? "bots.example.com" };
	Object.assign(headers, options.headers ?? {});
	return httpRequest(`http://127.0.0.1:${server.port}${requestPath}`, method, headers);
}

/** Everything that must match between two responses for them to be indistinguishable (`Date` is the clock, not us). */
function fingerprint(reply: Reply): string {
	const headers = Object.entries(reply.headers)
		.filter(([name]) => name !== "date")
		.map(([name, value]) => `${name}: ${String(value)}`)
		.sort();
	return JSON.stringify({ status: reply.status, headers, body: reply.text });
}

test("public: /t/<id> is the escaped landing page with counts, the warning and both links, and no script", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h, "scout", { author: "Ana Lima" });
			const publicServer = await startPublic(h);
			try {
				const page = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(page.status, 200, page.text);
				assert.match(page.headers["content-type"] ?? "", /^text\/html; charset=utf-8$/);
				assert.equal(page.headers["x-robots-tag"], "noindex");
				assert.match(page.text, /<meta name="robots" content="noindex, nofollow">/);
				assert.equal(page.headers["content-disposition"], undefined);
				// Title, byline with the author and the update date, description, counts.
				assert.match(page.text, /<h1>Night Shift Editor<\/h1>/);
				assert.match(
					page.text,
					/<p class="byline">By Ana Lima · Last updated \d{4}-\d{2}-\d{2}<\/p>/,
				);
				assert.match(page.text, /Reads drafts and says what is unclear\./);
				assert.match(
					page.text,
					/<p class="counts">2 memories · \d+ characters of instructions<\/p>/,
				);
				// The third-party line, the two links and the other-address hint (D5).
				assert.match(
					page.text,
					/This bot was made by someone else, not by Pi Bot\. It may act on your behalf\. Review everything before you add it\./,
				);
				assert.match(
					page.text,
					/<p><a class="primary" href="http:\/\/127\.0\.0\.1:8787\/import#t=[A-Za-z0-9_-]+">Add to my Pi Bot<\/a><\/p>/,
				);
				assert.match(
					page.text,
					new RegExp(`<a href="${linkId}\\.json">Download the template file</a>`),
				);
				assert.match(
					page.text,
					/Pi Bot on another address\? Download the file and use New bot → Create from a file\./,
				);
				// The snapshot travels in the URL fragment, base64url of the exact stored bytes (D5).
				const href = /href="http:\/\/127\.0\.0\.1:8787\/import#t=([A-Za-z0-9_-]+)"/.exec(
					page.text,
				)?.[1];
				assert.ok(href);
				assert.equal(Buffer.from(href, "base64url").toString("utf8"), await storedSnapshot(h));
				// D5/plan: the instructions and the memories are read in the recipient's own dialog, not on this page.
				assert.ok(
					!page.text.includes(DRAFT.instructions),
					"the instructions are not on the landing page",
				);
				for (const note of NOTES) assert.ok(!page.text.includes(note), `not on the page: ${note}`);
				// No script, no other resource, no form.
				assert.ok(!page.text.includes("<script"), "the page carries no script");
				assert.match(PUBLIC_CSP, /^default-src 'none'; img-src data:; style-src 'sha256-/);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: every template string is HTML-escaped and the page has no <script", async () => {
	const hostile = {
		name: "<script>alert(1)</script>",
		description: "A & B <b>bold</b> \"quoted\" 'single'",
		instructions: '<img src=x onerror="alert(2)">You are </script> the editor.',
	};
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			await stageFor(
				h,
				"scout",
				['<iframe src="x">note</iframe> & <svg onload=alert(3)>'],
				["b1"],
				hostile,
			);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", {
				draftId: state.json.draft.draftId,
				removedMemoryIds: [],
				contentHash: state.json.draft.contentHash,
				author: "<i>Ana</i>",
			});
			assert.equal(published.status, 201, published.text);
			const linkId = published.json.published.linkId as string;
			const publicServer = await startPublic(h);
			try {
				const page = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(page.status, 200, page.text);
				assert.ok(!page.text.includes("<script"), "no literal <script anywhere in the page");
				assert.ok(!page.text.includes("<img"), "no literal <img");
				assert.ok(!page.text.includes("<iframe"), "no literal <iframe");
				assert.ok(!page.text.includes("<svg"), "no literal <svg");
				assert.ok(!page.text.includes("<b>bold"), "no literal <b>");
				assert.ok(!page.text.includes("<i>Ana"), "the author is escaped too");
				assert.match(page.text, /<h1>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/h1>/);
				assert.match(
					page.text,
					/A &amp; B &lt;b&gt;bold&lt;\/b&gt; &quot;quoted&quot; &#39;single&#39;/,
				);
				assert.match(page.text, /<p class="byline">By &lt;i&gt;Ana&lt;\/i&gt; · Last updated /);
				// The hostile memory never reaches the page at all (counts only), so it cannot render either way.
				assert.ok(!page.text.includes("iframe"));
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: the CSP allows exactly the one inline style, and its sha256 matches the style element", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				const page = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				const csp = page.headers["content-security-policy"] ?? "";
				assert.equal(
					csp,
					"default-src 'none'; img-src data:; style-src 'sha256-" +
						PAGE_STYLE_HASH +
						"'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
				);
				// The hash the policy names is the hash of the page's single <style> content, computed here (not read back).
				const style = /<style>([\s\S]*?)<\/style>/u.exec(page.text)?.[1];
				assert.ok(style, "the page carries one inline style");
				const hash = createHash("sha256").update(style, "utf8").digest("base64");
				assert.match(csp, new RegExp(`style-src 'sha256-${hash.replace(/[+/]/gu, "\\$&")}'`));
				assert.equal(style, PAGE_STYLE);
				assert.equal((page.text.match(/<style>/gu) ?? []).length, 1, "exactly one style element");
				assert.ok(!/script-src/u.test(csp), "no script source is allowed at all");
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: unknown, deleted and malformed ids and every other path are ONE byte-identical 404", async () => {
	await withServer(
		async (h) => {
			const live = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				const known = await publicRequest(publicServer, "GET", `/t/${live}`);
				assert.equal(known.status, 200);
				const unknown = await publicRequest(publicServer, "GET", `/t/${"A".repeat(24)}`);
				assert.equal(unknown.status, 404, unknown.text);
				const reference = fingerprint(unknown);
				// Malformed ids: refused by the pattern before any lookup.
				for (const bad of [
					"short",
					`${"A".repeat(23)}`,
					`${"A".repeat(25)}`,
					`${"A".repeat(23)}+`,
					`${"A".repeat(23)}.`,
					`${"A".repeat(23)}%2F`,
					"../../etc/passwd",
					"AAAA%20AAAA",
				]) {
					const reply = await publicRequest(publicServer, "GET", `/t/${bad}`);
					assert.equal(reply.status, 404, `${bad} → ${reply.status}`);
					assert.equal(fingerprint(reply), reference, `byte-identical for ${JSON.stringify(bad)}`);
				}
				// Every other path, including the app's own routes and a sub-path of a live link.
				for (const other of [
					"/",
					"/index.html",
					"/app.js",
					"/api/bots",
					"/api/bots/scout/share",
					"/signin",
					"/import",
					"/t",
					"/t/",
					`/t/${live}/extra`,
					`/t/${live}.json/extra`,
					`/t/${live}.jsonx`,
					`/t/x${live}`,
					"/t/AAAA AAAA AAAA AAAA AAAA AAAA",
				]) {
					const reply = await publicRequest(publicServer, "GET", other);
					assert.equal(reply.status, 404, `${other} → ${reply.status}`);
					assert.equal(fingerprint(reply), reference, `byte-identical for ${other}`);
				}
				// A deleted link is that same 404, and so is its .json form (D4).
				const removed = await h.request("DELETE", "/api/bots/scout/share", { body: {} });
				assert.equal(removed.status, 200, removed.text);
				const dead = await publicRequest(publicServer, "GET", `/t/${live}`);
				assert.equal(dead.status, 404);
				assert.equal(
					fingerprint(dead),
					reference,
					"a deleted link is indistinguishable from an unknown one",
				);
				const deadJson = await publicRequest(publicServer, "GET", `/t/${live}.json`);
				assert.equal(deadJson.status, 404);
				assert.equal(fingerprint(deadJson), reference);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: every response carries the security headers, never Set-Cookie, and a session cookie changes nothing", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const limited = await startPublic(h, {
				rate: { burst: 3, perMinute: 3, globalBurst: 3, globalPerMinute: 3 },
				now: () => 1_800_000_000_000,
			});
			try {
				const base: Record<string, string> = {
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
					"referrer-policy": "no-referrer",
					"x-frame-options": "DENY",
					"x-robots-tag": "noindex",
				};
				const replies = [
					await publicRequest(limited, "GET", `/t/${linkId}`),
					await publicRequest(limited, "GET", `/t/${linkId}.json`),
					await publicRequest(limited, "GET", `/t/${"B".repeat(24)}`), // 404
					await publicRequest(limited, "POST", `/t/${linkId}`), // 405
					await publicRequest(limited, "GET", `/t/${linkId}`), // the 4th of 3: 429
				];
				assert.deepEqual(
					replies.map((reply) => reply.status),
					[200, 200, 404, 405, 429],
				);
				for (const reply of replies) {
					for (const [name, value] of Object.entries(base))
						assert.equal(reply.headers[name], value, `${name} on ${reply.status}`);
					assert.equal(reply.headers["access-control-allow-origin"], undefined, "no CORS headers");
					assert.equal(reply.headers["set-cookie"], undefined, `${reply.status} sets no cookie`);
				}
				assert.equal(replies[3]?.headers.allow, "GET, HEAD");
				assert.match(replies[4]?.headers["retry-after"] ?? "", /^\d+$/);
			} finally {
				await limited.close();
			}

			const publicServer = await startPublic(h);
			try {
				// The main app's own session cookie: never read, never honored — the answer is byte for byte the same.
				const anonymous = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				const withCookie = await publicRequest(publicServer, "GET", `/t/${linkId}`, {
					headers: { Cookie: h.cookie },
				});
				assert.equal(withCookie.status, 200);
				assert.equal(fingerprint(withCookie), fingerprint(anonymous));
				assert.equal(withCookie.headers["set-cookie"], undefined);
				const cookieOnJson = await publicRequest(publicServer, "GET", `/t/${linkId}.json`, {
					headers: { Cookie: h.cookie },
				});
				assert.equal(cookieOnJson.headers["set-cookie"], undefined);
				// No API and no owner data exist here, with or without the cookie.
				for (const route of ["/api/bots", "/api/bots/scout/share", "/api/memory"]) {
					const reply = await publicRequest(publicServer, "GET", route, {
						headers: { Cookie: h.cookie },
					});
					assert.equal(reply.status, 404, `${route} with a session cookie`);
				}
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: GET/HEAD only; every other method is 405 with an Allow header and no body leak", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) {
					for (const requestPath of [`/t/${linkId}`, `/t/${linkId}.json`, "/nope"]) {
						const reply = await publicRequest(publicServer, method, requestPath);
						assert.equal(reply.status, 405, `${method} ${requestPath}`);
						assert.equal(reply.headers.allow, "GET, HEAD");
						assert.equal(reply.text, "Method not allowed.\n");
					}
				}
				// HEAD answers like GET without a body, on both routes, and on the 404 too.
				const head = await publicRequest(publicServer, "HEAD", `/t/${linkId}`);
				const get = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(head.status, 200);
				assert.equal(head.text, "");
				assert.equal(head.headers["content-length"], get.headers["content-length"]);
				assert.equal(
					head.headers["content-security-policy"],
					get.headers["content-security-policy"],
				);
				const headJson = await publicRequest(publicServer, "HEAD", `/t/${linkId}.json`);
				assert.equal(headJson.status, 200);
				assert.equal(headJson.text, "");
				assert.equal(
					headJson.headers["content-length"],
					String(Buffer.byteLength(await storedSnapshot(h))),
				);
				const headMissing = await publicRequest(publicServer, "HEAD", `/t/${"C".repeat(24)}`);
				assert.equal(headMissing.status, 404);
				assert.equal(headMissing.text, "");
				assert.equal(
					headMissing.headers["content-length"],
					String(Buffer.byteLength("Not found.\n")),
				);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: /t/<id>.json is the stored snapshot byte for byte, as an ASCII-safe download", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				const reply = await publicRequest(publicServer, "GET", `/t/${linkId}.json`);
				assert.equal(reply.status, 200);
				assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
				assert.equal(
					reply.headers["content-disposition"],
					'attachment; filename="Night-Shift-Editor.bot.json"',
				);
				const snapshot = await storedSnapshot(h);
				assert.equal(reply.text, snapshot, "the exact stored bytes");
				assert.equal(reply.headers["content-length"], String(Buffer.byteLength(snapshot)));
				assert.equal(reply.headers["access-control-allow-origin"], undefined);
			} finally {
				await publicServer.close();
			}
			// A hostile name never reaches the header as given.
			assert.equal(safeFilename("<script>alert(1)</script>"), "script-alert-1-script");
			assert.equal(safeFilename("  "), "template");
			assert.equal(safeFilename("日本語"), "template");
			assert.equal(safeFilename('a/b\\c:d*e?f"g<h>i|j'), "a-b-c-d-e-f-g-h-i-j");
			assert.equal(safeFilename("Ünïcode Näme"), "Unicode-Name");
			assert.ok(safeFilename("x".repeat(200)).length <= 60);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: a public address with a path prefix serves its links under that prefix and nothing above it", async () => {
	await withServer(
		async (h) => {
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			await stageFor(h, "scout", NOTES, ["b1", "b2"]);
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", {
				draftId: state.json.draft.draftId,
				removedMemoryIds: [],
				contentHash: state.json.draft.contentHash,
			});
			assert.equal(published.status, 201, published.text);
			const linkId = published.json.published.linkId as string;
			// `publicBaseUrl` keeps a path, and the link it builds is `<that path>/t/<id>`: the listener must agree.
			assert.equal(published.json.published.url, `${PUBLIC_URL}/bots/t/${linkId}`);
			const publicServer = await startPublic(h, { publicUrl: `${PUBLIC_URL}/bots` });
			try {
				const page = await publicRequest(publicServer, "GET", `/bots/t/${linkId}`);
				assert.equal(page.status, 200, page.text);
				// A relative download href resolves next to the page (the prefix included).
				assert.match(
					page.text,
					new RegExp(`<a href="${linkId}\\.json">Download the template file</a>`),
				);
				assert.equal(
					(await publicRequest(publicServer, "GET", `/bots/t/${linkId}.json`)).text,
					await storedSnapshot(h),
				);
				assert.equal(
					(await publicRequest(publicServer, "GET", `/t/${linkId}`)).status,
					404,
					"not at the root",
				);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: `${PUBLIC_URL}/bots` },
	);
});

test("public: a snapshot over 32 KiB keeps the download link and loses the import href", async () => {
	await withServer(
		async (h) => {
			// 50 memories of 500 two-byte characters: about 50 KB of JSON, still under the 64 KiB template cap.
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			const big = Array.from({ length: 50 }, (_unused, index) =>
				`é${index}`.repeat(250).slice(0, 500),
			);
			await stageFor(
				h,
				"scout",
				big,
				big.map((_text, index) => `b${index + 1}`),
			);
			const staged = await h.get("/api/bots/scout/share");
			assert.equal(staged.status, 200, staged.text);
			assert.equal(staged.json.draft.memories.length, 50, staged.text);
			const published = await h.post("/api/bots/scout/share/publish", {
				draftId: staged.json.draft.draftId,
				removedMemoryIds: [],
				contentHash: staged.json.draft.contentHash,
			});
			assert.equal(published.status, 201, published.text);
			const linkId = published.json.published.linkId as string;
			const snapshot = await storedSnapshot(h);
			assert.ok(
				Buffer.byteLength(snapshot) > IMPORT_LINK_MAX_BYTES,
				`${Buffer.byteLength(snapshot)} bytes should be over the import-link cap`,
			);
			assert.ok(Buffer.byteLength(snapshot) <= 65_536, "and still within the template cap");
			// The pure function agrees (plan check #2).
			assert.equal(importHref(IMPORT_ORIGIN, snapshot), undefined);
			assert.ok(importHref(IMPORT_ORIGIN, "{}")?.endsWith("/import#t=e30"));
			const publicServer = await startPublic(h);
			try {
				const page = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(page.status, 200);
				assert.ok(!page.text.includes("/import#t="), "no import href for a snapshot this large");
				assert.match(
					page.text,
					new RegExp(`<a href="${linkId}\\.json">Download the template file</a>`),
				);
				assert.match(
					page.text,
					/Pi Bot on another address\? Download the file and use New bot → Create from a file\./,
				);
				const file = await publicRequest(publicServer, "GET", `/t/${linkId}.json`);
				assert.equal(file.text, snapshot);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: rate limit — burst 10 then 429 with Retry-After, then recovery", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const time = clock();
			// The shipped defaults: 10 burst, 30 a minute (D3). The clock is frozen, so no token is refilled meanwhile.
			const publicServer = await startPublic(h, { rate: undefined, now: time.now });
			try {
				const statuses: number[] = [];
				for (let index = 0; index < 12; index++) {
					const reply = await publicRequest(publicServer, "GET", `/t/${linkId}`);
					statuses.push(reply.status);
					if (reply.status === 429) {
						assert.match(reply.headers["retry-after"] ?? "", /^\d+$/);
						assert.equal(reply.headers["cache-control"], "no-store");
						assert.equal(reply.headers["x-content-type-options"], "nosniff");
					}
				}
				assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200), "a burst of 10 is allowed");
				assert.deepEqual(statuses.slice(10), [429, 429], "the 11th in the same minute is refused");
				// 30 a minute: two seconds buy one token back.
				time.advance(2_000);
				const recovered = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(recovered.status, 200, "recovered after Retry-After");
				// A minute later the bucket is full again.
				time.advance(60_000);
				for (let index = 0; index < 10; index++) {
					assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}`)).status, 200);
				}
				assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}`)).status, 429);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: X-Forwarded-For is ignored unless PI_BOT_PUBLIC_TRUST_PROXY=1 (then its LAST hop)", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const time = clock();
			const rate = { burst: 2, perMinute: 2, globalBurst: 500, globalPerMinute: 500 };
			const plain = await startPublic(h, { rate, now: time.now });
			try {
				// A spoofed header must not buy a fresh bucket: the socket address is the client.
				const first = await publicRequest(plain, "GET", `/t/${linkId}`, {
					headers: { "X-Forwarded-For": "1.1.1.1" },
				});
				const second = await publicRequest(plain, "GET", `/t/${linkId}`, {
					headers: { "X-Forwarded-For": "2.2.2.2" },
				});
				const third = await publicRequest(plain, "GET", `/t/${linkId}`, {
					headers: { "X-Forwarded-For": "3.3.3.3" },
				});
				assert.deepEqual([first.status, second.status, third.status], [200, 200, 429]);
			} finally {
				await plain.close();
			}
			const trusted = await startPublic(h, { rate, now: time.now, trustProxy: true });
			try {
				// Behind a proxy each forwarded client is its own bucket — keyed by the LAST hop, which the proxy appends.
				for (const client of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) {
					for (let index = 0; index < 2; index++) {
						const reply = await publicRequest(trusted, "GET", `/t/${linkId}`, {
							headers: { "X-Forwarded-For": `10.0.0.1, ${client}` },
						});
						assert.equal(reply.status, 200, `${client} #${index}`);
					}
					const refused = await publicRequest(trusted, "GET", `/t/${linkId}`, {
						headers: { "X-Forwarded-For": `10.0.0.1, ${client}` },
					});
					assert.equal(refused.status, 429, `${client} is limited on its own`);
				}
				// The first hop is not the key: a reused LAST hop with a different first one stays limited.
				const sameLast = await publicRequest(trusted, "GET", `/t/${linkId}`, {
					headers: { "X-Forwarded-For": "9.9.9.9, 3.3.3.3" },
				});
				assert.equal(sameLast.status, 429);
				// No header at all on a trusted listener: the socket address again, a fresh bucket.
				assert.equal((await publicRequest(trusted, "GET", `/t/${linkId}`)).status, 200);
			} finally {
				await trusted.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: an over-limit forwarded client leaves the global budget for other clients", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const time = clock();
			const server = await startPublic(h, {
				trustProxy: true,
				rate: { burst: 1, perMinute: 1, globalBurst: 2, globalPerMinute: 60 },
				now: time.now,
			});
			try {
				const get = (client: string) =>
					publicRequest(server, "GET", `/t/${linkId}`, {
						headers: { "X-Forwarded-For": `10.0.0.1, ${client}` },
					});
				const clientA = "192.0.2.1";
				assert.equal((await get(clientA)).status, 200);
				for (let index = 0; index < 10; index++) {
					assert.equal((await get(clientA)).status, 429);
				}
				assert.equal(
					(await get("192.0.2.2")).status,
					200,
					"client A did not spend B's global token",
				);
				const refused = await get("192.0.2.3");
				assert.equal(refused.status, 429, "the global cap still applies across clients");
				assert.equal(refused.headers["retry-after"], "1");
			} finally {
				await server.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: a per-client refusal does not spend the global budget", () => {
	const time = clock();
	const limiter = new PerClientLimiter(
		{ burst: 1, perMinute: 1, globalBurst: 2, globalPerMinute: 60 },
		time.now,
	);
	assert.equal(limiter.take("client-a"), undefined);
	assert.equal(limiter.take("client-a"), 60);
	assert.equal(limiter.take("client-b"), undefined);
	assert.equal(limiter.take("client-c"), 1, "the global limit still applies across clients");
});

test("public: a global refusal does not spend the client's remaining token", () => {
	const time = clock();
	const limiter = new PerClientLimiter(
		{ burst: 2, perMinute: 1, globalBurst: 1, globalPerMinute: 60 },
		time.now,
	);
	assert.equal(limiter.take("client-a"), undefined);
	assert.equal(limiter.take("client-a"), 1);
	time.advance(1_000);
	assert.equal(limiter.take("client-a"), undefined);
	assert.equal(limiter.take("client-a"), 59, "the client still has its own limit");
});

test("public: a global refusal does not retain a bucket for a new client", () => {
	const time = clock();
	const limiter = new PerClientLimiter(
		{ burst: 1, perMinute: 1, globalBurst: 0, globalPerMinute: 60 },
		time.now,
	);
	assert.equal(limiter.take("new-client"), 1);
	assert.equal(limiter.size, 0);
});

test("public: the limiter's bucket map stays bounded (idle entries are evicted)", () => {
	const time = clock();
	const limiter = new PerClientLimiter(
		{ burst: 1, perMinute: 1, globalBurst: 1_000_000, globalPerMinute: 1_000_000 },
		time.now,
	);
	for (let index = 0; index < MAX_CLIENT_BUCKETS * 2; index++) limiter.take(`10.0.${index}`);
	assert.ok(limiter.size <= MAX_CLIENT_BUCKETS, `never more than the cap, held ${limiter.size}`);
	// Idle long enough for every bucket to be full again: one more client sweeps them all out.
	time.advance(120_000);
	limiter.take("10.9.9.9");
	assert.ok(limiter.size <= 1, `swept, held ${limiter.size}`);
	// And a bucket that is still in use is never lost while the map has room: the next take is still limited.
	assert.equal(
		limiter.take("10.9.9.9"),
		60,
		"the second request in the minute waits for the next token",
	);
});

test("public: the Host header is checked against the public address and loopback; anything else is the same 404", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				for (const host of [
					"bots.example.com",
					"bots.example.com:443",
					"BOTS.EXAMPLE.COM",
					"127.0.0.1",
					`127.0.0.1:${publicServer.port}`,
					"localhost",
					"[::1]:8788",
				]) {
					const reply = await publicRequest(publicServer, "GET", `/t/${linkId}`, { host });
					assert.equal(reply.status, 200, `Host ${host}`);
				}
				const reference = fingerprint(
					await publicRequest(publicServer, "GET", `/t/${"D".repeat(24)}`, {
						host: "bots.example.com",
					}),
				);
				for (const host of [
					"evil.example",
					"bots.example.com.evil.example",
					"example.com",
					"10.0.0.1",
					"bots.example.com@evil.example",
				]) {
					const reply = await publicRequest(publicServer, "GET", `/t/${linkId}`, { host });
					assert.equal(reply.status, 404, `Host ${host} → ${reply.status}`);
					assert.equal(fingerprint(reply), reference, `Host ${host} is the same 404`);
				}
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: Update keeps the id and serves the new snapshot; Delete kills it; a new Publish makes a new id", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			const publicServer = await startPublic(h);
			try {
				const before = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.match(before.text, /Night Shift Editor/);

				await stageFor(
					h,
					"scout",
					[...NOTES, "A newer note."],
					["b1", "b2", "b3"],
					{ ...DRAFT, name: "Day Shift Editor", description: "Now with a third memory." },
					5_001,
				);
				const state = await h.get("/api/bots/scout/share");
				const updated = await h.request("PUT", "/api/bots/scout/share", {
					body: {
						draftId: state.json.draft.draftId,
						removedMemoryIds: [],
						contentHash: state.json.draft.contentHash,
					},
				});
				assert.equal(updated.status, 200, updated.text);
				assert.equal(updated.json.published.linkId, linkId, "Update keeps the link id (D4)");

				const after = await publicRequest(publicServer, "GET", `/t/${linkId}`);
				assert.equal(after.status, 200);
				assert.match(after.text, /Day Shift Editor/);
				assert.match(after.text, /3 memories · /);
				assert.equal(
					(await publicRequest(publicServer, "GET", `/t/${linkId}.json`)).text,
					await storedSnapshot(h),
				);

				// Delete: the link is dead at once, and its index entry is gone.
				const removed = await h.request("DELETE", "/api/bots/scout/share", { body: {} });
				assert.equal(removed.status, 200, removed.text);
				assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}`)).status, 404);
				assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}.json`)).status, 404);

				// Publish again: a NEW id; the old one stays dead (D4).
				const again = await h.post("/api/bots/scout/share/publish", {
					draftId: state.json.draft.draftId,
					removedMemoryIds: [],
					contentHash: state.json.draft.contentHash,
				});
				assert.equal(again.status, 201, again.text);
				const newId = again.json.published.linkId as string;
				assert.notEqual(newId, linkId);
				assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}`)).status, 404);
				assert.equal((await publicRequest(publicServer, "GET", `/t/${newId}`)).status, 200);
				assert.equal((await publicRequest(publicServer, "GET", `/t/${newId}.json`)).status, 200);
			} finally {
				await publicServer.close();
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: the main server still has no /t route", async () => {
	await withServer(
		async (h) => {
			const linkId = await publishedLink(h);
			for (const requestPath of [`/t/${linkId}`, `/t/${linkId}.json`, `/t/anything`]) {
				// The app answers `/t/…` as an unknown path — 404 with or without the session cookie, never a page.
				const signedIn = await h.get(requestPath);
				assert.equal(signedIn.status, 404, `${requestPath} on the app`);
				assert.doesNotMatch(signedIn.text, /Night Shift Editor/);
				const anonymous = await h.request("GET", requestPath, { cookie: false });
				assert.equal(anonymous.status, 404, "not a public page either");
			}
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("public: a published link survives a restart of the store", async () => {
	const dataDir = tempDir();
	try {
		let linkId = "";
		let snapshot = "";
		await withServer(
			async (h) => {
				linkId = await publishedLink(h);
				snapshot = await storedSnapshot(h);
				const publicServer = await startPublic(h);
				try {
					assert.equal((await publicRequest(publicServer, "GET", `/t/${linkId}`)).status, 200);
				} finally {
					await publicServer.close();
				}
			},
			{ publicUrl: PUBLIC_URL, dataDir },
		);
		// Reopen the same data dir: the index and the snapshot are in the store, not in memory.
		await withServer(
			async (h) => {
				const publicServer = await startPublic(h);
				try {
					const page = await publicRequest(publicServer, "GET", `/t/${linkId}`);
					assert.equal(page.status, 200, page.text);
					assert.match(page.text, /Night Shift Editor/);
					const file = await publicRequest(publicServer, "GET", `/t/${linkId}.json`);
					assert.equal(file.text, snapshot);
				} finally {
					await publicServer.close();
				}
			},
			{ publicUrl: PUBLIC_URL, dataDir },
		);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("public: the store read is the only thing the listener gets (no draft, no bot, no memory)", async () => {
	await withServer(
		async (h) => {
			// A staged but unpublished draft: nothing is public, and the store read says so.
			await createBot(h.bot.harness, { slug: "scout", role: "Scout.", dataDir: h.dataDir });
			await stageFor(h, "scout", NOTES, ["b1", "b2"]);
			const read = shareLinkReader(h.bot);
			const someId = "E".repeat(24);
			assert.equal(await read(someId), undefined);
			const publicServer = await startPublic(h);
			try {
				const page = await publicRequest(publicServer, "GET", `/t/${someId}`);
				assert.equal(page.status, 404, "a staged draft is not a published link");
			} finally {
				await publicServer.close();
			}
			// The read resolves through the index: an id the index does not know never reaches a share doc.
			const state = await h.get("/api/bots/scout/share");
			const published = await h.post("/api/bots/scout/share/publish", {
				draftId: state.json.draft.draftId,
				removedMemoryIds: [],
				contentHash: state.json.draft.contentHash,
			});
			const linkId = published.json.published.linkId as string;
			const found = await read(linkId);
			assert.ok(found);
			assert.equal(serializeTemplate(JSON.parse(found.snapshot)).length > 0, true);
		},
		{ publicUrl: PUBLIC_URL },
	);
});

test("config: the public listener has its own port, follows the remote-bind rule, and needs PI_BOT_PUBLIC_URL", () => {
	const base = loadWebConfig({});
	assert.equal(base.publicUrl, undefined, "no address: nothing to serve and no listener to start");
	assert.deepEqual(base.public, { host: "127.0.0.1", port: 8788, trustProxy: false });
	assert.notEqual(base.port, base.public.port, "the public port is never the app's own");
	assert.equal(loadPublicListenerConfig({ PI_BOT_PUBLIC_PORT: "9001" }).port, 9001);
	assert.equal(
		loadPublicListenerConfig({ PI_BOT_PUBLIC_HOST: "0.0.0.0", PI_BOT_ALLOW_REMOTE: "1" }).host,
		"0.0.0.0",
	);
	assert.throws(
		() => loadPublicListenerConfig({ PI_BOT_PUBLIC_HOST: "0.0.0.0" }),
		/PI_BOT_ALLOW_REMOTE=1/,
	);
	assert.throws(
		() => loadPublicListenerConfig({ PI_BOT_PUBLIC_PORT: "70000" }),
		/PI_BOT_PUBLIC_PORT/,
	);
	assert.throws(
		() => loadPublicListenerConfig({ PI_BOT_PUBLIC_PORT: "abc" }),
		/PI_BOT_PUBLIC_PORT/,
	);
	assert.equal(loadWebConfig({ PI_BOT_PUBLIC_TRUST_PROXY: "1" }).public.trustProxy, true);
	assert.equal(loadWebConfig({ PI_BOT_PUBLIC_TRUST_PROXY: "true" }).public.trustProxy, false);
	// The default host follows PI_BOT_HOST unless the public one is set.
	assert.equal(loadPublicListenerConfig({ PI_BOT_HOST: "127.0.0.2" }).host, "127.0.0.2");
	assert.equal(
		loadPublicListenerConfig({ PI_BOT_HOST: "127.0.0.2", PI_BOT_PUBLIC_HOST: "127.0.0.3" }).host,
		"127.0.0.3",
	);
});

// ── The real process: `src/server.ts` starts the public listener only with PI_BOT_PUBLIC_URL ────────────────────────────

const SERVER = path.resolve("src/server.ts");

function startServerChild(dataDir: string, extra: Record<string, string> = {}) {
	const env: Record<string, string> = {};
	for (const name of ["PATH", "TMPDIR", "LANG"])
		if (process.env[name]) env[name] = process.env[name] as string;
	Object.assign(env, {
		PI_BOT_DATA: dataDir,
		PI_BOT_SANDBOX: "off",
		PI_BOT_PORT: "0",
		HOME: dataDir,
		PI_BOT_AUTH: path.join(dataDir, "no-auth.json"),
		// Secure access reads the Tailscale state at start; a configured path ends the search for the program, so one
		// installed on the test machine is never found, or run.
		PI_BOT_TAILSCALE_PATH: noTailscale(dataDir),
		...extra,
	});
	const child = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null }>((resolve) => {
		child.on("exit", (code) => resolve({ code }));
	});
	return { child, exited, out: () => stdout, err: () => stderr };
}

/** Whether something accepts TCP connections on `port` right now. */
function listening(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ host: "127.0.0.1", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

/** A port nothing listens on (bound once, then released). */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as net.AddressInfo).port;
			server.close(() => resolve(port));
		});
	});
}

test("npm run serve: no PI_BOT_PUBLIC_URL means no public listener at all", {
	timeout: 60_000,
}, async () => {
	const dataDir = tempDir();
	try {
		const port = await freePort();
		const run = startServerChild(dataDir, { PI_BOT_PUBLIC_PORT: String(port) });
		try {
			await until(
				() => /Sign in .*: (http\S+)/.test(run.out()),
				30_000,
				`sign-in URL (${run.err()})`,
			);
			assert.doesNotMatch(
				run.out(),
				/public templates/,
				"nothing is printed about a public listener",
			);
			assert.equal(await listening(port), false, "and nothing listens on the public port");
		} finally {
			run.child.kill("SIGTERM");
			assert.equal((await run.exited).code, 0);
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("npm run serve: PI_BOT_PUBLIC_URL starts the public listener, which serves a published link", {
	timeout: 90_000,
}, async () => {
	const dataDir = tempDir();
	const publicPort = await freePort();
	let linkId = "";
	let snapshot = "";
	let page = "";
	try {
		// Stage and publish through the in-process app over the same data dir, then stop it: the REAL server process
		// below opens that store and is the only thing serving the link (the e2e shape process.test.ts uses).
		await withServer(
			async (h) => {
				linkId = await publishedLink(h);
				snapshot = await storedSnapshot(h);
				page = (await startPublic(h).then(async (server) => {
					try {
						return (await publicRequest(server, "GET", `/t/${linkId}`)).text;
					} finally {
						await server.close();
					}
				})) as string;
			},
			{ publicUrl: "https://bots.example.com", dataDir },
		);

		const run = startServerChild(dataDir, {
			PI_BOT_PUBLIC_URL: "https://bots.example.com",
			PI_BOT_PUBLIC_PORT: String(publicPort),
		});
		try {
			await until(
				() => /public templates/.test(run.out()) && /Sign in .*: (http\S+)/.test(run.out()),
				30_000,
				`public listener and sign-in lines (${run.err()})`,
			);
			assert.match(
				run.out(),
				/pi-bot public templates — https:\/\/bots\.example\.com\/t\/<id> \(forwarded to http:\/\/127\.0\.0\.1:\d+;/,
			);
			const appHost = new URL(/Sign in .*: (http\S+)/.exec(run.out())?.[1] as string).host;
			const serve = (requestPath: string, method = "GET") =>
				httpRequest(`http://127.0.0.1:${publicPort}${requestPath}`, method, {
					Host: "bots.example.com",
				});

			// The landing page and the file, from the real public listener on the real store.
			const landing = await serve(`/t/${linkId}`);
			assert.equal(landing.status, 200, landing.text);
			assert.equal(landing.text, page, "the same page the slice serves in-process");
			assert.match(landing.text, /Night Shift Editor/);
			assert.equal(landing.headers["cache-control"], "no-store");
			assert.equal(landing.headers["x-frame-options"], "DENY");
			assert.equal(landing.headers["set-cookie"], undefined);
			const file = await serve(`/t/${linkId}.json`);
			assert.equal(file.status, 200);
			assert.equal(file.text, snapshot, "the exact stored snapshot");
			assert.match(
				file.headers["content-disposition"] ?? "",
				/^attachment; filename="[A-Za-z0-9._-]+\.bot\.json"$/,
			);

			// Nothing else is exposed: an unknown link, the app's API, and a foreign Host.
			assert.equal((await serve(`/t/${"Z".repeat(24)}`)).status, 404);
			assert.equal((await serve("/api/bots")).status, 404);
			const foreign = await httpRequest(`http://127.0.0.1:${publicPort}/t/${linkId}`, "GET", {
				Host: "evil.example",
			});
			assert.equal(foreign.status, 404);
			assert.equal(foreign.headers["access-control-allow-origin"], undefined);

			// The main listener still has no /t, signed in or not.
			const app = await httpRequest(`http://${appHost}/t/${linkId}`, "GET", { Host: appHost });
			assert.equal(app.status, 404, "the main server still has no /t");
		} finally {
			run.child.kill("SIGTERM");
			assert.equal((await run.exited).code, 0, run.err());
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
