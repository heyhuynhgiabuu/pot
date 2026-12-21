// Attach files, server half (attach-files slice 7a, docs/attach-files-plan.md): POST /api/bots/:slug/uploads behind the
// real HTTP server (sanitized name, symlink-safe write into the workspace, 20 MiB), the `attachments` field of
// POST /messages and /steer (validation against the server's own stat, storage, DTO) and the line the bot reads.
import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { botBySlug } from "../../src/core/bots.ts";
import { messageText } from "../../src/core/text.ts";
import {
	sanitizeUploadName,
	saveUpload,
	saveUploadStream,
	UPLOAD_MAX_BYTES,
	UPLOAD_MEDIA_MAX_BYTES,
	UploadError,
} from "../../src/core/uploads.ts";
import { describeAttachments, formatSize, USER_ENTRY_KIND } from "../../src/core/user-input.ts";
import {
	prepareRunFolder,
	runDirectory,
	runStorage,
	sealRunFolder,
} from "../../src/sandbox/run-folders.ts";
import { type Harnessed, tempDir, withServer } from "./helpers.ts";

const ctx = BACKGROUND_CONTEXT;

type Raw = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/** A request with a binary body (the shared helper sends JSON only). */
function send(
	h: Harnessed,
	method: string,
	pathname: string,
	options: {
		body?: Buffer;
		/** Announce this Content-Length but send only `body`'s bytes (and never finish): the server must refuse on the header alone. */
		declare?: number;
		contentType?: string;
		cookie?: boolean;
		origin?: string | null;
	} = {},
): Promise<Raw> {
	const headers: Record<string, string> = {};
	if (options.cookie !== false) headers.Cookie = h.cookie;
	if (options.origin !== null) headers.Origin = options.origin ?? h.origin;
	if (options.contentType !== undefined) headers["Content-Type"] = options.contentType;
	if (options.body) headers["Content-Length"] = String(options.declare ?? options.body.length);
	return new Promise((resolve, reject) => {
		const req = http.request(`${h.web.url}${pathname}`, { method, headers }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (part) => parts.push(part));
			res.on("end", () => {
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) });
				req.destroy();
			});
		});
		// A refusal (413) closes the connection before the whole body went out: a write may fail with EPIPE after the
		// reply is already on its way, so an error only counts when no reply arrives.
		req.on("error", (error) => {
			setTimeout(() => reject(error), 1000).unref();
		});
		if (options.declare === undefined) req.end(options.body);
		else req.write(options.body ?? "");
	});
}

/**
 * A chunked POST over a raw socket: the status of the reply, whatever happens to the writes afterwards (a 413 closes
 * the connection mid-body). Resolves on close with the first status line seen; rejects when none arrived.
 */
function rawChunkedStatus(h: Harnessed, pathname: string, chunks: Buffer[]): Promise<number> {
	const url = new URL(h.web.url);
	return new Promise((resolve, reject) => {
		const socket = net.connect(Number(url.port), url.hostname);
		let text = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			const match = /^HTTP\/1\.1 (\d{3})/.exec(text);
			if (match) resolve(Number(match[1]));
			else reject(new Error(`no HTTP reply: ${JSON.stringify(text.slice(0, 200))}`));
		};
		socket.on("connect", () => {
			socket.write(
				`POST ${pathname} HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${h.cookie}\r\nOrigin: ${h.origin}\r\n` +
					"Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
			);
			for (const chunk of chunks) {
				socket.write(`${chunk.length.toString(16)}\r\n`);
				socket.write(chunk);
				socket.write("\r\n");
			}
			socket.write("0\r\n\r\n");
		});
		socket.on("data", (data) => {
			text += data.toString("latin1");
		});
		socket.on("end", finish);
		socket.on("close", finish);
		// The server hangs up mid-body: the reply (if any) is already in `text`.
		socket.on("error", () => finish());
	});
}

const uploadUrl = (name: string, slug = "scribe") =>
	`/api/bots/${slug}/uploads?name=${encodeURIComponent(name)}`;
const upload = (h: Harnessed, name: string, body: Buffer, slug = "scribe") =>
	send(h, "POST", uploadUrl(name, slug), { body });
const json = (reply: Raw) => JSON.parse(reply.body.toString("utf8"));

async function withBot(run: (h: Harnessed) => Promise<void>): Promise<void> {
	await withServer(async (h) => {
		assert.equal((await h.post("/api/bots", { slug: "scribe", role: "Scribe." })).status, 201);
		await run(h);
	});
}

/** The scribe bot's workspace, created on demand. */
function workspace(h: Harnessed): string {
	const root = h.bot.workspaceFor("scribe");
	mkdirSync(root, { recursive: true });
	return root;
}

/** The stored user entries of the scribe bot (`pibot.user`), oldest first, with their model-facing content. */
async function storedInputs(
	h: Harnessed,
): Promise<{ data: Record<string, unknown>; content: string }[]> {
	const record = await botBySlug(h.bot.harness, "scribe");
	assert.ok(record, "the scribe bot exists");
	const conversation = await h.bot.harness.conversation(record.conversationId, ctx);
	assert.ok(conversation, "the scribe conversation exists");
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 500, undefined),
		ctx,
	);
	return [...page.items]
		.filter((entry) => entry.kind === USER_ENTRY_KIND)
		.map((entry) => ({
			data: (entry.data ?? {}) as Record<string, unknown>,
			content: messageText(entry.model?.[0]),
		}));
}

test("sanitizeUploadName: basename, NFC, control characters, leading dots, byte cap, fallback", () => {
	assert.equal(sanitizeUploadName("Báo cáo quý 3.pdf"), "Báo cáo quý 3.pdf", "Unicode is kept");
	assert.equal(sanitizeUploadName("ba\u0301o.pdf"), "báo.pdf", "NFC");
	assert.equal(sanitizeUploadName("../../etc/passwd"), "passwd", "the basename only");
	assert.equal(sanitizeUploadName("..\\..\\evil.txt"), "evil.txt", "a backslash separates too");
	assert.equal(
		sanitizeUploadName("a/b:c*d?.txt"),
		"bc*d?.txt",
		"a slash segment wins, ':' is dropped",
	);
	assert.equal(
		sanitizeUploadName("re\u0000port\u001b.txt"),
		"report.txt",
		"control characters dropped",
	);
	assert.match(sanitizeUploadName("evil\u202Efdp.exe"), /^evilfdp\.exe$/, "bidi override stripped");
	assert.equal(sanitizeUploadName("a\u200Bb\uFEFFc.txt"), "abc.txt", "zero-width and BOM stripped");
	assert.equal(sanitizeUploadName("a\u2028b.txt"), "ab.txt", "line separator stripped");
	assert.equal(
		sanitizeUploadName("x\uD83D.txt"),
		"x\uFFFD.txt",
		"a lone surrogate becomes U+FFFD, as written to disk",
	);
	assert.equal(sanitizeUploadName("...hidden.png"), "hidden.png", "leading dots stripped");
	assert.equal(sanitizeUploadName("  spaced.txt  "), "spaced.txt");
	assert.equal(sanitizeUploadName(""), "file");
	assert.equal(sanitizeUploadName("..."), "file");
	assert.equal(sanitizeUploadName("   "), "file");
	assert.equal(sanitizeUploadName("/"), "file");
	// The cap keeps the extension and never splits a character.
	const long = sanitizeUploadName(`${"a".repeat(300)}.pdf`);
	assert.ok(Buffer.byteLength(long) <= 120 && long.endsWith(".pdf"), long);
	const vietnamese = sanitizeUploadName(`${"ế".repeat(100)}.txt`);
	assert.ok(Buffer.byteLength(vietnamese) <= 120, `${Buffer.byteLength(vietnamese)} bytes`);
	assert.ok(vietnamese.endsWith(".txt"), vietnamese);
	assert.equal(vietnamese, `${"ế".repeat(38)}.txt`, "38 × 3 bytes + '.txt'");
});

test("formatSize: the client's 1024-based formatting", () => {
	assert.equal(formatSize(0), "0 B");
	assert.equal(formatSize(512), "512 B");
	assert.equal(formatSize(1024), "1 KB");
	assert.equal(formatSize(1536), "1.5 KB");
	assert.equal(formatSize(12 * 1024), "12 KB");
	assert.equal(formatSize(Math.round(3.4 * 1024 * 1024)), "3.4 MB");
	assert.equal(formatSize(-1), "");
});

test("describeAttachments: one line per file, after the stamp", () => {
	assert.deepEqual(
		describeAttachments([{ path: "uploads/x-report.pdf", name: "x-report.pdf", size: 1300000 }]),
		["[Attached (in your workspace): uploads/x-report.pdf (1.2 MB)]"],
	);
	assert.deepEqual(describeAttachments([]), []);
});

test("uploads: a sanitized name, honest path and size, the bytes on disk, listed by the Library", async () => {
	await withBot(async (h) => {
		assert.equal(
			existsSync(h.bot.workspaceFor("scribe")),
			false,
			"the workspace does not exist yet",
		);
		const body = Buffer.from("hello upload\n");
		const reply = await upload(h, "../../.Báo cáo quý 3:v1?.pdf", body);
		assert.equal(reply.status, 201, reply.body.toString("utf8"));
		const saved = json(reply);
		assert.equal(saved.size, body.length);
		assert.match(saved.path, /^uploads\/\d{8}-\d{6}-[0-9a-f]{4}-Báo cáo quý 3v1\?\.pdf$/);
		assert.equal(saved.name, saved.path.split("/").pop(), "name = the stored file name");
		assert.ok(!saved.path.startsWith("/"), "workspace-relative");
		assert.ok(!saved.path.includes("\\"), '"/"-separated');

		const onDisk = path.join(h.bot.workspaceFor("scribe"), ...saved.path.split("/"));
		assert.ok(existsSync(onDisk), "written into the workspace");
		assert.deepEqual(readFileSync(onDisk), body);
		assert.equal(statSync(onDisk).size, body.length, "size is the server's own");

		// The Library lists it (the same folder the bot reads at /workspace).
		const listing = (await h.get("/api/bots/scribe/library")).json;
		assert.deepEqual(
			listing.files.map((file: { path: string; size: number }) => [file.path, file.size]),
			[[saved.path, body.length]],
		);
	});
});

test("uploads: an existing file name is retried with a new random part", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-uploads-"));
	try {
		mkdirSync(path.join(root, "uploads"));
		const stamp = 0; // 1970-01-01 00:00:00 UTC
		const first = await saveUpload(root, "a.txt", Buffer.from("one"), {
			now: () => stamp,
			rand: () => "aaaa",
		});
		assert.equal(first.path, "uploads/19700101-000000-aaaa-a.txt");
		// "aaaa" is taken: the next candidate wins.
		const parts = ["aaaa", "bbbb"];
		const second = await saveUpload(root, "a.txt", Buffer.from("two"), {
			now: () => stamp,
			rand: () => parts.shift() ?? "cccc",
		});
		assert.equal(second.path, "uploads/19700101-000000-bbbb-a.txt");
		assert.deepEqual(readFileSync(path.join(root, first.path), "utf8"), "one");
		assert.deepEqual(readFileSync(path.join(root, second.path), "utf8"), "two");
		assert.equal(readdirSync(path.join(root, "uploads")).length, 2);
		// Every try collides: a clear failure, nothing overwritten.
		await assert.rejects(
			saveUpload(root, "a.txt", Buffer.from("three"), { now: () => stamp, rand: () => "aaaa" }),
			(error: unknown) => error instanceof UploadError && error.problem === "busy",
		);
		assert.equal(readFileSync(path.join(root, first.path), "utf8"), "one");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("uploads: 20 MiB is the limit (413 from the declared length and from the running total)", async () => {
	await withBot(async (h) => {
		// Exactly the limit is accepted.
		const exact = await upload(h, "big.bin", Buffer.alloc(UPLOAD_MAX_BYTES));
		assert.equal(exact.status, 201, exact.body.toString("utf8"));
		assert.equal(json(exact).size, UPLOAD_MAX_BYTES);

		// A declared length over the limit is refused before the body arrives.
		const declared = await send(h, "POST", uploadUrl("big.bin"), {
			body: Buffer.from("x"),
			declare: UPLOAD_MAX_BYTES + 1,
		});
		assert.equal(declared.status, 413);

		// Chunked (no length): refused as soon as the running total passes the cap. Over a raw socket, because the
		// refusal closes the connection while the body is still going out (an http.ClientRequest then reports EPIPE
		// instead of the reply).
		const megabyte = Buffer.alloc(1024 * 1024);
		const status = await rawChunkedStatus(h, uploadUrl("big.bin"), [
			...Array.from({ length: 20 }, () => megabyte),
			Buffer.from("x"),
		]);
		assert.equal(status, 413);

		// Only the accepted one landed.
		const uploads = readdirSync(path.join(h.bot.workspaceFor("scribe"), "uploads"));
		assert.equal(uploads.length, 1, uploads.join(", "));
	});
});

test("uploads: no session 401, unknown bot 404, a foreign Origin 403", async () => {
	await withBot(async (h) => {
		const anonymous = await send(h, "POST", uploadUrl("a.txt"), {
			body: Buffer.from("x"),
			cookie: false,
		});
		assert.equal(anonymous.status, 401);
		const unknown = await upload(h, "a.txt", Buffer.from("x"), "ghost");
		assert.equal(unknown.status, 404);
		const foreign = await send(h, "POST", uploadUrl("a.txt"), {
			body: Buffer.from("x"),
			origin: "http://evil.example",
		});
		assert.equal(foreign.status, 403);
		assert.equal(existsSync(path.join(h.bot.workspaceFor("scribe"), "uploads")), false);
	});
});

test("uploads: an uploads/ symlink out of the workspace is refused and nothing is written outside", async () => {
	await withBot(async (h) => {
		const root = workspace(h);
		const outside = tempDir();
		try {
			symlinkSync(outside, path.join(root, "uploads"));
			const before = statSync(outside).mtimeMs;
			const reply = await upload(h, "escape.txt", Buffer.from("nope"));
			assert.equal(reply.status, 409, reply.body.toString("utf8"));
			assert.equal(reply.headers.connection, "close");
			assert.deepEqual(readdirSync(outside), [], "nothing written outside the workspace");
			// Not even a file created and removed: the folder was never touched (a write there would bump its mtime).
			assert.equal(statSync(outside).mtimeMs, before, "the outside folder was never written to");
			assert.ok(!existsSync(path.join(root, "uploads", "escape.txt")));
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

test("uploads: uploads/ swapped for a symlink while the file is open is refused and cleaned up", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-uploads-"));
	const outside = mkdtempSync(path.join(os.tmpdir(), "pibot-outside-"));
	try {
		mkdirSync(path.join(root, "uploads"));
		await assert.rejects(
			saveUpload(root, "swap.txt", Buffer.from("bytes"), {
				afterOpen: async (full) => {
					// The bot moves the folder away and puts a symlink in its place, after the open.
					rmSync(path.join(root, "uploads"), { recursive: true, force: true });
					symlinkSync(outside, path.join(root, "uploads"));
					assert.ok(existsSync(full), "the file was written before the swap");
				},
			}),
			(error: unknown) => error instanceof UploadError && error.problem === "refused",
		);
		assert.deepEqual(readdirSync(outside), [], "nothing outside the workspace");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});

test("uploads: a file swapped for another after the write is refused (dev/ino)", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pibot-uploads-"));
	try {
		mkdirSync(path.join(root, "uploads"));
		await assert.rejects(
			saveUpload(root, "swapped.txt", Buffer.from("ours"), {
				afterOpen: async (full) => {
					// The bot replaces the file we wrote with another one at the same path (the folder stays real).
					const decoy = path.join(root, "decoy");
					writeFileSync(decoy, "theirs");
					renameSync(decoy, full);
				},
			}),
			(error: unknown) => error instanceof UploadError && error.problem === "refused",
		);
		// The decoy is not ours: it is left where the bot put it, untouched.
		const left = readdirSync(path.join(root, "uploads"));
		assert.deepEqual(left, [left[0] as string]);
		assert.equal(readFileSync(path.join(root, "uploads", left[0] as string), "utf8"), "theirs");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("messages: attachments are stored from the server's stat and reach the DTO and the model", async () => {
	await withBot(async (h) => {
		const body = Buffer.from("a".repeat(1300));
		const saved = json(await upload(h, "report.pdf", body));
		// A client that lies about the name and the size gains nothing: both come from the server's stat.
		const reply = await h.post("/api/bots/scribe/messages", {
			text: "",
			requestId: "att-1",
			attachments: [saved.path],
		});
		assert.equal(reply.status, 202, reply.text);

		const [stored] = await storedInputs(h);
		assert.ok(stored, "the message was stored");
		assert.deepEqual(stored.data.attachments, [
			{ path: saved.path, name: saved.name, size: body.length },
		]);
		assert.equal(stored.data.text, "", "empty text with a file is fine");
		const [stamp, line, text] = stored.content.split("\n");
		assert.match(stamp as string, /^\[Now: /);
		assert.equal(line, `[Attached (in your workspace): ${saved.path} (1.3 KB)]`);
		assert.equal(text, "", "the (empty) text follows the attachment lines");

		const entries = (await h.get("/api/bots/scribe/messages")).json.entries;
		const user = entries.filter((entry: { kind: string }) => entry.kind === "user");
		assert.equal(user.length, 1);
		assert.equal(user[0].text, "");
		assert.deepEqual(user[0].attachments, [
			{ path: saved.path, name: saved.name, size: body.length },
		]);
	});
});

test("messages: a message without attachments is unchanged (no field, no line)", async () => {
	await withBot(async (h) => {
		assert.equal(
			(await h.post("/api/bots/scribe/messages", { text: "plain", requestId: "plain-1" })).status,
			202,
		);
		const [stored] = await storedInputs(h);
		assert.ok(stored);
		assert.equal("attachments" in stored.data, false, "nothing added to the stored data");
		const lines = stored.content.split("\n");
		assert.equal(lines.length, 2, stored.content);
		assert.match(lines[0] as string, /^\[Now: /);
		assert.equal(lines[1], "plain");
		assert.ok(!stored.content.includes("[Attached"));
		const entries = (await h.get("/api/bots/scribe/messages")).json.entries;
		const user = entries.filter((entry: { kind: string }) => entry.kind === "user");
		assert.equal("attachments" in user[0], false, "the DTO carries no empty field");
	});
});

test("messages: attachment validation — over 5, a fake path, a directory, empty text alone; any workspace file attaches", async () => {
	await withBot(async (h) => {
		const root = workspace(h);
		const saved = json(await upload(h, "one.txt", Buffer.from("1")));
		writeFileSync(path.join(root, "notes.txt"), "not an upload");

		const tooMany = await h.post("/api/bots/scribe/messages", {
			text: "",
			requestId: "many-1",
			attachments: Array.from({ length: 6 }, () => saved.path),
		});
		assert.equal(tooMany.status, 400);

		mkdirSync(path.join(root, "site"), { recursive: true });
		writeFileSync(path.join(root, "site", "logo.png"), "bytes");
		for (const [what, attachments] of [
			["a fake path", ["uploads/nope.txt"]],
			["a directory", ["site"]],
			["a traversal", ["uploads/../notes.txt"]],
			["an absolute path", [`/${saved.path}`]],
			["a non-string", [5]],
			["not an array", "uploads/one.txt"],
		] as const) {
			const reply = await h.post("/api/bots/scribe/messages", {
				text: "",
				requestId: "bad-1",
				attachments,
			});
			assert.equal(reply.status, 400, what);
			assert.equal(typeof reply.json.error, "string", what);
		}

		// Empty text with no file is still refused (today's rule).
		const empty = await h.post("/api/bots/scribe/messages", { text: "", requestId: "empty-1" });
		assert.equal(empty.status, 400);
		assert.deepEqual(await storedInputs(h), [], "nothing was submitted");

		// A double slash is canonicalized, not stored as typed: the bot and the chips see one path.
		const doubled = await h.post("/api/bots/scribe/messages", {
			text: "",
			requestId: "canon-1",
			attachments: [saved.path.replace("uploads/", "uploads//")],
		});
		assert.equal(doubled.status, 202);
		assert.deepEqual((await storedInputs(h)).at(-1)?.data.attachments, [
			{ path: saved.path, name: saved.name, size: "1".length },
		]);
	});
});

test("messages: any contained workspace file may ride along (not only uploads/) — a Library image attaches by its own path", async () => {
	await withBot(async (h) => {
		const root = workspace(h);
		mkdirSync(path.join(root, "site"), { recursive: true });
		writeFileSync(path.join(root, "site", "logo.png"), "bytes");
		writeFileSync(path.join(root, "notes.txt"), "not an upload");

		// One successful submission per test: the second queues behind the first's run and its entry lands late.
		const reply = await h.post("/api/bots/scribe/messages", {
			text: "see this",
			requestId: "elsewhere-1",
			attachments: ["site/logo.png", "notes.txt"],
		});
		assert.equal(reply.status, 202, reply.text);
		assert.deepEqual((await storedInputs(h)).at(-1)?.data.attachments, [
			{ path: "site/logo.png", name: "logo.png", size: "bytes".length },
			{ path: "notes.txt", name: "notes.txt", size: "not an upload".length },
		]);
		const model = (await storedInputs(h)).at(-1)?.content ?? "";
		assert.match(model, /\[Attached \(in your workspace\): site\/logo\.png \(5 B\)\]/);
		assert.match(model, /\[Attached \(in your workspace\): notes\.txt \(13 B\)\]/);
	});
});

test("messages: an image from a sealed run attaches by its Library path", async () => {
	await withBot(async (h) => {
		const storage = runStorage(path.join(h.bot.dataDir, "state", "vm", "scribe.raw"));
		prepareRunFolder(storage, "r1", "j1");
		const hostChart = path.join(runDirectory(storage, "r1", "j1", false), "chart.png");
		writeFileSync(hostChart, "image");
		sealRunFolder(storage, "r1", "j1");
		const chart = "runs/r1/j1/chart.png";
		const reply = await h.post("/api/bots/scribe/messages", {
			text: "Explain this chart",
			requestId: "run-output",
			attachments: [chart],
		});
		assert.equal(reply.status, 202, reply.text);
		const stored = (await storedInputs(h)).at(-1);
		assert.deepEqual(stored?.data.attachments, [{ path: chart, name: "chart.png", size: 5 }]);
		assert.ok(stored?.content.includes(hostChart), "host tools can open the same attachment");
	});
});

test("steer: attachments ride along like a message", async () => {
	await withBot(async (h) => {
		const saved = json(await upload(h, "steer.txt", Buffer.from("steer me")));
		const steer = await h.post("/api/bots/scribe/steer", {
			text: "",
			requestId: "steer-1",
			attachments: [saved.path],
		});
		assert.equal(steer.status, 202, steer.text);
		const stored = await storedInputs(h);
		assert.equal(stored.length, 1);
		assert.deepEqual(stored[0]?.data.attachments, [
			{ path: saved.path, name: saved.name, size: "steer me".length },
		]);
		assert.match(stored[0]?.content ?? "", /\[Attached \(in your workspace\): uploads\//);
	});
});

function makeFakeMp4Buffer(size: number): Buffer {
	const buf = Buffer.alloc(size);
	buf.writeUInt32BE(24, 0);
	buf.write("ftypisom", 4, "latin1");
	buf.writeUInt32BE(0, 12);
	buf.write("isommp42", 16, "latin1");
	return buf;
}

test("uploads: split streaming cap (100 MiB playable media, 20 MiB other/forced-attachment, 413 cleanup)", async () => {
	await withBot(async (h) => {
		const uploadsDir = path.join(h.bot.workspaceFor("scribe"), "uploads");

		// 21 MiB real-header MP4 streams to disk -> 201, attaches to message, and pins.
		const mp4 = makeFakeMp4Buffer(21 * 1024 * 1024);
		const okReply = await upload(h, "iphone.mp4", mp4);
		assert.equal(okReply.status, 201, okReply.body.toString("utf8"));
		const saved = json(okReply);
		assert.equal(saved.size, mp4.length);
		const msg = await h.post("/api/bots/scribe/messages", {
			text: "check this clip",
			requestId: "big-mp4-1",
			attachments: [saved.path],
		});
		assert.equal(msg.status, 202, msg.text);
		const pin = await h.request("PUT", "/api/bots/scribe/pins", {
			body: { path: saved.path, pinned: true },
		});
		assert.equal(pin.status, 200, pin.text);

		// Extensionless 21 MiB MP4 with Content-Type: video/mp4 (with codec params) -> 201.
		const extlessReply = await send(h, "POST", uploadUrl("recording"), {
			body: mp4,
			contentType: 'video/mp4; codecs="avc1"',
		});
		assert.equal(extlessReply.status, 201, extlessReply.body.toString("utf8"));
		const extlessSaved = json(extlessReply);
		assert.equal(extlessSaved.size, mp4.length);

		// Spoofed spoof.mp4 declared 21 MiB with 64 KiB plain text prefix -> 413 (Connection: close), no file created.
		const spoofDeclared = await send(h, "POST", uploadUrl("spoof.mp4"), {
			body: Buffer.alloc(64 * 1024, 0x41),
			declare: 21 * 1024 * 1024,
		});
		assert.equal(spoofDeclared.status, 413);
		assert.equal(spoofDeclared.headers.connection, "close");

		// 100 MiB + 1 declared MP4 -> 413 (Connection: close), no extra file created.
		const declaredOver = await send(h, "POST", uploadUrl("huge.mp4"), {
			body: makeFakeMp4Buffer(32),
			declare: UPLOAD_MEDIA_MAX_BYTES + 1,
		});
		assert.equal(declaredOver.status, 413);
		assert.equal(declaredOver.headers.connection, "close");

		// Chunked fake MP4 (non-media bytes) crossing 20 MiB -> 413, partial cleaned up.
		const megabyte = Buffer.alloc(1024 * 1024, 0x41);
		const fakeMp4Chunked = await rawChunkedStatus(h, uploadUrl("spoof.mp4"), [
			...Array.from({ length: 20 }, () => megabyte),
			Buffer.from("x"),
		]);
		assert.equal(fakeMp4Chunked, 413);

		// .mp4.html, uppercase .MP4.HTML, and .svg with ftypisom bytes > 20 MiB -> 413 (not 409), zero files written.
		for (const trapName of ["evil.mp4.html", "EVIL.MP4.HTML", "evil.svg"]) {
			const trap = await send(h, "POST", uploadUrl(trapName), {
				body: makeFakeMp4Buffer(32),
				declare: 21 * 1024 * 1024,
				contentType: "video/mp4",
			});
			assert.equal(trap.status, 413, `${trapName} must be 413`);
			const chunkedTrap = await rawChunkedStatus(h, uploadUrl(trapName), [
				makeFakeMp4Buffer(128 * 1024),
				...Array.from({ length: 20 }, () => megabyte),
			]);
			assert.equal(chunkedTrap, 413, `${trapName} chunked must be 413`);
		}

		// Invalid Content-Length -> 400 with Connection: close.
		const url = new URL(h.web.url);
		const badLenReply = await new Promise<string>((resolve, reject) => {
			const socket = net.connect(Number(url.port), url.hostname);
			let text = "";
			socket.on("connect", () => {
				socket.write(
					`POST ${uploadUrl("a.txt")} HTTP/1.1\r\nHost: ${url.host}\r\nCookie: ${h.cookie}\r\nOrigin: ${h.origin}\r\nContent-Length: 12abc\r\nConnection: keep-alive\r\n\r\n`,
				);
			});
			socket.on("data", (d) => {
				text += d.toString("latin1");
			});
			socket.on("end", () => resolve(text));
			socket.on("error", reject);
		});
		assert.match(badLenReply, /^HTTP\/1\.1 400\b/);
		assert.match(badLenReply, /\r\nconnection: close\r\n/i);

		// Only the two accepted 21 MiB MP4s remain in uploads/.
		assert.deepEqual(readdirSync(uploadsDir).sort(), [saved.name, extlessSaved.name].sort());
	});
});

test("uploads: real HTTP client socket abort mid-stream removes partial file", async () => {
	await withBot(async (h) => {
		const uploadsDir = path.join(h.bot.workspaceFor("scribe"), "uploads");
		const req = http.request(`${h.web.url}${uploadUrl("abort.mp4")}`, {
			method: "POST",
			headers: {
				Cookie: h.cookie,
				Origin: h.origin,
				"Content-Type": "video/mp4",
				"Content-Length": String(21 * 1024 * 1024),
			},
		});
		req.on("error", () => undefined);
		try {
			req.write(makeFakeMp4Buffer(128 * 1024));

			const waitFor = async (predicate: () => boolean, label: string) => {
				const deadline = Date.now() + 2000;
				while (Date.now() < deadline) {
					if (predicate()) return;
					await new Promise((resolve) => setTimeout(resolve, 15));
				}
				assert.fail(`timed out waiting for ${label}`);
			};

			// Wait until the destination file exists on disk so the abort hits mid-write cleanup.
			await waitFor(
				() => existsSync(uploadsDir) && readdirSync(uploadsDir).length === 1,
				"partial file creation",
			);
			req.destroy();
			await waitFor(
				() => existsSync(uploadsDir) && readdirSync(uploadsDir).length === 0,
				"partial file cleanup",
			);
			assert.deepEqual(readdirSync(uploadsDir), []);
		} finally {
			req.destroy();
		}
	});
});

test("saveUploadStream cleans up partial file on mid-stream error", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pot-upload-abort-"));
	try {
		async function* failingMp4(): AsyncIterable<Uint8Array> {
			yield makeFakeMp4Buffer(128 * 1024);
			throw new Error("simulated disconnect");
		}
		await assert.rejects(() => saveUploadStream(root, "clip.mp4", failingMp4()), /simulated/);
		const uploadsDir = path.join(root, "uploads");
		assert.deepEqual(existsSync(uploadsDir) ? readdirSync(uploadsDir) : [], []);

		// Declared length > 20 MiB for non-media throws too-large without touching disk.
		async function* empty(): AsyncIterable<Uint8Array> {}
		await assert.rejects(
			() =>
				saveUploadStream(root, "notes.txt", empty(), {
					declaredLength: UPLOAD_MAX_BYTES + 1,
				}),
			(err: unknown) => err instanceof UploadError && err.problem === "too-large",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
