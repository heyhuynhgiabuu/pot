// Library tab server (info pane slice 6a, docs/info-pane-plan.md): GET /api/bots/:slug/library and
// GET /api/bots/:slug/library/file behind the real HTTP server — the listing rules, the strict serving of untrusted
// bot-written files (path containment, type from the bytes, attachment for unsafe types, headers).
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { botBySlug } from "../../src/core/bots.ts";
import { sniffFile } from "../../src/core/file-sniff.ts";
import { prepareRunFolder, runDirectory, runStorage } from "../../src/sandbox/run-folders.ts";
import { GIF, JPEG, png, SVG, webpLossless } from "../helpers/avatar-images.ts";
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

const fileUrl = (rawPath: string, slug = "scribe") =>
	`/api/bots/${slug}/library/file?path=${encodeURIComponent(rawPath)}`;
const getFile = (h: Harnessed, rawPath: string, headers?: Record<string, string>) =>
	fetchRaw(h, "GET", fileUrl(rawPath), { headers });
const listing = async (h: Harnessed) => (await h.get("/api/bots/scribe/library")).json;

/** The scribe bot's workspace directory (created on demand), plus helpers to fill it. */
function workspace(h: Harnessed) {
	const root = h.bot.workspaceFor("scribe");
	return {
		root,
		write(rel: string, data: string | Buffer, mtimeSeconds?: number): string {
			const full = path.join(root, rel);
			mkdirSync(path.dirname(full), { recursive: true });
			writeFileSync(full, data);
			if (mtimeSeconds !== undefined) utimesSync(full, mtimeSeconds, mtimeSeconds);
			return full;
		},
	};
}

async function withBot(run: (h: Harnessed) => Promise<void>): Promise<void> {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		await run(h);
	});
}

test("sniffFile: types come from the bytes only", () => {
	assert.deepEqual(sniffFile(png(2, 2)), { kind: "image", type: "image/png" });
	assert.equal(sniffFile(JPEG).type, "image/jpeg");
	assert.equal(sniffFile(GIF).type, "image/gif");
	assert.equal(sniffFile(webpLossless(2, 2)).type, "image/webp");
	assert.equal(sniffFile(Buffer.from("%PDF-1.7\n")).type, "application/pdf");
	assert.equal(sniffFile(Buffer.from("héllo\n")).kind, "text");
	assert.equal(sniffFile(Buffer.alloc(0)).kind, "text", "an empty file is (empty) text");
	assert.equal(sniffFile(SVG).kind, "text", "SVG is never an image here");
	assert.equal(sniffFile(Buffer.from("<html><script>1</script>")).kind, "text");
	assert.equal(sniffFile(Buffer.from("a\0b")).kind, "binary", "NUL");
	assert.equal(sniffFile(Buffer.from([0xff, 0xfe, 0x00])).kind, "binary", "not UTF-8");
	// Truncated signatures never read past the end.
	for (const short of [
		[0x89, 0x50],
		[0xff, 0xd8],
		[0x47, 0x49, 0x46],
		[0x52, 0x49, 0x46, 0x46],
	]) {
		assert.equal(sniffFile(Buffer.from(short)).kind === "image", false);
	}
	assert.equal(sniffFile(Buffer.from("RIFF\0\0\0\0WEBX")).kind, "binary");
});

test("list: an empty workspace and a missing one are empty libraries; unknown bot is 404; 401 without a session", async () => {
	await withBot(async (h) => {
		const missing = await h.get("/api/bots/scribe/library");
		assert.equal(missing.status, 200);
		assert.deepEqual(missing.json, { files: [], truncated: false });
		workspace(h).write("sub/x.txt", "x");
		rmSync(path.join(h.bot.workspaceFor("scribe"), "sub"), { recursive: true });
		assert.deepEqual(await listing(h), { files: [], truncated: false }, "empty dir");
		assert.equal((await h.get("/api/bots/nobody/library")).status, 404);
		assert.equal((await h.get("/api/bots/nobody/library/file?path=a")).status, 404);
		const anon = await h.request("GET", "/api/bots/scribe/library", { cookie: false });
		assert.equal(anon.status, 401);
		const anonFile = await fetchRaw(h, "GET", fileUrl("a.txt"), { cookie: false });
		assert.equal(anonFile.status, 401);
		assert.equal(
			(await fetchRaw(h, "GET", "/api/bots/scribe/library", { cookie: false })).status,
			401,
		);
	});
});

test("list: relative '/' paths, size and mtime, newest first, ties by path; dot-files and symlinks skipped at any depth", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("old.txt", "12345", 1_000_000);
		ws.write("docs/new.md", "abc", 3_000_000);
		ws.write("docs/deep/er/a.txt", "z", 2_000_000);
		ws.write("b.txt", "", 2_000_000);
		ws.write("a.txt", "", 2_000_000);
		ws.write(".env", "secret", 9_000_000);
		ws.write(".git/config", "secret", 9_000_000);
		ws.write("docs/.hidden", "secret", 9_000_000);
		ws.write("docs/.cache/deep.txt", "secret", 9_000_000);
		const outside = mkdtempSync(path.join(os.tmpdir(), "pibot-lib-out-"));
		try {
			writeFileSync(path.join(outside, "leak.txt"), "leak");
			symlinkSync(path.join(outside, "leak.txt"), path.join(ws.root, "link.txt"));
			symlinkSync(outside, path.join(ws.root, "linkdir"));
			symlinkSync("old.txt", path.join(ws.root, "docs", "rel-link.txt"));
			const body = await listing(h);
			assert.equal(body.truncated, false);
			assert.deepEqual(
				body.files.map((f: { path: string }) => f.path),
				["docs/new.md", "a.txt", "b.txt", "docs/deep/er/a.txt", "old.txt"],
			);
			assert.deepEqual(body.files[0], { path: "docs/new.md", size: 3, mtime: 3_000_000_000 });
			assert.equal(body.files[4].size, 5);
			assert.deepEqual(Object.keys(body.files[0]).sort(), ["mtime", "path", "size"]);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

test("run output is listed, opened and pinned at its workspace-relative path", async () => {
	await withBot(async (h) => {
		const storage = runStorage(path.join(h.bot.dataDir, "state", "vm", "scribe.raw"));
		prepareRunFolder(storage, "r1", "j1");
		writeFileSync(path.join(runDirectory(storage, "r1", "j1", false), "report.md"), "run output");
		workspace(h).write("notes.txt", "workspace");
		const output = "runs/r1/j1/report.md";
		assert.deepEqual((await listing(h)).files.map((file: { path: string }) => file.path).sort(), [
			"notes.txt",
			output,
		]);
		const response = await getFile(h, output);
		assert.equal(response.status, 200);
		assert.equal(response.body.toString(), "run output");
		assert.equal((await fetchRaw(h, "GET", fileUrl(output, "pi"))).status, 404);
		assert.equal((await getFile(h, "runs/active")).status, 404);
		assert.equal(
			(
				await h.request("PUT", "/api/bots/scribe/pins", {
					body: { path: output, pinned: true },
				})
			).status,
			200,
		);
		assert.equal(
			(await listing(h)).files.find((file: { path: string }) => file.path === output)?.pinned,
			true,
		);
	});
});

test("list: capped at 500 entries (the newest) with truncated: true; exactly 500 is not truncated", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		mkdirSync(ws.root, { recursive: true });
		for (let i = 0; i < 500; i++) ws.write(`f${String(i).padStart(3, "0")}.txt`, "x", 1_000 + i);
		const exact = await listing(h);
		assert.equal(exact.files.length, 500);
		assert.equal(exact.truncated, false);
		ws.write("sub/newest.txt", "x", 5_000);
		ws.write("sub/oldest.txt", "x", 10);
		const body = await listing(h);
		assert.equal(body.files.length, 500);
		assert.equal(body.truncated, true);
		assert.equal(body.files[0].path, "sub/newest.txt");
		const paths = body.files.map((f: { path: string }) => f.path);
		assert.equal(paths.includes("sub/oldest.txt"), false, "the oldest are the ones cut");
		assert.equal(paths.includes("f000.txt"), false);
	});
});

test("list: the scan cap counts every entry, so a tree of empty directories still ends, truncated", async () => {
	await withBot(async (h) => {
		const many = path.join(workspace(h).root, "many");
		mkdirSync(many, { recursive: true });
		for (let i = 0; i < 20_010; i++) mkdirSync(path.join(many, `d${String(i).padStart(5, "0")}`));
		const body = await listing(h);
		assert.equal(body.truncated, true);
		assert.equal(body.files.length, 0);
	});
});

test("list: paths deeper than the walk's depth cap are cut, truncated", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write(`${"d/".repeat(24)}f.txt`, "x");
		ws.write(`${"d/".repeat(26)}f.txt`, "x");
		const body = await listing(h);
		assert.equal(body.truncated, true);
		assert.deepEqual(
			body.files.map((f: { path: string }) => f.path),
			[`${"d/".repeat(24)}f.txt`],
		);
	});
});

test("serve: a dot segment is refused outright, like the list's omission of it", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write(".env", "secret");
		ws.write("a/.git/config", "secret");
		assert.equal((await getFile(h, ".env")).status, 404);
		assert.equal((await getFile(h, "a/.git/config")).status, 404);
	});
});

test("serve: a name with a plus round-trips, and a trailing slash still gets the name's attachment rule", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("a+b.txt", "hello");
		ws.write("page.html", "<h1>hi</h1>");
		const plus = await getFile(h, "a+b.txt");
		assert.equal(plus.status, 200);
		assert.equal(plus.headers["content-type"], "text/plain; charset=utf-8");
		assert.match(String(plus.headers["content-disposition"]), /filename="a\+b\.txt"/);
		const slashed = await getFile(h, "page.html/");
		assert.equal(slashed.status, 200);
		assert.equal(slashed.headers["content-type"], "application/octet-stream");
		assert.match(String(slashed.headers["content-disposition"]), /^attachment; /);
	});
});

test("serve: PNG, JPEG, GIF, WebP and PDF go inline with the sniffed type, whatever the name says", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const cases: [string, Buffer, string][] = [
			["pic.png", png(4, 4), "image/png"],
			["photo.dat", JPEG, "image/jpeg"],
			["anim.txt", GIF, "image/gif"],
			["x.webp", webpLossless(4, 4), "image/webp"],
			["doc.pdf", Buffer.from("%PDF-1.4\n%%EOF\n"), "application/pdf"],
			["renamed.png", Buffer.from("%PDF-1.4\n"), "application/pdf"],
		];
		for (const [name, bytes, type] of cases) {
			ws.write(name, bytes);
			const reply = await getFile(h, name);
			assert.equal(reply.status, 200, name);
			assert.equal(reply.headers["content-type"], type, name);
			assert.match(String(reply.headers["content-disposition"]), /^inline; /, name);
			assert.deepEqual(reply.body, bytes, name);
			assert.equal(reply.headers["content-length"], String(bytes.length));
		}
	});
});

test("serve: UTF-8 text is inline text/plain whatever its name; an HTML page in a .txt file is text, not HTML", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("notes.md", "# héllo\n");
		ws.write("page.txt", "<html><script>alert(1)</script></html>");
		ws.write("noext", "plain");
		ws.write("empty.txt", "");
		for (const name of ["notes.md", "page.txt", "noext", "empty.txt"]) {
			const reply = await getFile(h, name);
			assert.equal(reply.status, 200, name);
			assert.equal(reply.headers["content-type"], "text/plain; charset=utf-8", name);
			assert.match(String(reply.headers["content-disposition"]), /^inline; /, name);
		}
		assert.equal((await getFile(h, "notes.md")).body.toString("utf8"), "# héllo\n");
	});
});

test("serve: .html/.htm/.svg/.xhtml names are always attachments (octet-stream); unknown bytes too", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("page.html", "<h1>hi</h1>");
		ws.write("PAGE.HTM", "<h1>hi</h1>");
		ws.write("logo.svg", SVG);
		ws.write("x.xhtml", "<html/>");
		ws.write("sneaky.SVG", png(2, 2));
		ws.write("blob.bin", Buffer.from([0, 1, 2, 3, 0xff]));
		ws.write("latin1.txt", Buffer.from([0x68, 0xe9, 0x6c]));
		for (const name of [
			"page.html",
			"PAGE.HTM",
			"logo.svg",
			"x.xhtml",
			"sneaky.SVG",
			"blob.bin",
			"latin1.txt",
		]) {
			const reply = await getFile(h, name);
			assert.equal(reply.status, 200, name);
			assert.equal(reply.headers["content-type"], "application/octet-stream", name);
			assert.match(String(reply.headers["content-disposition"]), /^attachment; /, name);
		}
	});
});

test("serve: text/PDF inline up to 5 MiB, sniffed images inline up to 20 MiB", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const five = 5 * 1024 * 1024;
		ws.write("exact.txt", Buffer.alloc(five, 0x61));
		ws.write("big.txt", Buffer.alloc(five + 1, 0x61));
		ws.write("big.pdf", Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(five, 0x20)]));
		ws.write("big.png", Buffer.concat([png(2, 2), Buffer.alloc(five, 1)]));
		const avif = Buffer.concat([
			Buffer.from([0, 0, 0, 24]),
			Buffer.from("ftypavif", "latin1"),
			Buffer.alloc(4),
			Buffer.from("mif1miaf", "latin1"),
		]);
		ws.write("photo.avif", avif);

		const exact = await getFile(h, "exact.txt");
		assert.equal(exact.status, 200);
		assert.match(String(exact.headers["content-disposition"]), /^inline; /);
		assert.equal(exact.body.length, five);

		for (const name of ["big.txt", "big.pdf"]) {
			const reply = await getFile(h, name);
			assert.equal(reply.status, 200, name);
			assert.match(String(reply.headers["content-disposition"]), /^attachment; /, name);
			assert.ok(reply.body.length > five);
		}

		const bigPng = await getFile(h, "big.png");
		assert.equal(bigPng.status, 200);
		assert.equal(bigPng.headers["content-type"], "image/png");
		assert.match(String(bigPng.headers["content-disposition"]), /^inline; /);
		assert.ok(bigPng.body.length > five);

		const avifReply = await getFile(h, "photo.avif");
		assert.equal(avifReply.status, 200);
		assert.equal(avifReply.headers["content-type"], "image/avif");
		assert.match(String(avifReply.headers["content-disposition"]), /^inline; /);
	});
});

test("serve: over 20 MiB is 413, exactly 20 MiB is served", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const limit = 20 * 1024 * 1024;
		const small = ws.write("limit.bin", "");
		truncateSync(small, limit);
		const big = ws.write("toobig.bin", "");
		truncateSync(big, limit + 1);
		assert.equal((await getFile(h, "toobig.bin")).status, 413);
		const ok = await getFile(h, "limit.bin");
		assert.equal(ok.status, 200);
		assert.equal(ok.body.length, limit);
		assert.match(String(ok.headers["content-disposition"]), /^attachment; /);
	});
});

test("serve: a missing, empty, absolute, '..', NUL or backslash path is refused with 400", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("a.txt", "a");
		ws.write("sub/b.txt", "b");
		const query = (q: string) => fetchRaw(h, "GET", `/api/bots/scribe/library/file${q}`);
		assert.equal((await query("")).status, 400, "no path");
		assert.equal((await query("?path=")).status, 400, "empty path");
		for (const bad of [
			"..",
			"../a.txt",
			"sub/../a.txt", // resolves inside, still refused
			"sub/../../x",
			"./../a.txt",
			"sub/..",
			path.join(ws.root, "a.txt"), // absolute, a real file
			"/etc/passwd",
			"a.txt\0",
			"a\0.txt",
			"sub\\b.txt",
			"..\\a.txt",
		]) {
			const reply = await getFile(h, bad);
			assert.equal(reply.status, 400, JSON.stringify(bad));
			assert.equal(reply.headers["content-type"]?.startsWith("application/json"), true);
		}
		assert.equal((await query("?path=%2e%2e%2fa.txt")).status, 400, "percent-encoded dots");
		assert.equal((await query("?path=sub%2f%2e%2e%2fa.txt")).status, 400);
		assert.equal((await getFile(h, "sub/b.txt")).status, 200, "a nested file is fine");
		assert.equal(
			(await getFile(h, "./a.txt")).status,
			404,
			"a dot segment is refused like the list's omission",
		);
	});
});

test("serve: a file symlink, a symlink to outside, a directory symlink out, a directory and a missing file are 404", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("inside.txt", "inside");
		const outside = mkdtempSync(path.join(os.tmpdir(), "pibot-lib-out-"));
		try {
			writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
			symlinkSync(path.join(outside, "secret.txt"), path.join(ws.root, "escape.txt"));
			symlinkSync("inside.txt", path.join(ws.root, "alias.txt"));
			symlinkSync(outside, path.join(ws.root, "outdir"));
			symlinkSync("does-not-exist", path.join(ws.root, "dangling.txt"));
			mkdirSync(path.join(ws.root, "folder"));
			for (const rel of [
				"escape.txt",
				"alias.txt",
				"outdir/secret.txt", // lstat sees a regular file; only the realpath check stops it
				"dangling.txt",
				"folder",
				"missing.txt",
				"nodir/missing.txt",
			]) {
				const reply = await getFile(h, rel);
				assert.equal(reply.status, 404, rel);
				assert.equal(reply.body.toString().includes("TOP SECRET"), false, rel);
			}
			assert.equal((await getFile(h, "inside.txt")).status, 200);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

test("serve: a workspace that is itself a symlink works (real root), and a file that is the sibling of the workspace by prefix is not reachable", async () => {
	await withBot(async (h) => {
		// A sibling directory sharing the workspace's name as a prefix must not pass a naive startsWith check.
		const root = h.bot.workspaceFor("scribe");
		mkdirSync(`${root}-evil`, { recursive: true });
		writeFileSync(path.join(`${root}-evil`, "x.txt"), "evil");
		workspace(h).write("ok.txt", "ok");
		symlinkSync(`${root}-evil`, path.join(root, "evil-link"));
		assert.equal((await getFile(h, "evil-link/x.txt")).status, 404);
		assert.equal((await getFile(h, "ok.txt")).status, 200);
	});
});

test("serve: every file response carries the security headers; names are quoted and RFC 5987-encoded", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("plain.txt", "x");
		ws.write("blob.bin", Buffer.from([0, 1]));
		ws.write('résumé "q" 100%.txt', "x");
		ws.write("日本語.png", png(2, 2));
		for (const name of ["plain.txt", "blob.bin", 'résumé "q" 100%.txt', "日本語.png"]) {
			const reply = await getFile(h, name);
			assert.equal(reply.status, 200, name);
			assert.equal(reply.headers["content-security-policy"], "default-src 'none'; sandbox");
			assert.equal(reply.headers["x-content-type-options"], "nosniff");
			assert.equal(reply.headers["cross-origin-resource-policy"], "same-origin");
			assert.equal(reply.headers["cache-control"], "no-store");
			assert.match(String(reply.headers.etag), /^"[0-9a-f]+-[0-9a-f]+"$/);
			assert.equal(reply.headers["x-frame-options"], "DENY");
		}
		const plain = await getFile(h, "plain.txt");
		assert.equal(plain.headers["content-disposition"], 'inline; filename="plain.txt"');
		const odd = await getFile(h, 'résumé "q" 100%.txt');
		assert.equal(
			odd.headers["content-disposition"],
			`inline; filename="r_sum_ _q_ 100_.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22q%22%20100%25.txt`,
		);
		const jp = await getFile(h, "日本語.png");
		assert.equal(
			jp.headers["content-disposition"],
			`inline; filename="___.png"; filename*=UTF-8''%E6%97%A5%E6%9C%AC%E8%AA%9E.png`,
		);
		const bin = await getFile(h, "blob.bin");
		assert.equal(bin.headers["content-disposition"], 'attachment; filename="blob.bin"');
	});
});

test("serve: ETag from size + mtime, If-None-Match → 304 (no body, still the security headers); a change breaks the match", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("a.txt", "one", 1_500_000);
		const first = await getFile(h, "a.txt");
		const etag = String(first.headers.etag);
		const same = await getFile(h, "a.txt", { "If-None-Match": etag });
		assert.equal(same.status, 304);
		assert.equal(same.body.length, 0);
		assert.equal(same.headers["content-security-policy"], "default-src 'none'; sandbox");
		assert.equal(same.headers["cache-control"], "no-store");
		assert.equal(same.headers.etag, etag);
		assert.equal((await getFile(h, "a.txt", { "If-None-Match": `W/${etag}` })).status, 304);
		assert.equal((await getFile(h, "a.txt", { "If-None-Match": `"zz", ${etag}` })).status, 304);
		assert.equal((await getFile(h, "a.txt", { "If-None-Match": '"other"' })).status, 200);
		ws.write("a.txt", "three", 1_500_000);
		const changedSize = await getFile(h, "a.txt", { "If-None-Match": etag });
		assert.equal(changedSize.status, 200);
		assert.notEqual(changedSize.headers.etag, etag);
		ws.write("a.txt", "three", 1_600_000);
		assert.notEqual((await getFile(h, "a.txt")).headers.etag, changedSize.headers.etag);
		// A 304 never discloses a path that is refused.
		assert.equal((await getFile(h, "../a.txt", { "If-None-Match": "*" })).status, 400);
		assert.equal((await getFile(h, "nope.txt", { "If-None-Match": "*" })).status, 404);
	});
});

test("serve: HEAD answers the headers and Content-Length with no body; POST is 405", async () => {
	await withBot(async (h) => {
		workspace(h).write("a.txt", "hello");
		const head = await fetchRaw(h, "HEAD", fileUrl("a.txt"));
		assert.equal(head.status, 200);
		assert.equal(head.body.length, 0);
		assert.equal(head.headers["content-length"], "5");
		assert.equal(head.headers["content-type"], "text/plain; charset=utf-8");
		assert.equal(head.headers["content-security-policy"], "default-src 'none'; sandbox");
		assert.equal((await fetchRaw(h, "HEAD", fileUrl("../a.txt"))).status, 400);
		assert.equal((await fetchRaw(h, "HEAD", fileUrl("nope.txt"))).status, 404);
		const post = await h.request("POST", fileUrl("a.txt"), { body: {} });
		assert.equal(post.status, 405);
	});
});

test("delete: deletes regular workspace file (root & nested), removes its pin on BotDoc, and is idempotent-safe on unpinned files", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const rootFile = ws.write("notes.md", "# Hello\n");
		const nestedFile = ws.write("reports/q4.csv", "a,b\n1,2\n");
		const keepFile = ws.write("keep.txt", "stay");

		// Pin notes.md first, then delete it — pin must be removed from BotDoc / library listing
		assert.equal(
			(
				await h.request("PUT", "/api/bots/scribe/pins", {
					body: { path: "notes.md", pinned: true },
				})
			).status,
			200,
		);
		assert.equal(
			(await listing(h)).files.find((f: { path: string }) => f.path === "notes.md")?.pinned,
			true,
		);

		const delRoot = await h.request("DELETE", fileUrl("notes.md"), { body: {} });
		assert.equal(delRoot.status, 200);
		assert.deepEqual(delRoot.json, { ok: true, path: "notes.md" });
		assert.equal(existsSync(rootFile), false);
		assert.equal(
			(await botBySlug(h.bot.harness, "scribe"))?.pins?.includes("notes.md") ?? false,
			false,
			"pin is removed from BotDoc",
		);

		// Delete unpinned nested file
		const delNested = await h.request("DELETE", fileUrl("reports/q4.csv"), { body: {} });
		assert.equal(delNested.status, 200);
		assert.deepEqual(delNested.json, { ok: true, path: "reports/q4.csv" });
		assert.equal(existsSync(nestedFile), false);
		assert.equal(existsSync(keepFile), true);
		assert.deepEqual(
			(await listing(h)).files.map((f: { path: string }) => f.path),
			["keep.txt"],
		);
	});
});

test("delete: 404 for unknown bot or missing file; 400 for missing/invalid path, '..' traversal, absolute path, and directories", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("ok.txt", "ok");
		mkdirSync(path.join(ws.root, "subdir"));
		ws.write("subdir/child.txt", "child");

		assert.equal(
			(await h.request("DELETE", fileUrl("ok.txt", "nobody"), { body: {} })).status,
			404,
		);
		assert.equal((await h.request("DELETE", fileUrl("missing.txt"), { body: {} })).status, 404);
		assert.equal(
			(await h.request("DELETE", "/api/bots/scribe/library/file", { body: {} })).status,
			400,
		);
		assert.equal(
			(await h.request("DELETE", "/api/bots/scribe/library/file?path=", { body: {} })).status,
			400,
		);

		for (const bad of [
			"..",
			"../ok.txt",
			"subdir/../ok.txt",
			"/etc/passwd",
			path.join(ws.root, "ok.txt"),
			"ok.txt\0",
			"subdir\\child.txt",
			"subdir/",
			"subdir//child.txt",
			"subdir", // directory refused with 400
		]) {
			const res = await h.request("DELETE", fileUrl(bad), { body: {} });
			assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
		}
		assert.equal(existsSync(path.join(ws.root, "subdir")), true);
		assert.equal(existsSync(path.join(ws.root, "subdir", "child.txt")), true);
		assert.equal(existsSync(path.join(ws.root, "ok.txt")), true);
	});
});

test("delete: refuses symlinks (both target symlink and symlinked parent dir), dot segments, and unauthenticated requests; ALWAYS_ATTACHMENT stays intact", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const inside = ws.write("inside.txt", "safe");
		ws.write(".env", "secret");
		ws.write("page.html", "<h1>x</h1>");
		ws.write("pic.svg", SVG);
		const outside = mkdtempSync(path.join(os.tmpdir(), "pibot-del-out-"));
		try {
			const outsideTarget = path.join(outside, "keep.txt");
			writeFileSync(outsideTarget, "do not delete");
			const targetLink = path.join(ws.root, "escape.txt");
			const aliasLink = path.join(ws.root, "alias.txt");
			const dirLink = path.join(ws.root, "outdir");
			symlinkSync(outsideTarget, targetLink);
			symlinkSync("inside.txt", aliasLink);
			symlinkSync(outside, dirLink);

			assert.equal((await h.request("DELETE", fileUrl("escape.txt"), { body: {} })).status, 400);
			assert.equal((await h.request("DELETE", fileUrl("alias.txt"), { body: {} })).status, 400);
			assert.equal(
				(await h.request("DELETE", fileUrl("outdir/keep.txt"), { body: {} })).status,
				400,
			);
			assert.equal((await h.request("DELETE", fileUrl(".env"), { body: {} })).status, 404);
			assert.equal(
				(await h.request("DELETE", fileUrl("inside.txt"), { cookie: false, body: {} })).status,
				401,
			);

			assert.equal(existsSync(outsideTarget), true, "outside target untouched");
			assert.equal(existsSync(targetLink), true, "target symlink untouched");
			assert.equal(existsSync(aliasLink), true, "alias symlink untouched");
			assert.equal(existsSync(inside), true, "inside file untouched");

			// Verify ALWAYS_ATTACHMENT still holds on .html and .svg
			for (const name of ["page.html", "pic.svg"]) {
				const served = await getFile(h, name);
				assert.equal(served.status, 200, name);
				assert.equal(served.headers["content-type"], "application/octet-stream", name);
				assert.match(String(served.headers["content-disposition"]), /^attachment; /, name);
			}
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

test("delete: refuses read-only runs/ mount and leaves any shadowed workspace/runs file untouched", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		const shadowed = ws.write("runs/job-1/report.md", "shadowed");
		const res = await h.request("DELETE", fileUrl("runs/job-1/report.md"), { body: {} });
		assert.equal(res.status, 400);
		assert.equal(existsSync(shadowed), true, "shadowed workspace/runs file must stay untouched");
	});
});
