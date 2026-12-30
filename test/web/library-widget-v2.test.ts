// Unit and HTTP tests for Hybrid Widgets v2: ?bridge=1 injection, sidecar JSON CRUD, ETag conflicts, and containment.
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LIBRARY_WIDGET_MAX_BYTES } from "../../src/shared/media-limits.ts";
import {
	parseWidgetToHostMessage,
	sanitizeWidgetText,
	widgetSidecarRelativePath,
} from "../../src/shared/widget-bridge.ts";
import { injectWidgetBridgeHtml, WIDGET_CSP } from "../../src/web/library-api.ts";
import {
	appendWidgetError,
	buildWidgetErrorsMessage,
	buildWidgetMessage,
	WidgetSaveRateLimiter,
} from "../../web/src/library-widget.ts";
import { type Harnessed, putTogether, withServer } from "./helpers.ts";

type Raw = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function fetchRaw(
	h: Harnessed,
	method: string,
	pathname: string,
	options: { cookie?: boolean; headers?: Record<string, string>; body?: string } = {},
): Promise<Raw> {
	const headers: Record<string, string> = { ...options.headers };
	if (options.cookie !== false) headers.Cookie = h.cookie;
	if (method === "PUT" && headers.Origin === undefined) headers.Origin = h.web.url;
	if (options.body !== undefined) {
		headers["Content-Type"] ??= "application/json";
		headers["Content-Length"] = String(Buffer.byteLength(options.body, "utf8"));
	}
	return new Promise((resolve, reject) => {
		const req = http.request(`${h.web.url}${pathname}`, { method, headers }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (part) => parts.push(part));
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }),
			);
		});
		req.on("error", reject);
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

const widgetUrl = (rawPath: string, bridge = false, slug = "scribe") =>
	`/api/bots/${slug}/library/widget?path=${encodeURIComponent(rawPath)}${bridge ? "&bridge=1" : ""}`;
const dataUrl = (rawPath: string, slug = "scribe") =>
	`/api/bots/${slug}/library/widget/data?path=${encodeURIComponent(rawPath)}`;

function writeWorkspaceFile(h: Harnessed, rel: string, data: string | Buffer): string {
	const full = path.join(h.bot.workspaceFor("scribe"), rel);
	mkdirSync(path.dirname(full), { recursive: true });
	writeFileSync(full, data);
	return full;
}

async function withBot(run: (h: Harnessed) => Promise<void>): Promise<void> {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		await run(h);
	});
}

test("widgetSidecarRelativePath, sanitizeWidgetText, and parseWidgetToHostMessage", () => {
	assert.equal(widgetSidecarRelativePath("chart.html"), "chart.json");
	assert.equal(widgetSidecarRelativePath("widgets/mini.HTM"), "widgets/mini.json");
	assert.equal(widgetSidecarRelativePath("a/b/c.d.html"), "a/b/c.d.json");
	for (const bad of [
		"",
		"/chart.html",
		"chart.html/",
		"runs/chart.html",
		".hidden.html",
		"dir/.hidden.html",
		"dir/../chart.html",
		"dir//chart.html",
		"dir\\chart.html",
		"chart.html\0.txt",
		"note.md",
		"widgets/data.json",
		".html",
	]) {
		assert.equal(widgetSidecarRelativePath(bad), undefined, `expected undefined for ${bad}`);
	}

	assert.equal(sanitizeWidgetText("a\u0000b\u202Ec\r\nd", 20), "abc\nd");
	assert.equal(
		sanitizeWidgetText("src\n\tname\u2066.js", 20, { singleLine: true }),
		"src name .js",
	);

	assert.deepEqual(parseWidgetToHostMessage({ type: "pot:load", id: "w-1" }), {
		type: "pot:load",
		id: "w-1",
	});
	assert.deepEqual(parseWidgetToHostMessage({ type: "pot:save", id: "w-2", data: null }), {
		type: "pot:save",
		id: "w-2",
		data: null,
	});
	assert.equal(parseWidgetToHostMessage({ type: "pot:save", id: "w-2" }), undefined);
	assert.equal(
		parseWidgetToHostMessage({ type: "pot:save", id: "w-2", data: undefined }),
		undefined,
	);
	assert.deepEqual(parseWidgetToHostMessage({ type: "pot:send", id: "w-3", text: "" }), {
		type: "pot:send",
		id: "w-3",
		text: "",
	});
	assert.deepEqual(
		parseWidgetToHostMessage({
			type: "pot:error",
			message: "boom\u202E",
			source: "app.js\nline",
			line: 12,
			col: -1,
		}),
		{ type: "pot:error", message: "boom", source: "app.js line", line: 12 },
	);
	assert.equal(parseWidgetToHostMessage({ type: "pot:load", id: "bad id!" }), undefined);
	assert.equal(parseWidgetToHostMessage({ type: "other", id: "w-1" }), undefined);
});

test("WidgetSaveRateLimiter, buildWidgetMessage, appendWidgetError, and buildWidgetErrorsMessage", () => {
	let clock = 1000;
	const limiter = new WidgetSaveRateLimiter({ max: 10, windowMs: 10_000, now: () => clock });
	for (let i = 0; i < 10; i++) assert.equal(limiter.allow(), true);
	assert.equal(limiter.allow(), false);
	clock += 10_000;
	assert.equal(limiter.allow(), true);

	const built = buildWidgetMessage('a/"b".html', 'hi <script>&"x"');
	assert.equal(built.ok, true);
	if (built.ok) {
		assert.match(built.message, /<widget-message path="a\/&quot;b&quot;\.html">/);
		assert.match(built.message, /hi &lt;script&gt;&amp;&quot;x&quot;<\/widget-message>/);
	}
	assert.deepEqual(buildWidgetMessage("a.html", "  \u0007  "), { ok: false, reason: "empty" });
	assert.deepEqual(buildWidgetMessage("a.html", "x".repeat(4001)), {
		ok: false,
		reason: "too-long",
	});

	let errors: ReturnType<typeof appendWidgetError>["list"] = [];
	for (let i = 0; i < 7; i++) {
		const res = appendWidgetError(errors, {
			message: `err-${i % 6}`,
			source: 'x<"y">.js',
			line: i,
		});
		errors = res.list;
	}
	assert.equal(errors.length, 5);
	const dup = appendWidgetError(errors, {
		message: "err-0",
		source: 'x<"y">.js',
		line: 0,
	});
	assert.equal(dup.added, false);
	const prompt = buildWidgetErrorsMessage("a.html", errors) ?? "";
	assert.match(prompt, /<widget-error path="a\.html">/);
	assert.match(prompt, /source="x&lt;&quot;y&quot;&gt;\.js"/);
	assert.match(prompt, /err-0/);
});

test("injectWidgetBridgeHtml places bridge after BOM, leading comments, and doctype", () => {
	const cases = [
		{
			name: "plain doctype",
			input: "<!doctype html><html><body>hi</body></html>",
			check: (out: string) =>
				out.startsWith("<!doctype html><script>") && out.endsWith("<html><body>hi</body></html>"),
		},
		{
			name: "comment before doctype",
			input: "  <!-- top -->\n<!DOCTYPE HTML><html><body>hi</body></html>",
			check: (out: string) =>
				out.startsWith("  <!-- top -->\n<!DOCTYPE HTML><script>") && out.includes("window"),
		},
		{
			name: "BOM + comment + doctype",
			input: "\uFEFF<!-- a --><!doctype html><html></html>",
			check: (out: string) =>
				out.startsWith("\uFEFF<!-- a --><!doctype html><script>") && out.endsWith("<html></html>"),
		},
		{
			name: "no doctype",
			input: "\uFEFF<!-- a --><p>hi</p>",
			check: (out: string) =>
				out.startsWith("\uFEFF<script>") && out.endsWith("<!-- a --><p>hi</p>"),
		},
	];
	for (const tc of cases) {
		const out = injectWidgetBridgeHtml(Buffer.from(tc.input, "utf8")).toString("utf8");
		assert.equal(tc.check(out), true, `placement failed for ${tc.name}: ${out.slice(0, 120)}`);
		assert.match(out, /Object\.defineProperty\(w,"pi"/);
	}
});

test("GET/HEAD /library/widget keeps bare response byte-identical and injects only on ?bridge=1", async () => {
	await withBot(async (h) => {
		const html = "<!doctype html><html><body><p>raw</p></body></html>";
		writeWorkspaceFile(h, "widgets/app.html", html);
		writeWorkspaceFile(h, "widgets/big.html", Buffer.alloc(LIBRARY_WIDGET_MAX_BYTES + 1, 0x61));

		const bare = await fetchRaw(h, "GET", widgetUrl("widgets/app.html", false));
		assert.equal(bare.status, 200);
		assert.equal(bare.body.toString("utf8"), html);
		const bareEtag = String(bare.headers.etag);
		assert.equal(bareEtag.endsWith('-b1"'), false);

		const bridgeOff = await fetchRaw(h, "GET", `${widgetUrl("widgets/app.html", false)}&bridge=0`);
		assert.equal(bridgeOff.status, 200);
		assert.equal(bridgeOff.headers.etag, bareEtag);
		assert.equal(bridgeOff.body.toString("utf8"), html);

		const bridged = await fetchRaw(h, "GET", widgetUrl("widgets/app.html", true));
		assert.equal(bridged.status, 200);
		assert.equal(bridged.headers["content-security-policy"], WIDGET_CSP);
		const bridgedEtag = String(bridged.headers.etag);
		assert.equal(bridgedEtag, `${bareEtag.slice(0, -1)}-b1"`);
		assert.equal(Number(bridged.headers["content-length"]), bridged.body.length);
		assert.ok(bridged.body.toString("utf8").startsWith("<!doctype html><script>"));
		assert.ok(bridged.body.toString("utf8").endsWith("<html><body><p>raw</p></body></html>"));

		const reval = await fetchRaw(h, "GET", widgetUrl("widgets/app.html", true), {
			headers: { "If-None-Match": bridgedEtag },
		});
		assert.equal(reval.status, 304);

		const head = await fetchRaw(h, "HEAD", widgetUrl("widgets/app.html", true));
		assert.equal(head.status, 200);
		assert.equal(head.body.length, 0);
		assert.equal(Number(head.headers["content-length"]), bridged.body.length);

		assert.equal((await fetchRaw(h, "GET", widgetUrl("widgets/big.html", true))).status, 413);
	});
});

test("GET/PUT /library/widget/data enforces SHA-256 ETag, create/update conflicts, truncation, and compact JSON", async () => {
	await withBot(async (h) => {
		writeWorkspaceFile(h, "widgets/counter.html", "<!doctype html><p>c</p>");

		const initial = await fetchRaw(h, "GET", dataUrl("widgets/counter.html"));
		assert.equal(initial.status, 200);
		assert.deepEqual(JSON.parse(initial.body.toString("utf8")), {
			exists: false,
			data: null,
			etag: null,
		});

		// Precondition header validation
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					body: JSON.stringify({ data: { count: 1 } }),
				})
			).status,
			400,
		);
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					headers: { "If-Match": "*", "If-None-Match": "*" },
					body: JSON.stringify({ data: { count: 1 } }),
				})
			).status,
			400,
		);
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					headers: { "If-None-Match": '"abc"' },
					body: JSON.stringify({ data: { count: 1 } }),
				})
			).status,
			400,
		);
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					headers: { "If-Match": "*" },
					body: JSON.stringify({ data: { count: 1 } }),
				})
			).status,
			400,
		);
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					headers: { "If-Match": 'W/"sha256-abc"' },
					body: JSON.stringify({ data: { count: 1 } }),
				})
			).status,
			400,
		);
		assert.equal(
			(
				await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
					headers: { "If-None-Match": "*" },
					body: JSON.stringify({ data: { count: 1 }, extra: true }),
				})
			).status,
			400,
		);

		// Create with If-None-Match: *
		const created = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-None-Match": "*" },
			body: JSON.stringify({ data: { count: 1 } }),
		});
		assert.equal(created.status, 201);
		const createdBody = JSON.parse(created.body.toString("utf8"));
		assert.equal(createdBody.path, "widgets/counter.json");
		assert.deepEqual(createdBody.data, { count: 1 });
		const etag1 = String(created.headers.etag);
		assert.match(etag1, /^"sha256-[0-9a-f]{64}"$/);

		const sidecarDisk = path.join(h.bot.workspaceFor("scribe"), "widgets/counter.json");
		assert.equal(readFileSync(sidecarDisk, "utf8"), '{"count":1}\n');
		assert.equal(statSync(sidecarDisk).mode & 0o600, 0o600);
		assert.equal(statSync(sidecarDisk).mode & 0o044, 0o044);

		// Duplicate create -> 409 with current state
		const dupCreate = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-None-Match": "*" },
			body: JSON.stringify({ data: { count: 9 } }),
		});
		assert.equal(dupCreate.status, 409);
		const dupBody = JSON.parse(dupCreate.body.toString("utf8"));
		assert.equal(dupBody.exists, true);
		assert.deepEqual(dupBody.data, { count: 1 });
		assert.equal(dupBody.etag, etag1);

		// Rapid same-length update produces distinct SHA-256 ETag
		const updated = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-Match": etag1 },
			body: JSON.stringify({ data: { count: 2 } }),
		});
		assert.equal(updated.status, 200);
		const etag2 = String(updated.headers.etag);
		assert.notEqual(etag2, etag1);

		// Stale same-length ETag -> 409 conflict
		const stale = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-Match": etag1 },
			body: JSON.stringify({ data: { count: 3 } }),
		});
		assert.equal(stale.status, 409);
		assert.equal(JSON.parse(stale.body.toString("utf8")).etag, etag2);

		// 304 on matching GET If-None-Match and HEAD support
		const reval = await fetchRaw(h, "GET", dataUrl("widgets/counter.html"), {
			headers: { "If-None-Match": etag2 },
		});
		assert.equal(reval.status, 304);
		const headData = await fetchRaw(h, "HEAD", dataUrl("widgets/counter.html"));
		assert.equal(headData.status, 200);
		assert.equal(headData.headers.etag, etag2);
		assert.equal(headData.body.length, 0);
		const headReval = await fetchRaw(h, "HEAD", dataUrl("widgets/counter.html"), {
			headers: { "If-None-Match": etag2 },
		});
		assert.equal(headReval.status, 304);
		assert.equal(headReval.body.length, 0);

		// Longer then shorter payload truncates cleanly
		const longPayload = { note: "x".repeat(400) };
		const longRes = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-Match": etag2 },
			body: JSON.stringify({ data: longPayload }),
		});
		assert.equal(longRes.status, 200);
		const etagLong = String(longRes.headers.etag);
		const shortRes = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-Match": etagLong },
			body: JSON.stringify({ data: { a: 1 } }),
		});
		assert.equal(shortRes.status, 200);
		assert.equal(readFileSync(sidecarDisk, "utf8"), '{"a":1}\n');
		const etagShort = String(shortRes.headers.etag);

		// Update after deletion -> 409 { exists: false, data: null, etag: null }
		unlinkSync(sidecarDisk);
		const deletedConflict = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-Match": etagShort },
			body: JSON.stringify({ data: { a: 2 } }),
		});
		assert.equal(deletedConflict.status, 409);
		const deletedBody = JSON.parse(deletedConflict.body.toString("utf8"));
		assert.equal(deletedBody.exists, false);
		assert.equal(deletedBody.data, null);
		assert.equal(deletedBody.etag, null);

		// Compact serialization: ~400 KiB array stays well under 1 MiB (would exceed 1 MiB if pretty-printed)
		const compactArray = Array.from({ length: 120_000 }, (_, i) => i % 10);
		const compactJson = JSON.stringify(compactArray);
		assert.ok(Buffer.byteLength(compactJson, "utf8") < LIBRARY_WIDGET_MAX_BYTES);
		const compactRes = await fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
			headers: { "If-None-Match": "*" },
			body: JSON.stringify({ data: compactArray }),
		});
		assert.equal(compactRes.status, 201);
	});
});

test("PUT /library/widget/data: concurrent updates from one ETag have one winner and keep only its bytes", async () => {
	await withBot(async (h) => {
		writeWorkspaceFile(h, "widgets/counter.html", "<!doctype html><p>c</p>");
		const sidecar = path.join(h.bot.workspaceFor("scribe"), "widgets/counter.json");
		const put = (headers: Record<string, string>, data: unknown) =>
			fetchRaw(h, "PUT", dataUrl("widgets/counter.html"), {
				headers,
				body: JSON.stringify({ data }),
			});
		const created = await put({ "If-None-Match": "*" }, { v: "original" });
		assert.equal(created.status, 201);
		const etag = String(created.headers.etag);

		const values = Array.from({ length: 12 }, (_, i) => ({
			v: String.fromCharCode(97 + i).repeat((i + 1) * 1000),
		}));
		const results = await putTogether(
			h,
			values.map((data) => ({
				path: dataUrl("widgets/counter.html"),
				headers: { "If-Match": etag },
				body: { data },
			})),
		);
		const statuses = results.map((r) => r.status);
		assert.deepEqual(
			statuses.toSorted(),
			[200, ...Array<number>(values.length - 1).fill(409)],
			`statuses: ${statuses.join(",")}`,
		);
		const winner = statuses.indexOf(200);
		assert.equal(readFileSync(sidecar, "utf8"), `${JSON.stringify(values[winner])}\n`);
		const winnerEtag = String(results[winner]?.headers.etag);
		for (const lost of results.filter((r) => r.status === 409)) {
			assert.equal(lost.json.etag, winnerEtag);
		}
		const current = await fetchRaw(h, "GET", dataUrl("widgets/counter.html"));
		assert.equal(current.headers.etag, winnerEtag);

		assert.equal((await put({ "If-Match": winnerEtag }, { v: "after" })).status, 200);
		assert.equal(readFileSync(sidecar, "utf8"), '{"v":"after"}\n');
	});
});

test("GET/PUT /library/widget/data enforces auth, CORS, containment, 413, and 422", async () => {
	await withBot(async (h) => {
		writeWorkspaceFile(h, "w.html", "<p>w</p>");
		writeWorkspaceFile(h, "bad-utf8.html", "<p>u</p>");
		writeWorkspaceFile(h, "bad-utf8.json", Buffer.from([0xff, 0xfe]));
		writeWorkspaceFile(h, "bad-json.html", "<p>j</p>");
		writeWorkspaceFile(h, "bad-json.json", "{nope");

		const outside = mkdtempSync(path.join(os.tmpdir(), "pot-widget-v2-out-"));
		try {
			const outsideHtml = path.join(outside, "leak.html");
			const outsideJson = path.join(outside, "leak.json");
			writeFileSync(outsideHtml, "<p>leak</p>");
			writeFileSync(outsideJson, '{"secret":1}');
			symlinkSync(outsideHtml, path.join(h.bot.workspaceFor("scribe"), "sym.html"));
			writeWorkspaceFile(h, "sym-sidecar.html", "<p>s</p>");
			symlinkSync(outsideJson, path.join(h.bot.workspaceFor("scribe"), "sym-sidecar.json"));
			const outsideDir = path.join(outside, "parent");
			mkdirSync(outsideDir, { recursive: true });
			writeFileSync(path.join(outsideDir, "escape.html"), "<p>escape</p>");
			symlinkSync(outsideDir, path.join(h.bot.workspaceFor("scribe"), "parent-link"));

			assert.equal((await fetchRaw(h, "GET", dataUrl("parent-link/escape.html"))).status, 404);
			assert.equal(
				(
					await fetchRaw(h, "PUT", dataUrl("parent-link/escape.html"), {
						headers: { "If-None-Match": "*" },
						body: JSON.stringify({ data: { pwned: true } }),
					})
				).status,
				404,
			);
			assert.equal(
				(
					await fetchRaw(h, "PUT", dataUrl("parent-link/escape.html"), {
						headers: { "If-Match": `"sha256-${"0".repeat(64)}"` },
						body: JSON.stringify({ data: { pwned: true } }),
					})
				).status,
				404,
			);
			assert.equal(existsSync(path.join(outsideDir, "escape.json")), false);

			assert.equal((await fetchRaw(h, "GET", dataUrl("w.html"), { cookie: false })).status, 401);
			assert.equal(
				(
					await fetchRaw(h, "GET", dataUrl("w.html"), {
						headers: { "Sec-Fetch-Site": "cross-site" },
					})
				).status,
				403,
			);
			assert.equal((await fetchRaw(h, "GET", dataUrl("w.html", "nobody"))).status, 404);
			assert.equal((await fetchRaw(h, "GET", dataUrl("missing.html"))).status, 404);
			assert.equal(
				(
					await fetchRaw(h, "PUT", dataUrl("missing.html"), {
						headers: { "If-None-Match": "*" },
						body: JSON.stringify({ data: {} }),
					})
				).status,
				404,
			);
			assert.equal((await fetchRaw(h, "GET", dataUrl("sym.html"))).status, 404);
			assert.equal((await fetchRaw(h, "GET", dataUrl("sym-sidecar.html"))).status, 404);
			assert.equal(
				(
					await fetchRaw(h, "PUT", dataUrl("sym-sidecar.html"), {
						headers: { "If-None-Match": "*" },
						body: JSON.stringify({ data: {} }),
					})
				).status,
				409,
			);
			assert.equal((await fetchRaw(h, "GET", dataUrl("bad-utf8.html"))).status, 422);
			assert.equal((await fetchRaw(h, "GET", dataUrl("bad-json.html"))).status, 422);

			for (const badPath of ["runs/a.html", "../w.html", "note.md", "dir//w.html"]) {
				assert.equal(
					(await fetchRaw(h, "GET", dataUrl(badPath))).status,
					400,
					`expected 400 for ${badPath}`,
				);
			}
			assert.equal((await fetchRaw(h, "GET", dataUrl(".hidden.html"))).status, 404);

			assert.equal(
				(
					await fetchRaw(h, "PUT", dataUrl("w.html"), {
						headers: { "If-None-Match": "*" },
						body: JSON.stringify({ data: "a".repeat(LIBRARY_WIDGET_MAX_BYTES) }),
					})
				).status,
				413,
			);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
