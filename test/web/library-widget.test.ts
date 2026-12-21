// Tests for PR 3: dedicated sandboxed HTML widget endpoint (`GET /api/bots/:slug/library/widget`).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LIBRARY_WIDGET_MAX_BYTES } from "../../src/shared/media-limits.ts";
import { WIDGET_CSP } from "../../src/web/library-api.ts";
import { png } from "../helpers/avatar-images.ts";
import { type Harnessed, withServer } from "./helpers.ts";

type Raw = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function fetchRaw(
	h: Harnessed,
	method: string,
	pathname: string,
	options: { cookie?: boolean; headers?: Record<string, string> } = {},
): Promise<Raw> {
	const headers: Record<string, string> = { ...options.headers };
	if (options.cookie !== false) headers.Cookie = h.cookie;
	return new Promise((resolve, reject) => {
		const req = http.request(`${h.web.url}${pathname}`, { method, headers }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (part) => parts.push(part));
			res.on("end", () =>
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }),
			);
		});
		req.on("error", reject);
		req.end();
	});
}

const widgetUrl = (rawPath: string, slug = "scribe") =>
	`/api/bots/${slug}/library/widget?path=${encodeURIComponent(rawPath)}`;
const fileUrl = (rawPath: string, slug = "scribe") =>
	`/api/bots/${slug}/library/file?path=${encodeURIComponent(rawPath)}`;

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

function assertWidgetHeaders(headers: IncomingHttpHeaders): void {
	assert.equal(headers["content-security-policy"], WIDGET_CSP);
	assert.match(WIDGET_CSP, /sandbox allow-scripts;/);
	assert.doesNotMatch(
		WIDGET_CSP,
		/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/,
	);
	assert.equal(headers["x-frame-options"], "SAMEORIGIN");
	assert.equal(headers["x-content-type-options"], "nosniff");
	assert.equal(headers["cross-origin-resource-policy"], "same-origin");
	assert.equal(headers["referrer-policy"], "no-referrer");
	assert.equal(headers["cache-control"], "no-store");
	assert.match(String(headers["permissions-policy"]), /camera=\(\)/);
	assert.match(String(headers["permissions-policy"]), /clipboard-write=\(\)/);
	assert.ok(String(headers.etag ?? "").startsWith('"'));
}

test("GET/HEAD /library/widget: serves .html/.htm with strict sandbox headers, 304 revalidation, and leaves /library/file as attachment", async () => {
	await withBot(async (h) => {
		const html = "<!doctype html><html><body><h1>Hi</h1><script>1</script></body></html>";
		writeWorkspaceFile(h, "widgets/chart.html", html);
		writeWorkspaceFile(h, "widgets/mini.HTM", "<p>mini</p>");

		const res = await fetchRaw(h, "GET", widgetUrl("widgets/chart.html"));
		assert.equal(res.status, 200);
		assert.equal(res.headers["content-type"], "text/html; charset=utf-8");
		assert.equal(res.headers["content-disposition"], "inline");
		assert.equal(res.body.toString("utf8"), html);
		assertWidgetHeaders(res.headers);

		const etag = String(res.headers.etag);
		const reval = await fetchRaw(h, "GET", widgetUrl("widgets/chart.html"), {
			headers: { "If-None-Match": etag },
		});
		assert.equal(reval.status, 304);
		assert.equal(reval.body.length, 0);
		assertWidgetHeaders(reval.headers);

		const head = await fetchRaw(h, "HEAD", widgetUrl("widgets/mini.HTM"));
		assert.equal(head.status, 200);
		assert.equal(head.body.length, 0);
		assert.equal(Number(head.headers["content-length"]), Buffer.byteLength("<p>mini</p>", "utf8"));
		assertWidgetHeaders(head.headers);

		// /library/file must remain completely unchanged (octet-stream attachment + default-src 'none'; sandbox).
		const dl = await fetchRaw(h, "GET", fileUrl("widgets/chart.html"));
		assert.equal(dl.status, 200);
		assert.equal(dl.headers["content-type"], "application/octet-stream");
		assert.match(String(dl.headers["content-disposition"]), /^attachment; /);
		assert.equal(dl.headers["content-security-policy"], "default-src 'none'; sandbox");
	});
});

test("GET /library/widget: enforces auth, Sec-Fetch-Site, extension, binary sniffing, size cap, and symlink/traversal refusal", async () => {
	await withBot(async (h) => {
		writeWorkspaceFile(h, "ok.html", "<p>ok</p>");
		writeWorkspaceFile(h, "logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
		writeWorkspaceFile(h, "script.js", "alert(1)");
		writeWorkspaceFile(h, "note.md", "# hi");
		writeWorkspaceFile(h, "fake.html", png(2, 2));
		writeWorkspaceFile(h, "huge.html", Buffer.alloc(LIBRARY_WIDGET_MAX_BYTES + 1, 0x61));
		writeWorkspaceFile(h, ".hidden.html", "<p>secret</p>");

		const outside = mkdtempSync(path.join(os.tmpdir(), "pot-widget-out-"));
		try {
			const outsideHtml = path.join(outside, "leak.html");
			writeFileSync(outsideHtml, "<p>leak</p>");
			symlinkSync(outsideHtml, path.join(h.bot.workspaceFor("scribe"), "link.html"));

			assert.equal((await fetchRaw(h, "GET", widgetUrl("ok.html"), { cookie: false })).status, 401);
			assert.equal(
				(
					await fetchRaw(h, "GET", widgetUrl("ok.html"), {
						headers: { "Sec-Fetch-Site": "cross-site" },
					})
				).status,
				403,
			);
			assert.equal((await fetchRaw(h, "GET", widgetUrl("ok.html", "nobody"))).status, 404);
			for (const bad of [
				"logo.svg",
				"script.js",
				"note.md",
				"missing.md",
				"fake.html",
				"../ok.html",
			]) {
				assert.equal(
					(await fetchRaw(h, "GET", widgetUrl(bad))).status,
					400,
					`expected 400 for ${bad}`,
				);
			}
			for (const hiddenOrLink of [".hidden.html", "link.html", "missing.html"]) {
				assert.equal(
					(await fetchRaw(h, "GET", widgetUrl(hiddenOrLink))).status,
					404,
					`expected 404 for ${hiddenOrLink}`,
				);
			}
			assert.equal((await fetchRaw(h, "GET", widgetUrl("huge.html"))).status, 413);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
