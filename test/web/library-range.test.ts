// HTTP Range (206), single-fd media serving, inline media cap (>5 MiB), and media UI helper tests (Slice 1b).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	openLibraryFile,
	resolveContainedWorkspaceFile,
	stageContainedWorkspaceFile,
	statLibraryFile,
} from "../../src/core/library.ts";
import { libraryFileApi, parseByteRange } from "../../src/web/library-api.ts";
import { HTML_CSP } from "../../src/web/page.ts";
import { fileKind, filePreviewable, kindWord, mediaKind } from "../../web/src/library.ts";
import { type Harnessed, withServer } from "./helpers.ts";

type Raw = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function fetchRaw(
	h: Harnessed,
	method: string,
	pathname: string,
	headers: Record<string, string> = {},
): Promise<Raw> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			`${h.web.url}${pathname}`,
			{ method, headers: { Cookie: h.cookie, ...headers } },
			(res) => {
				const parts: Buffer[] = [];
				res.on("data", (part) => parts.push(part));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(parts),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function makeFakeMp4(totalBytes: number): Buffer {
	const buf = Buffer.alloc(totalBytes, 0x41);
	buf.writeUInt32BE(24, 0);
	buf.write("ftyp", 4, "latin1");
	buf.write("isom", 8, "latin1");
	buf.writeUInt32BE(0, 12);
	buf.write("isom", 16, "latin1");
	buf.write("mp41", 20, "latin1");
	return buf;
}

const fileUrl = (rel: string) => `/api/bots/scribe/library/file?path=${encodeURIComponent(rel)}`;

test("parseByteRange handles valid, suffix, open-ended, unsatisfiable, and malformed headers", () => {
	assert.deepEqual(parseByteRange(undefined, 100), { kind: "none" });
	assert.deepEqual(parseByteRange("bytes=0-1", 100), { kind: "range", start: 0, end: 1 });
	assert.deepEqual(parseByteRange("bytes=50-", 100), { kind: "range", start: 50, end: 99 });
	assert.deepEqual(parseByteRange("bytes=-10", 100), { kind: "range", start: 90, end: 99 });
	assert.deepEqual(parseByteRange("bytes=-500", 100), { kind: "range", start: 0, end: 99 });
	assert.deepEqual(parseByteRange("bytes=90-999", 100), { kind: "range", start: 90, end: 99 });
	assert.deepEqual(parseByteRange("bytes=100-105", 100), { kind: "unsatisfiable" });
	assert.deepEqual(parseByteRange("bytes=50-10", 100), { kind: "unsatisfiable" });
	assert.deepEqual(parseByteRange("bytes=-0", 100), { kind: "unsatisfiable" });
	assert.deepEqual(parseByteRange("bytes=0-0", 0), { kind: "unsatisfiable" });
	assert.deepEqual(parseByteRange("bytes=0-1, 4-5", 100), { kind: "none" });
	assert.deepEqual(parseByteRange("items=0-1", 100), { kind: "none" });
	assert.deepEqual(parseByteRange("bytes=-", 100), { kind: "none" });
});

test("library media HTTP Range streaming, >5 MiB inline, If-Range, 416, and CSP media-src", async () => {
	assert.match(HTML_CSP, /\bmedia-src 'self'(?:;|$)/);
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		const root = h.bot.workspaceFor("scribe");
		mkdirSync(root, { recursive: true });
		// 6 MiB fake MP4 (above legacy 5 MiB inline cap, below 20 MiB media cap)
		const mp4 = makeFakeMp4(6 * 1024 * 1024);
		mp4.write("TAILMARK", mp4.length - 8, "latin1");
		writeFileSync(path.join(root, "clip.mp4"), mp4);
		writeFileSync(path.join(root, "empty.txt"), Buffer.alloc(0));
		writeFileSync(path.join(root, "evil.svg"), mp4);
		mkdirSync(path.join(root, "sub"), { recursive: true });
		const outside = path.join(path.dirname(root), "secret.txt");
		writeFileSync(outside, "nope");
		symlinkSync(outside, path.join(root, "sub", "escape.txt"));

		// Safari iOS probe: bytes=0-1
		const probe = await fetchRaw(h, "GET", fileUrl("clip.mp4"), { Range: "bytes=0-1" });
		assert.equal(probe.status, 206);
		assert.equal(probe.headers["content-type"], "video/mp4");
		assert.equal(probe.headers["accept-ranges"], "bytes");
		assert.equal(probe.headers["content-range"], `bytes 0-1/${mp4.length}`);
		assert.equal(probe.headers["content-length"], "2");
		assert.match(String(probe.headers["content-disposition"]), /^inline;/);
		assert.deepEqual(probe.body, mp4.subarray(0, 2));

		const etag = String(probe.headers.etag);

		// Suffix range returns exact tail bytes
		const tail = await fetchRaw(h, "GET", fileUrl("clip.mp4"), { Range: "bytes=-8" });
		assert.equal(tail.status, 206);
		assert.equal(tail.body.toString("latin1"), "TAILMARK");

		// Matching If-Range honors range; mismatched If-Range falls back to 200 full stream
		const matched = await fetchRaw(h, "GET", fileUrl("clip.mp4"), {
			Range: "bytes=4-7",
			"If-Range": etag,
		});
		assert.equal(matched.status, 206);
		assert.equal(matched.body.toString("latin1"), "ftyp");

		const mismatched = await fetchRaw(h, "GET", fileUrl("clip.mp4"), {
			Range: "bytes=4-7",
			"If-Range": '"stale"',
		});
		assert.equal(mismatched.status, 200);
		assert.equal(mismatched.body.length, mp4.length);

		// Unsatisfiable range returns 416 with Content-Range bytes */<size>
		const bad = await fetchRaw(h, "GET", fileUrl("clip.mp4"), {
			Range: `bytes=${mp4.length}-${mp4.length + 10}`,
		});
		assert.equal(bad.status, 416);
		assert.equal(bad.headers["content-range"], `bytes */${mp4.length}`);
		assert.equal(bad.body.length, 0);

		// Multi-range ignores Range and serves 200 full content
		const multi = await fetchRaw(h, "GET", fileUrl("clip.mp4"), { Range: "bytes=0-1, 4-5" });
		assert.equal(multi.status, 200);
		assert.equal(multi.body.length, mp4.length);

		// HEAD with Range returns headers only
		const head = await fetchRaw(h, "HEAD", fileUrl("clip.mp4"), { Range: "bytes=0-15" });
		assert.equal(head.status, 206);
		assert.equal(head.headers["content-length"], "16");
		assert.equal(head.body.length, 0);

		// Empty file returns 200 normally and 416 for Range
		const emptyOk = await fetchRaw(h, "GET", fileUrl("empty.txt"));
		assert.equal(emptyOk.status, 200);
		assert.equal(emptyOk.body.length, 0);
		const emptyRange = await fetchRaw(h, "GET", fileUrl("empty.txt"), { Range: "bytes=0-0" });
		assert.equal(emptyRange.status, 416);
		assert.equal(emptyRange.headers["content-range"], "bytes */0");

		// Dangerous extension (.svg) stays forced attachment even when bytes sniff as MP4
		const svg = await fetchRaw(h, "GET", fileUrl("evil.svg"));
		assert.equal(svg.status, 200);
		assert.equal(svg.headers["content-type"], "application/octet-stream");
		assert.match(String(svg.headers["content-disposition"]), /^attachment;/);

		// Symlink escape stays 404
		const escaped = await fetchRaw(h, "GET", fileUrl("sub/escape.txt"));
		assert.equal(escaped.status, 404);
	});
});

test("mediaKind, fileKind, and kindWord separate video/audio from filePreviewable raster images", () => {
	for (const ext of ["mp4", "m4v", "mov", "webm", "ogv"]) {
		assert.equal(mediaKind(`clips/demo.${ext}`), "video", ext);
		assert.equal(fileKind(`clips/demo.${ext}`), "video", ext);
		assert.equal(kindWord(`clips/demo.${ext}`), "Video", ext);
		assert.equal(filePreviewable(`clips/demo.${ext}`), false, ext);
	}
	for (const ext of ["mp3", "m4a", "wav", "flac", "ogg", "oga", "opus"]) {
		assert.equal(mediaKind(`audio/track.${ext}`), "audio", ext);
		assert.equal(fileKind(`audio/track.${ext}`), "audio", ext);
		assert.equal(kindWord(`audio/track.${ext}`), "Audio", ext);
		assert.equal(filePreviewable(`audio/track.${ext}`), false, ext);
	}
	assert.equal(mediaKind("photo.png"), undefined);
	assert.equal(filePreviewable("photo.png"), true);
});

test("openLibraryFile: stream emits error when file shrinks concurrently after stat", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-lib-trunc-"));
	try {
		const workspace = path.join(dir, "workspace");
		const runs = path.join(dir, "runs");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(runs, { recursive: true });
		const file = path.join(workspace, "clip.bin");
		writeFileSync(file, Buffer.alloc(1024, 0x41));
		const handle = await openLibraryFile({ workspace, runs }, "clip.bin");
		truncateSync(file, 16);
		const stream = handle.createRangeStream(0, handle.size - 1);
		await assert.rejects(async () => {
			for await (const _chunk of stream) {
				// consume until truncation error
			}
		}, /file truncated while reading/);
		await handle.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("libraryFileApi: closes fd cleanly when client disconnects mid-request (no hang/leak)", async () => {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		const root = h.bot.workspaceFor("scribe");
		mkdirSync(root, { recursive: true });
		writeFileSync(path.join(root, "big.mp4"), makeFakeMp4(2 * 1024 * 1024));
		await new Promise<void>((resolve, reject) => {
			const req = http.request(
				`${h.web.url}${fileUrl("big.mp4")}`,
				{ method: "GET", headers: { Cookie: h.cookie, Range: "bytes=0-" } },
				(res) => {
					res.once("data", () => {
						req.destroy();
						resolve();
					});
					res.once("error", () => resolve());
				},
			);
			req.once("error", (err) => {
				if ((err as NodeJS.ErrnoException).code === "ECONNRESET") resolve();
				else reject(err);
			});
			req.end();
		});
		const follow = await fetchRaw(h, "HEAD", fileUrl("big.mp4"));
		assert.equal(follow.status, 200);

		// Pre-destroyed ServerResponse must return immediately without writing headers or stalling.
		let wroteHead = false;
		const req = new http.IncomingMessage(null as never);
		req.method = "GET";
		req.headers = {};
		const destroyedRes = {
			destroyed: true,
			closed: true,
			writeHead() {
				wroteHead = true;
			},
			end() {},
			once() {},
		} as unknown as http.ServerResponse;
		const url = new URL(`${h.web.url}${fileUrl("big.mp4")}`);
		assert.equal(await libraryFileApi(h.bot, "scribe", req, destroyedRes, url), undefined);
		assert.equal(wroteHead, false);
	});
});

test("openLibraryFile and stageContainedWorkspaceFile reject a FIFO immediately without hanging", {
	timeout: 3000,
}, async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pot-lib-fifo-"));
	try {
		const workspace = path.join(dir, "workspace");
		const runs = path.join(dir, "runs");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(runs, { recursive: true });
		const fifo = path.join(workspace, "trap.pipe");
		execFileSync("mkfifo", [fifo]);
		await assert.rejects(() => openLibraryFile({ workspace, runs }, "trap.pipe"), {
			problem: "not-found",
		});
		await assert.rejects(
			() => stageContainedWorkspaceFile(workspace, "trap.pipe", path.join(dir, "staged.bin")),
			{ problem: "not-found" },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("library split cap: 21 MiB MP4 streams 206, 21 MiB non-media returns 413 before 304, stat.open stays 20 MiB", async () => {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		const root = h.bot.workspaceFor("scribe");
		mkdirSync(root, { recursive: true });
		const bigMp4 = makeFakeMp4(21 * 1024 * 1024);
		const bigBin = Buffer.alloc(21 * 1024 * 1024, 0x42);
		const bigTrap = makeFakeMp4(21 * 1024 * 1024);
		const bigMkv = Buffer.alloc(21 * 1024 * 1024, 0x00);
		Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]).copy(bigMkv, 0);
		bigMkv.write("matroska", 8, "latin1");
		writeFileSync(path.join(root, "big-clip.mp4"), bigMp4);
		writeFileSync(path.join(root, "big.bin"), bigBin);
		writeFileSync(path.join(root, "big.mp4.html"), bigTrap);
		writeFileSync(path.join(root, "EVIL.MP4.HTML"), bigTrap);
		writeFileSync(path.join(root, "movie.mkv"), bigMkv);

		// Playable 21 MiB MP4 serves 206 inline.
		const range = await fetchRaw(h, "GET", fileUrl("big-clip.mp4"), { Range: "bytes=0-1" });
		assert.equal(range.status, 206);
		assert.equal(range.headers["content-type"], "video/mp4");
		assert.equal(range.headers["content-disposition"], 'inline; filename="big-clip.mp4"');

		// 21 MiB non-media, MKV, and forced-attachment names return 413 even when ETag matches.
		const binStat = await fetchRaw(h, "GET", fileUrl("big.bin"));
		assert.equal(binStat.status, 413);
		const { statSync } = await import("node:fs");
		const st = statSync(path.join(root, "big.bin"));
		const matchingEtag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
		const notModifiedTrap = await fetchRaw(h, "GET", fileUrl("big.bin"), {
			"If-None-Match": matchingEtag,
		});
		assert.equal(notModifiedTrap.status, 413);
		assert.equal((await fetchRaw(h, "GET", fileUrl("big.mp4.html"))).status, 413);
		assert.equal(
			(await fetchRaw(h, "GET", fileUrl("EVIL.MP4.HTML"), { "If-None-Match": "*" })).status,
			413,
		);
		assert.equal((await fetchRaw(h, "GET", fileUrl("movie.mkv"))).status, 413);

		// statLibraryFile admits 21 MiB MP4, rejects stat.open() > 20 MiB, and browser helpers stay 20 MiB.
		const roots = h.bot.libraryRootsFor("scribe");
		const mp4Stat = await statLibraryFile(roots, "big-clip.mp4");
		assert.equal(mp4Stat.size, bigMp4.length);
		await assert.rejects(() => mp4Stat.open(), { problem: "too-large" });
		await assert.rejects(() => statLibraryFile(roots, "big.bin"), { problem: "too-large" });
		await assert.rejects(() => resolveContainedWorkspaceFile(root, "big-clip.mp4"), {
			problem: "too-large",
		});
		await assert.rejects(
			() => stageContainedWorkspaceFile(root, "big-clip.mp4", path.join(root, "copy.mp4")),
			{ problem: "too-large" },
		);
	});
});
