// Avatar upload (info pane slice 5a, docs/info-pane-plan.md): PUT/GET /api/bots/:slug/avatar behind the real HTTP
// server: validation statuses, storage outside the VM's workspace, serving headers, PATCH and delete clearing it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { AVATAR_MAX_BYTES } from "../../src/core/avatar-image.ts";
import { botBySlug, setBotAvatarImage } from "../../src/core/bots.ts";
import {
	GIF,
	JPEG,
	png,
	SVG,
	webpExtended,
	webpLossless,
	webpLossy,
} from "../helpers/avatar-images.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { type Harnessed, tempDir, withServer } from "./helpers.ts";

type Raw = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/** A request with a binary body (the shared helper sends text only). `chunks` = chunked, no Content-Length. */
function send(
	h: Harnessed,
	method: string,
	pathname: string,
	options: {
		body?: Buffer;
		chunks?: Buffer[];
		/** Announce this Content-Length but send only `body`'s first bytes (and never finish): the server must refuse on the header alone. */
		declare?: number;
		type?: string;
		cookie?: boolean;
		origin?: string | null;
		headers?: Record<string, string>;
	} = {},
): Promise<Raw> {
	const headers: Record<string, string> = { ...options.headers };
	if (options.cookie !== false) headers.Cookie = h.cookie;
	if (options.origin !== null) headers.Origin = options.origin ?? h.origin;
	if (options.type) headers["Content-Type"] = options.type;
	if (options.body) headers["Content-Length"] = String(options.declare ?? options.body.length);
	if (options.chunks) headers["Transfer-Encoding"] = "chunked";
	return new Promise((resolve, reject) => {
		const req = http.request(`${h.web.url}${pathname}`, { method, headers }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (part) => parts.push(part));
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) });
				req.destroy();
			});
		});
		// A refusal (413) closes the connection before the whole body went out: the client's write may fail with EPIPE
		// after the reply is already on its way, so an error only counts when no reply arrives.
		req.on("error", (error) => {
			setTimeout(() => reject(error), 1000).unref();
		});
		for (const chunk of options.chunks ?? []) req.write(chunk);
		if (options.declare === undefined) req.end(options.body);
		else req.write(options.body ?? "");
	});
}

const put = (h: Harnessed, slug: string, body: Buffer, type: string | undefined, rest = {}) =>
	send(h, "PUT", `/api/bots/${slug}/avatar`, { body, type, ...rest });

const json = (reply: Raw) => JSON.parse(reply.body.toString("utf8"));
const versionOf = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("base64url").slice(0, 16);
const avatarFile = (h: Harnessed, slug: string) => path.join(h.dataDir, "avatars", `${slug}.img`);

async function withBot(run: (h: Harnessed) => Promise<void>): Promise<void> {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		await run(h);
	});
}

test("PUT stores a PNG and a WebP: 200 with the same bot entry as PATCH, a new version on replace, listed in GET /api/bots", async () => {
	await withBot(async (h) => {
		assert.equal("avatarImage" in (await h.get("/api/bots")).json.bots[1], false, "none yet");
		const first = png(64, 64, 10);
		const reply = await put(h, "scribe", first, "image/png");
		assert.equal(reply.status, 200);
		const bot = json(reply).bot;
		assert.equal(bot.avatarImage, versionOf(first));
		assert.match(bot.avatarImage, /^[A-Za-z0-9_-]{16}$/);
		assert.equal(bot.slug, "scribe");
		assert.ok("hosts" in bot && "busy" in bot, "the PATCH bot entry shape");
		const patched = await h.request("PATCH", "/api/bots/scribe", { body: { pinned: false } });
		assert.deepEqual(Object.keys(bot).sort(), Object.keys(patched.json.bot).sort());
		const listed = (await h.get("/api/bots")).json.bots.find(
			(entry: { slug: string }) => entry.slug === "scribe",
		);
		assert.equal(listed.avatarImage, bot.avatarImage);
		assert.deepEqual(readFileSync(avatarFile(h, "scribe")), first);

		for (const [bytes, type] of [
			[webpLossy(32, 32, 4), "image/webp"],
			[webpLossless(32, 32), "image/webp; charset=binary"],
			[webpExtended(32, 32, 0x10), "IMAGE/WEBP"],
			[png(65, 65), "image/png"],
		] as const) {
			const again = await put(h, "scribe", bytes, type);
			assert.equal(again.status, 200, type);
			assert.equal(json(again).bot.avatarImage, versionOf(bytes));
			assert.notEqual(json(again).bot.avatarImage, bot.avatarImage);
			assert.deepEqual(readFileSync(avatarFile(h, "scribe")), bytes, "replaced");
		}
		assert.deepEqual(
			readdirSync(path.dirname(avatarFile(h, "scribe"))),
			["scribe.img"],
			"no temp file left",
		);
	});
});

test("the picture lives in <dataDir>/avatars (0700 folder, 0600 file), never under workspace/ (it is mounted into the VM)", async () => {
	await withBot(async (h) => {
		assert.equal((await put(h, "scribe", png(8, 8), "image/png")).status, 200);
		assert.equal(statSync(path.dirname(avatarFile(h, "scribe"))).mode & 0o777, 0o700);
		assert.equal(statSync(avatarFile(h, "scribe")).mode & 0o777, 0o600);
		const workspace = path.join(h.dataDir, "workspace");
		const inside = (dir: string): string[] =>
			existsSync(dir)
				? readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
						entry.isDirectory() ? inside(path.join(dir, entry.name)) : [entry.name],
					)
				: [];
		assert.deepEqual(inside(workspace), [], "nothing under workspace/");
	});
});

test("PUT refuses with 415: SVG, GIF, JPEG, a type that is not the bytes, a JSON or missing Content-Type, an animated WebP, plain text", async () => {
	await withBot(async (h) => {
		const cases: [string, Buffer, string | undefined][] = [
			["svg as png", SVG, "image/png"],
			["svg", SVG, "image/svg+xml"],
			["gif", GIF, "image/gif"],
			["gif as png", GIF, "image/png"],
			["jpeg", JPEG, "image/jpeg"],
			["jpeg as webp", JPEG, "image/webp"],
			["png declared webp", png(8, 8), "image/webp"],
			["webp declared png", webpLossy(8, 8), "image/png"],
			["json", Buffer.from('{"a":1}'), "application/json"],
			["json type, png bytes", png(8, 8), "application/json"],
			["no type", png(8, 8), undefined],
			["animated webp", webpExtended(8, 8, 0x02), "image/webp"],
			["text", Buffer.from("hello"), "image/png"],
		];
		for (const [label, bytes, type] of cases) {
			const reply = await put(h, "scribe", bytes, type);
			assert.equal(reply.status, 415, `${label}: ${reply.body.toString()}`);
			assert.ok(json(reply).error);
		}
		assert.equal(existsSync(avatarFile(h, "scribe")), false, "nothing stored");
		assert.equal((await botBySlug(h.bot.harness, "scribe"))?.avatarImage, undefined);
	});
});

test("PUT refuses with 413 over 512 KiB, declared by Content-Length and streamed without one; exactly 512 KiB passes", async () => {
	await withBot(async (h) => {
		const header = png(8, 8).length;
		const over = png(8, 8, AVATAR_MAX_BYTES - header + 1);
		assert.equal(over.length, AVATAR_MAX_BYTES + 1);
		// Declared: the header alone is enough, the body is never read (only 16 bytes are sent).
		const declared = await send(h, "PUT", "/api/bots/scribe/avatar", {
			body: over.subarray(0, 16),
			declare: over.length,
			type: "image/png",
		});
		assert.equal(declared.status, 413);
		// Streamed (no Content-Length): refused as soon as the running total passes the cap.
		const streamed = await send(h, "PUT", "/api/bots/scribe/avatar", {
			chunks: [over.subarray(0, AVATAR_MAX_BYTES), over.subarray(AVATAR_MAX_BYTES)],
			type: "image/png",
		});
		assert.equal(streamed.status, 413);
		assert.equal(existsSync(avatarFile(h, "scribe")), false);
		const exact = png(8, 8, AVATAR_MAX_BYTES - header);
		assert.equal((await put(h, "scribe", exact, "image/png")).status, 200);
	});
});

test("PUT refuses with 400 a side over 512 px or 0, and a corrupt header", async () => {
	await withBot(async (h) => {
		const damaged = png(8, 8);
		damaged.writeUInt32BE(5, 8); // IHDR length
		const cases: [string, Buffer, string][] = [
			["png 513 wide", png(513, 8), "image/png"],
			["png 513 high", png(8, 513), "image/png"],
			["png 0", png(0, 8), "image/png"],
			["webp 4000", webpLossy(4000, 8), "image/webp"],
			["webp lossless 513", webpLossless(513, 513), "image/webp"],
			["webp ext 1024", webpExtended(1024, 1024), "image/webp"],
			["png cut short", png(8, 8).subarray(0, 22), "image/png"],
			["damaged ihdr", damaged, "image/png"],
			["webp cut short", webpLossy(8, 8).subarray(0, 22), "image/webp"],
		];
		for (const [label, bytes, type] of cases) {
			const reply = await put(h, "scribe", bytes, type);
			assert.equal(reply.status, 400, `${label}: ${reply.body.toString()}`);
		}
		assert.equal(existsSync(avatarFile(h, "scribe")), false);
	});
});

test("PUT is guarded like every mutation: 403 without or with a foreign Origin, 401 without the session, 404 unknown bot", async () => {
	await withBot(async (h) => {
		const body = png(8, 8);
		assert.equal((await put(h, "scribe", body, "image/png", { origin: null })).status, 403);
		assert.equal(
			(await put(h, "scribe", body, "image/png", { origin: "http://evil.example" })).status,
			403,
		);
		assert.equal(
			(await put(h, "scribe", body, "image/png", { headers: { "Sec-Fetch-Site": "cross-site" } }))
				.status,
			403,
		);
		assert.equal((await put(h, "scribe", body, "image/png", { cookie: false })).status, 401);
		assert.equal((await put(h, "ghost", body, "image/png")).status, 404);
		assert.equal((await put(h, "Bad..Slug", body, "image/png")).status, 404);
		assert.equal(existsSync(path.join(h.dataDir, "avatars")), false, "nothing was written");
	});
});

test("GET serves the stored picture only while the registry has it: 404 without an image and for a leftover file", async () => {
	await withBot(async (h) => {
		assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);
		// A file nobody committed (a crash, a restored backup) is never served.
		mkdirSync(path.dirname(avatarFile(h, "scribe")), { recursive: true });
		writeFileSync(avatarFile(h, "scribe"), png(8, 8));
		assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);
		assert.equal((await send(h, "GET", "/api/bots/ghost/avatar")).status, 404);
		// Committed, then the file replaced behind the registry's back: the version no longer matches.
		assert.equal((await put(h, "scribe", png(9, 9), "image/png")).status, 200);
		writeFileSync(avatarFile(h, "scribe"), png(10, 10));
		assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);
	});
});

test("GET headers: the type comes from the bytes, CSP sandbox, nosniff, ETag = version, immutable only for the matching ?v=, HEAD has no body, 304 on If-None-Match", async () => {
	await withBot(async (h) => {
		const bytes = webpLossy(20, 20, 30);
		const version = json(await put(h, "scribe", bytes, "image/webp")).bot.avatarImage;
		const hit = await send(h, "GET", `/api/bots/scribe/avatar?v=${version}`);
		assert.equal(hit.status, 200);
		assert.deepEqual(hit.body, bytes);
		assert.equal(hit.headers["content-type"], "image/webp");
		assert.equal(hit.headers["content-length"], String(bytes.length));
		assert.equal(hit.headers["content-security-policy"], "default-src 'none'; sandbox");
		assert.equal(hit.headers["x-content-type-options"], "nosniff");
		assert.equal(hit.headers["referrer-policy"], "no-referrer");
		assert.equal(hit.headers["x-frame-options"], "DENY");
		assert.equal(hit.headers["cross-origin-resource-policy"], "same-origin");
		assert.equal(hit.headers.etag, `"${version}"`);
		assert.equal(hit.headers["cache-control"], "private, max-age=31536000, immutable");

		for (const query of ["", "?v=other", "?v="]) {
			const miss = await send(h, "GET", `/api/bots/scribe/avatar${query}`);
			assert.equal(miss.status, 200, query);
			assert.equal(miss.headers["cache-control"], "private, no-cache", query);
			assert.equal(miss.headers.etag, `"${version}"`);
			assert.deepEqual(miss.body, bytes);
		}

		const head = await send(h, "HEAD", `/api/bots/scribe/avatar?v=${version}`);
		assert.equal(head.status, 200);
		assert.equal(head.body.length, 0);
		assert.equal(head.headers["content-type"], "image/webp");
		assert.equal(head.headers["content-length"], String(bytes.length));
		assert.equal(head.headers["cache-control"], "private, max-age=31536000, immutable");

		const same = await send(h, "GET", "/api/bots/scribe/avatar", {
			headers: { "If-None-Match": `"${version}"` },
		});
		assert.equal(same.status, 304);
		assert.equal(same.body.length, 0);

		// A PNG is served as PNG.
		await put(h, "scribe", png(8, 8), "image/png");
		assert.equal(
			(await send(h, "GET", "/api/bots/scribe/avatar")).headers["content-type"],
			"image/png",
		);

		assert.equal(
			(await send(h, "GET", `/api/bots/scribe/avatar?v=${version}`, { cookie: false })).status,
			401,
		);
		assert.equal((await send(h, "HEAD", "/api/bots/scribe/avatar", { cookie: false })).status, 401);
	});
});

test("PATCH avatar (a pick or null) clears the picture: the version, the file and the GET", async () => {
	await withBot(async (h) => {
		for (const avatar of [{ shape: "heart", color: 3 }, null]) {
			assert.equal((await put(h, "scribe", png(8, 8), "image/png")).status, 200);
			assert.ok(existsSync(avatarFile(h, "scribe")));
			const patched = await h.request("PATCH", "/api/bots/scribe", { body: { avatar } });
			assert.equal(patched.status, 200);
			assert.equal("avatarImage" in patched.json.bot, false);
			assert.deepEqual(patched.json.bot.avatar, avatar ?? undefined);
			assert.equal(existsSync(avatarFile(h, "scribe")), false, "file removed");
			assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);
			const listed = (await h.get("/api/bots")).json.bots.find(
				(entry: { slug: string }) => entry.slug === "scribe",
			);
			assert.equal("avatarImage" in listed, false);
		}
		// Other changes leave the picture alone.
		await put(h, "scribe", png(8, 8), "image/png");
		const renamed = await h.request("PATCH", "/api/bots/scribe", { body: { name: "Quill" } });
		assert.ok(renamed.json.bot.avatarImage);
		assert.ok(existsSync(avatarFile(h, "scribe")));
	});
});

test("deleting a bot clears its avatar and picture, moves the file to the trash, and a bot re-created under the slug starts clean", async () => {
	await withServer(async (h) => {
		const made = await h.post("/api/bots", {
			slug: "scribe",
			role: "Scribe.",
			avatar: { shape: "heart", color: 3 },
		});
		assert.deepEqual(made.json.bot.avatar, { shape: "heart", color: 3 });
		const bytes = png(8, 8, 5);
		assert.equal((await put(h, "scribe", bytes, "image/png")).status, 200);
		// (A picture upload keeps the chosen pick in the record until a PATCH replaces it.)
		const deleted = await h.request("DELETE", "/api/bots/scribe");
		assert.equal(deleted.status, 200);
		assert.equal(existsSync(avatarFile(h, "scribe")), false);
		const trash = path.join(deleted.json.trash, "avatar.img");
		assert.deepEqual(readFileSync(trash), bytes, "the picture is in the trash, not deleted");
		assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);

		const again = await h.post("/api/bots", { slug: "scribe", role: "Scribe again." });
		assert.equal(again.status, 201, JSON.stringify(again.json));
		assert.equal("avatar" in again.json.bot, false, "no inherited avatar");
		assert.equal("avatarImage" in again.json.bot, false, "no inherited picture");
		const listed = (await h.get("/api/bots")).json.bots.find(
			(entry: { slug: string }) => entry.slug === "scribe",
		);
		assert.equal("avatar" in listed || "avatarImage" in listed, false);
		assert.equal((await send(h, "GET", "/api/bots/scribe/avatar")).status, 404);
		const record = await botBySlug(h.bot.harness, "scribe");
		assert.equal(record?.avatar, undefined);
		assert.equal(record?.avatarImage, undefined);
	});
});

test("the picture survives a restart; a bot saved without the field loads without it; setBotAvatarImage is the core entry", async () => {
	const dataDir = tempDir();
	let version: string;
	{
		const bot = await openFauxBot(dataDir);
		try {
			const { createBot } = await import("../../src/core/bots.ts");
			await createBot(bot.harness, { slug: "scribe", role: "Scribe." });
			await createBot(bot.harness, { slug: "plain", role: "Plain." });
			assert.equal((await botBySlug(bot.harness, "scribe"))?.avatarImage, undefined);
			const stored = await setBotAvatarImage(bot, "scribe", png(8, 8), "image/png");
			version = stored.avatarImage as string;
			await assert.rejects(setBotAvatarImage(bot, "ghost", png(8, 8)), /unknown bot "ghost"/);
			await assert.rejects(setBotAvatarImage(bot, "../etc", png(8, 8)), /unknown bot/);
			await assert.rejects(
				setBotAvatarImage(bot, "scribe", png(8, 8), "image/webp"),
				/not the type/,
			);
		} finally {
			await bot.close();
		}
	}
	const reopened = await openFauxBot(dataDir);
	try {
		assert.equal((await botBySlug(reopened.harness, "scribe"))?.avatarImage, version);
		const plain = await botBySlug(reopened.harness, "plain");
		assert.ok(plain);
		assert.equal("avatarImage" in plain, false, "an older record has no such field");
	} finally {
		await reopened.close();
	}
});
