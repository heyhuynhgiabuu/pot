// Attaching files to a message (docs/attach-files-plan.md, slice 7b), the client: the composer's "+" menu (a bot's chat
// only), the chips above the field, the upload-on-Send flow with retry, the request-id check over the file set, the bubble
// chips and api.upload. The pure parts are driven directly; the views are server-rendered through esbuild like
// test/web/render.test.ts; the interactions Node has no DOM for (the menu, the picker) are checked as source text.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { ApiError, api, UnauthorizedError } from "../../web/src/api.ts";
import {
	addPicked,
	attachFiles,
	attemptFor,
	type Chip,
	chipTitle,
	clipboardMediaFiles,
	displayName,
	isClipboardMediaFile,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENTS,
	type PickedFile,
	pastedFileName,
	refusedNote,
	sameAttempt,
	uploadChips,
} from "../../web/src/attachments.ts";
import { libraryFileUrl } from "../../web/src/library.ts";
import {
	FALLBACK_IMAGE_DEPS,
	type OptimizeImageDeps,
	type PickableFile,
	resolveImageDeps,
} from "../../web/src/optimize-image.ts";

const root = path.resolve(import.meta.dirname, "../..");
const source = (name: string) => readFileSync(path.join(root, "web", "src", name), "utf8");

/** A `File` the pure code only needs a name and a size from. */
const file = (name: string, size = 1024): PickedFile => ({ name, size });

const MiB = 1024 * 1024;

/** A picked picture: a name, a type, a size, and the bytes the optimiser decodes. */
const picture = (name: string, size: number, type = "image/jpeg") => ({
	name,
	size,
	type,
	bytes: new Blob([new Uint8Array(8)], { type }),
});

/** Fake browser pieces for `attachFiles`: a 4000×3000 decode and an encoder answering `encoded` bytes of WebP. */
function imageDeps(opts: { encoded?: number; decodeFails?: boolean } = {}): OptimizeImageDeps {
	return {
		decode: async () => {
			if (opts.decodeFails) throw new Error("EncodingError");
			return { width: 4000, height: 3000, close: () => {} };
		},
		canvas: () => ({
			draw: () => {},
			toBlob: async (type) => new Blob([new Uint8Array(opts.encoded ?? 512 * 1024)], { type }),
		}),
	};
}

/** The picker's own kind of file, from the optimised bytes (what Composer.tsx builds with `new File`). */
const fileOf = (bytes: Blob, original: PickableFile) => ({
	name: original.name,
	size: bytes.size,
	type: bytes.type,
	bytes,
});

// ───────────────────────────── a pick ─────────────────────────────

test("addPicked: the files that fit become pending chips in order; over 20 MB and past the fifth are refused, never uploaded", () => {
	const first = addPicked([], [file("a.pdf", 2048), file("b.png", 10)], 1);
	assert.deepEqual(
		first.chips.map((chip) => [chip.key, chip.file.name, chip.status]),
		[
			[1, "a.pdf", "pending"],
			[2, "b.png", "pending"],
		],
	);
	assert.deepEqual(first.refused, []);
	assert.equal(first.nextKey, 3, "keys keep counting across picks");

	const big = addPicked(first.chips, [file("huge.zip", MAX_ATTACHMENT_BYTES + 1)], first.nextKey);
	assert.deepEqual(big.refused, [{ name: "huge.zip", reason: "Over 20 MB" }]);
	assert.equal(big.chips.length, 2, "the refused file is not a chip");
	assert.equal(big.nextKey, 3, "a refused file takes no key");

	const exact = addPicked([], [file("exactly-20mb.bin", MAX_ATTACHMENT_BYTES)], 1);
	assert.equal(exact.chips.length, 1, "exactly 20 MB is allowed");
	assert.deepEqual(exact.refused, []);

	// Split media cap: playable video/audio up to 100 MB, forced-attachment/MKV/AVI stay 20 MB.
	const bigMp4 = addPicked([], [{ name: "clip.mp4", size: 25 * MiB, type: "video/mp4" }], 1);
	assert.equal(bigMp4.chips.length, 1);
	assert.deepEqual(bigMp4.refused, []);
	const tooBigMp4 = addPicked(
		[],
		[{ name: "huge.mp4", size: 100 * MiB + 1, type: "video/mp4" }],
		1,
	);
	assert.deepEqual(tooBigMp4.refused, [{ name: "huge.mp4", reason: "Over 100 MB" }]);
	for (const blocked of [
		{ name: "movie.mkv", size: 25 * MiB, type: "video/x-matroska" },
		{ name: "old.avi", size: 25 * MiB, type: "video/x-msvideo" },
		{ name: "trap.mp4.html", size: 25 * MiB, type: "video/mp4" },
		{ name: "trap.svg", size: 25 * MiB, type: "video/mp4" },
	]) {
		const res = addPicked([], [blocked], 1);
		assert.deepEqual(res.refused, [{ name: blocked.name, reason: "Over 20 MB" }], blocked.name);
	}

	const full = addPicked(
		first.chips,
		[file("c.txt"), file("d.txt"), file("e.txt"), file("f.txt")],
		3,
	);
	assert.equal(full.chips.length, MAX_ATTACHMENTS, "five in one message at most");
	assert.deepEqual(
		full.refused,
		[{ name: "f.txt", reason: "Only 5 files fit in one message" }],
		"the extras past the fifth are refused, the ones that fit are kept",
	);
	assert.deepEqual(
		full.chips.map((chip) => chip.file.name),
		["a.pdf", "b.png", "c.txt", "d.txt", "e.txt"],
	);
});

// ───────────────────────────── a pick, with pictures shrunk first ─────────────────────────────

test("attachFiles: a 25 MiB photo becomes a chip of its shrunk WebP bytes, under the user's own name", async () => {
	const pick = picture("Holiday Photo.JPG", 25 * MiB);
	const seen: { bytes: Blob; name: string }[] = [];
	const result = await attachFiles([], [pick], 1, {
		image: imageDeps({ encoded: 3 * MiB }),
		fileOf: (bytes, original) => {
			seen.push({ bytes, name: original.name });
			return fileOf(bytes, original);
		},
	});
	assert.deepEqual(
		result.refused,
		[],
		"over 20 MB no longer refuses a picture the browser can shrink",
	);
	assert.equal(result.chips.length, 1);
	const chip = result.chips[0] as {
		file: { name: string; size: number; type: string };
		status: "pending";
		optimized?: { originalSize: number; note: string };
	};
	assert.equal(chip.file.name, "Holiday Photo.JPG", "the name the user picked is kept");
	assert.equal(chip.file.size, 3 * MiB, "the chip shows the bytes that will actually go up");
	assert.equal(chip.file.type, "image/webp");
	assert.equal(seen.length, 1);
	assert.equal(seen[0]?.name, "Holiday Photo.JPG", "rebuilt from the pick, never from a bare Blob");
	assert.equal(seen[0]?.bytes.type, "image/webp");
	assert.equal(seen[0]?.bytes.size, 3 * MiB, "the chip carries the shrunk bytes themselves");
	assert.deepEqual(chip.optimized, { originalSize: 25 * MiB, note: "Optimized from 25 MB" });
	assert.equal(chipTitle(chip), "Optimized from 25 MB", "the tooltip says so");
	assert.equal(result.nextKey, 2);
});

test("attachFiles: a picture still over 20 MB after shrinking gets the existing refusal, and is never a chip", async () => {
	const result = await attachFiles([], [picture("huge.jpg", 25 * MiB)], 1, {
		image: imageDeps({ encoded: MAX_ATTACHMENT_BYTES + 1 }),
		fileOf,
	});
	assert.deepEqual(result.refused, [{ name: "huge.jpg", reason: "Over 20 MB" }]);
	assert.deepEqual(result.chips, []);
	assert.equal(result.nextKey, 1, "a refused pick takes no key");
});

test("attachFiles: small pictures, GIFs and every other file are chips as they are, untouched and undecoded", async () => {
	const small = picture("small.jpg", 1 * MiB);
	const pdf = { name: "report.pdf", size: 8 * MiB, type: "application/pdf" };
	const gif = picture("loop.gif", 5 * MiB, "image/gif");
	let decodes = 0;
	const deps = {
		image: {
			decode: async () => {
				decodes++;
				return { width: 4000, height: 3000, close: () => {} };
			},
			canvas: () => ({ draw: () => {}, toBlob: async () => null }),
		} satisfies OptimizeImageDeps,
		fileOf,
	};
	const result = await attachFiles([], [small, pdf, gif], 1, deps);
	assert.equal(decodes, 0, "nothing under 2 MiB, no GIF and no non-image is decoded");
	assert.deepEqual(
		result.chips.map((chip) => chip.file),
		[small, pdf, gif],
		"the very same files",
	);
	assert.equal(result.chips[0]?.optimized, undefined, "no tooltip: nothing happened");
	assert.deepEqual(result.refused, [], "all three fit");
	// A GIF over the cap keeps its bytes like any other file, and the cap's refusal still applies (animation, no shrink).
	const big = await attachFiles([], [picture("loop.gif", 30 * MiB, "image/gif")], 1, deps);
	assert.deepEqual(big.refused, [{ name: "loop.gif", reason: "Over 20 MB" }]);
	assert.deepEqual(big.chips, [], "never a chip, exactly as before");
	assert.equal(decodes, 0);
});

test("attachFiles: a failed optimisation keeps the file itself — the pick is never dropped", async () => {
	const pick = picture("photo.jpg", 3 * MiB);
	const result = await attachFiles([], [pick], 1, {
		image: imageDeps({ decodeFails: true }),
		fileOf,
	});
	assert.deepEqual(result.refused, []);
	assert.equal(result.chips[0]?.file, pick, "the original bytes, unchanged");
	assert.equal(result.chips[0]?.optimized, undefined);
	assert.equal(chipTitle(result.chips[0] ?? { status: "pending" }), "");
});

test("attachFiles: a canvas the browser cannot make (a throw, not a refusal) also keeps the file itself", async () => {
	const pick = picture("photo.jpg", 3 * MiB);
	const result = await attachFiles([], [pick], 1, {
		image: {
			decode: async () => ({ width: 4000, height: 3000, close: () => {} }),
			canvas: () => {
				throw new Error("Couldn't read that image.");
			},
		},
		fileOf,
	});
	assert.deepEqual(result.refused, []);
	assert.equal(result.chips[0]?.file, pick, "the pick is kept, never dropped by a thrown error");
});

test("resolveImageDeps: skips loader when no file needs optimization, calls loader once when needed, and falls back safely on rejection", async () => {
	const note = file("notes.pdf", 512 * 1024);
	const small = picture("thumb.png", 1024 * 1024, "image/png");
	const gif = picture("anim.gif", 4 * MiB, "image/gif");
	const medium = picture("photo.jpg", 3 * MiB, "image/jpeg");
	const huge = picture("raw.jpg", 22 * MiB, "image/jpeg");

	let calls = 0;
	const skipped = await resolveImageDeps([note, small, gif], async () => {
		calls += 1;
		return imageDeps({ encoded: 512 * 1024 });
	});
	assert.equal(calls, 0);
	assert.equal(skipped, FALLBACK_IMAGE_DEPS);

	const realDeps = imageDeps({ encoded: 512 * 1024 });
	const loaded = await resolveImageDeps([medium], async () => {
		calls += 1;
		return realDeps;
	});
	assert.equal(calls, 1);
	assert.equal(loaded, realDeps);
	const shrunk = await attachFiles([], [medium], 1, { image: loaded, fileOf });
	assert.equal(shrunk.chips[0]?.file.size, 512 * 1024);

	const fallback = await resolveImageDeps([medium, huge], async () => {
		calls += 1;
		throw new Error("chunk 404");
	});
	assert.equal(calls, 2);
	assert.equal(fallback, FALLBACK_IMAGE_DEPS);
	const result = await attachFiles([], [note, small, medium, huge], 1, {
		image: fallback,
		fileOf,
	});
	assert.deepEqual(
		result.chips.map((c) => c.file),
		[note, small, medium],
	);
	assert.deepEqual(result.refused, [{ name: "raw.jpg", reason: "Over 20 MB" }]);
});

test("attachFiles: the fifth-file limit is unchanged, and a refused extra takes no key", async () => {
	const five = [1, 2, 3, 4, 5].map((at) => file(`f${at}.txt`));
	const result = await attachFiles(
		five.map((one, at) => ({ key: at + 1, file: one, status: "pending" as const })),
		[file("a.txt"), picture("photo.jpg", 3 * MiB)],
		6,
		{ image: imageDeps({ encoded: 512 * 1024 }), fileOf },
	);
	assert.equal(result.chips.length, MAX_ATTACHMENTS, "five in one message at most");
	assert.deepEqual(result.refused, [
		{ name: "a.txt", reason: "Only 5 files fit in one message" },
		{ name: "photo.jpg", reason: "Only 5 files fit in one message" },
	]);
	assert.equal(result.nextKey, 6, "nothing new took a key");
});

test("refusedNote: one file is named in the sentence, several are listed in the details", () => {
	const one = refusedNote([{ name: "huge.zip", reason: "Over 20 MB" }]);
	assert.equal(one.message, "Couldn't attach huge.zip.");
	assert.equal(one.details, "huge.zip: Over 20 MB");
	const two = refusedNote([
		{ name: "huge.zip", reason: "Over 20 MB" },
		{ name: "f.txt", reason: "Only 5 files fit in one message" },
	]);
	assert.equal(two.message, "Couldn't attach some files.");
	assert.equal(two.details, "huge.zip: Over 20 MB\nf.txt: Only 5 files fit in one message");
});

// ───────────────────────────── the retry check ─────────────────────────────

test("sameAttempt: the same text and the same files reuse the request id; another file set (or another order) decides", () => {
	const attempt = { text: "look", mode: "messages", answers: undefined, files: ["a", "b"] };
	assert.equal(sameAttempt(undefined, attempt), false, "nothing to retry");
	assert.equal(sameAttempt(attempt, { ...attempt }), true, "a true retry");
	assert.equal(sameAttempt(attempt, { ...attempt, text: "look again" }), false);
	assert.equal(sameAttempt(attempt, { ...attempt, mode: "steer" }), false);
	assert.equal(sameAttempt(attempt, { ...attempt, answers: 4 }), false);
	assert.equal(
		sameAttempt(attempt, { ...attempt, files: ["a", "b", "c"] }),
		false,
		"a changed file set is a new request",
	);
	assert.equal(
		sameAttempt(attempt, { ...attempt, files: ["b", "a"] }),
		false,
		"the paths are sorted first",
	);
});

test("attemptFor: the files are the uploads' returned paths, sorted — a retry after a lost reply keeps the id", () => {
	// The bug this models: the attempt was once built from the chips' state, which is stale while the uploads of this
	// very send are filling paths in — the stored attempt had no files, the retry saw them all, and the lost reply
	// (the server having admitted the first request) minted a second id: the message duplicated.
	const first = attemptFor("hello", "messages", undefined, []); // the attempt as submit saw it BEFORE the uploads
	const sent = attemptFor("hello", "messages", undefined, ["uploads/a.pdf"]); // what was actually sent
	assert.notDeepEqual(
		first,
		sent,
		"the stale view and the sent truth differ — which is why the sent one is stored",
	);
	// The reply was lost; the chips are done now; the retry must reuse the id of what was sent.
	const retry = attemptFor("hello", "messages", undefined, ["uploads/a.pdf"]);
	assert.equal(sameAttempt(sent, retry), true);
	assert.equal(sameAttempt(first, retry), false, "the stale view must never be the stored attempt");
	// A different file set is a new request.
	assert.equal(
		sameAttempt(sent, attemptFor("hello", "messages", undefined, ["uploads/b.pdf"])),
		false,
	);
});

test("displayName: the save stamp is plumbing, and only when it is one", () => {
	assert.equal(displayName("20261118-093015-ab12-report.pdf"), "report.pdf");
	assert.equal(displayName("20261118-093015-ab12-báo-cáo.pdf"), "báo-cáo.pdf");
	assert.equal(displayName("plain.txt"), "plain.txt", "no stamp, no strip");
	assert.equal(displayName("2026-11-18.txt"), "2026-11-18.txt", "not a stamp shape");
});

// ───────────────────────────── uploading on Send ─────────────────────────────

/** A chip list whose uploads answer from `plan` (by file name), recording the calls. */
function harness(
	plan: Record<string, () => Promise<{ path: string; name: string; size: number }>>,
) {
	const chips: Chip<PickedFile>[] = Object.keys(plan).map((name, at) => ({
		key: at + 1,
		file: file(name),
		status: "pending",
	}));
	const calls: string[] = [];
	const updates: string[] = [];
	const upload = async (picked: PickedFile) => {
		calls.push(picked.name);
		const answer = plan[picked.name];
		if (!answer) throw new Error(`no answer for ${picked.name}`);
		return answer();
	};
	const update = (key: number, change: Partial<Chip<PickedFile>>) => {
		const chip = chips.find((one) => one.key === key);
		if (!chip) return;
		Object.assign(chip, change);
		updates.push(`${chip.file.name}:${chip.status}`);
	};
	return { chips, calls, updates, upload, update };
}

const saved = (name: string) => () =>
	Promise.resolve({ path: `uploads/1-${name}`, name, size: 10 });

test("uploadChips: one at a time, in order, then the paths in the chips' order", async () => {
	const run = harness({ "f1.txt": saved("a.txt"), "f2.txt": saved("b.txt") });
	const outcome = await uploadChips(run.chips, run.upload, run.update);
	assert.deepEqual(run.calls, ["f1.txt", "f2.txt"], "sequential, in the chips' order");
	assert.deepEqual(outcome, { ok: true, paths: ["uploads/1-a.txt", "uploads/1-b.txt"] });
	assert.deepEqual(run.updates, [
		"f1.txt:uploading",
		"f1.txt:done",
		"f2.txt:uploading",
		"f2.txt:done",
	]);
});

test("uploadChips: a failure stops the run (the message never sends) and Send again uploads only the unfinished chips", async () => {
	let fail = true;
	const run = harness({
		"f1.txt": saved("a.txt"),
		"f2.txt": () =>
			fail ? Promise.reject(new ApiError(413, "That file is too big.")) : saved("b.txt")(),
		"f3.txt": saved("c.txt"),
	});
	const first = await uploadChips(run.chips, run.upload, run.update);
	assert.deepEqual(first, { ok: false, name: "f2.txt", reason: "That file is too big." });
	assert.deepEqual(run.calls, ["f1.txt", "f2.txt"], "c.txt was not tried after the failure");
	assert.equal(run.chips[0]?.path, "uploads/1-a.txt", "the done chip keeps its path");
	const failedChip = run.chips[1] ?? { status: "pending" as const };
	assert.equal(failedChip.status, "failed");
	assert.equal(failedChip.reason, "That file is too big.");
	assert.equal(chipTitle(failedChip), "That file is too big.", "the reason is the chip's tooltip");
	assert.equal(run.chips[2]?.status, "pending", "the untouched chip waits");

	fail = false;
	run.calls.length = 0;
	const second = await uploadChips(run.chips, run.upload, run.update);
	assert.deepEqual(run.calls, ["f2.txt", "f3.txt"], "only the unfinished ones go up again");
	assert.deepEqual(second, {
		ok: true,
		paths: ["uploads/1-a.txt", "uploads/1-b.txt", "uploads/1-c.txt"],
	});
});

test("uploadChips: a 401 is the session's, not the chip's: it is thrown for the app's sign-in handling", async () => {
	const run = harness({ "f1.txt": () => Promise.reject(new UnauthorizedError()) });
	await assert.rejects(() => uploadChips(run.chips, run.upload, run.update), UnauthorizedError);
	assert.equal(run.chips[0]?.status, "pending", "not marked as a failed upload");
});

test("uploadChips: a chip that already has a path is not uploaded again", async () => {
	const run = harness({ "f1.txt": saved("a.txt") });
	const done = run.chips[0];
	assert.ok(done, "the chip exists");
	done.path = "uploads/0-old.txt";
	done.status = "done";
	const outcome = await uploadChips(run.chips, run.upload, run.update);
	assert.deepEqual(run.calls, []);
	assert.deepEqual(outcome, { ok: true, paths: ["uploads/0-old.txt"] });
});

// ───────────────────────────── api.upload / api.send ─────────────────────────────

type Seen = { url: string; init: RequestInit };

async function withFetch(
	answer: () => Response,
	use: (seen: Seen[]) => Promise<void>,
): Promise<void> {
	const real = globalThis.fetch;
	const seen: Seen[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url, init });
		return answer();
	}) as typeof fetch;
	try {
		await use(seen);
	} finally {
		globalThis.fetch = real;
	}
}

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("api.upload: POST the raw bytes to …/uploads?name=<encoded>; 201 answers the workspace path", async () => {
	const blob = new File([new Uint8Array([1, 2, 3])], "Báo cáo 2026.pdf", {
		type: "application/pdf",
	});
	await withFetch(
		() =>
			json(201, {
				path: "uploads/20261118-abcd-Báo cáo 2026.pdf",
				name: "Báo cáo 2026.pdf",
				size: 3,
			}),
		async (seen) => {
			const result = await api.upload("my bot", blob);
			assert.equal(seen.length, 1);
			assert.equal(
				seen[0]?.url,
				`/api/bots/my%20bot/uploads?name=${encodeURIComponent("Báo cáo 2026.pdf")}`,
				"the slug and the name are escaped",
			);
			assert.equal(seen[0]?.init.method, "POST");
			assert.equal(seen[0]?.init.credentials, "same-origin");
			assert.equal(seen[0]?.init.body, blob, "raw bytes, not JSON");
			assert.equal(seen[0]?.init.headers?.["Content-Type" as never], "application/pdf");
			assert.deepEqual(result, {
				path: "uploads/20261118-abcd-Báo cáo 2026.pdf",
				name: "Báo cáo 2026.pdf",
				size: 3,
			});
		},
	);
	const untyped = new File([new Uint8Array([1])], "notes");
	await withFetch(
		() => json(201, { path: "uploads/x-notes", name: "notes", size: 1 }),
		async (seen) => {
			await api.upload("pi", untyped);
			assert.equal(
				seen[0]?.init.headers?.["Content-Type" as never],
				"application/octet-stream",
				"a file without a type still says what it is",
			);
		},
	);
});

test("api.upload: 401 is UnauthorizedError; 413 and 500 are ApiErrors with the server's own sentence", async () => {
	await withFetch(
		() => json(401, { error: "not signed in" }),
		async () => {
			await assert.rejects(() => api.upload("pi", file("a.txt") as File), UnauthorizedError);
		},
	);
	await withFetch(
		() => json(413, { error: "That file is over 20 MB." }),
		async () => {
			await assert.rejects(
				() => api.upload("pi", file("a.txt") as File),
				(error: unknown) =>
					error instanceof ApiError &&
					error.status === 413 &&
					error.message === "That file is over 20 MB.",
			);
		},
	);
	await withFetch(
		() => json(500, { error: "The upload could not be saved." }),
		async () => {
			await assert.rejects(
				() => api.upload("pi", file("a.txt") as File),
				(error: unknown) =>
					error instanceof ApiError &&
					error.status === 500 &&
					error.message === "The upload could not be saved.",
			);
		},
	);
	await withFetch(
		() => new Response("boom", { status: 502 }),
		async () => {
			await assert.rejects(
				() => api.upload("pi", file("a.txt") as File),
				(error: unknown) => error instanceof ApiError && error.message === "HTTP 502",
			);
		},
	);
});

test("api.send: attachments ride along when given, and the body is exactly as before when not", async () => {
	await withFetch(
		() => json(202, { ok: true }),
		async (seen) => {
			await api.send("pi", "look", "id-1", "messages");
			assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { text: "look", requestId: "id-1" });
			await api.send("pi", "look", "id-1", "steer", undefined, ["uploads/a.txt"]);
			assert.deepEqual(JSON.parse(String(seen[1]?.init.body)), {
				text: "look",
				requestId: "id-1",
				attachments: ["uploads/a.txt"],
			});
			assert.equal(seen[1]?.url, "/api/bots/pi/steer", "steer takes files like a normal send");
			await api.send("pi", "look", "id-1", "messages", undefined, []);
			assert.deepEqual(
				JSON.parse(String(seen[2]?.init.body)),
				{ text: "look", requestId: "id-1" },
				"an empty list is left out",
			);
		},
	);
});

// ───────────────────────────── what the views render ─────────────────────────────

const entry = `
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import { AttachmentChipRow, Composer } from "./web/src/Composer.tsx";
import { Chat } from "./web/src/Chat.tsx";
import { emptyChat } from "./web/src/state.ts";

const noop = () => {};
const PI = { slug: "pi", name: "Pi", role: "r", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], hostsSource: "global", sandboxed: true };

export function renderComposer(extra) {
	return renderToString(createElement(Composer, {
		slug: "pi", botName: "Pi", busy: false, text: "", onText: noop,
		inputRef: { current: null }, onUnauthorized: noop, onOpenSites: noop, onQuote: noop,
		...extra,
	}));
}
/** The same composer as a group chat's: send/abort callbacks, no slug. */
export function renderRoomComposer() {
	return renderToString(createElement(Composer, {
		send: async () => {},
		abort: async () => {},
		botName: "the group", busy: false, text: "", onText: noop,
		inputRef: { current: null }, onUnauthorized: noop, onOpenSites: noop, onQuote: noop,
		mentions: [{ slug: "pi", name: "Pi" }, { slug: "scout", name: "Scout" }],
	}));
}
export function renderChips(chips, sending) {
	return renderToString(createElement(AttachmentChipRow, { chips, sending: sending === true, onRemove: noop }));
}
export function renderChat(entries) {
	const chat = { ...emptyChat(), loaded: true, entries, live: { busy: false, tools: [] } };
	const handle = { chat, status: "live", error: undefined, loadingOlder: false, loadOlder: async () => {} };
	return renderToString(createElement(Chat, { bot: PI, handle, onUnauthorized: noop, onOpenSites: noop }));
}
`;

type Ssr = {
	renderComposer(extra: Record<string, unknown>): string;
	renderRoomComposer(): string;
	renderChips(chips: unknown[], sending?: boolean): string;
	renderChat(entries: unknown[]): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-attach-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts", sourcefile: "ssr-entry.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('SSR: a bot\'s chat has the "+" (menu, not expanded) and the hidden file input; a group chat has neither', async () => {
	await withSsr((ssr) => {
		const bot = ssr.renderComposer({});
		assert.match(bot, /aria-haspopup="menu"/);
		assert.match(bot, /aria-expanded="false"/);
		assert.match(bot, /class="ghost icon-btn composer-plus"/);
		assert.match(bot, /<input type="file" multiple="" hidden=""[^>]*aria-hidden="true"/);
		assert.match(bot, /<span class="sr-only">Add<\/span>/, "the + has an accessible name");
		assert.doesNotMatch(bot, /aria-expanded="true"/, "the menu starts closed");
		assert.doesNotMatch(bot, /role="menu"/, "nothing is drawn until the + is pressed");

		const room = ssr.renderRoomComposer();
		assert.doesNotMatch(room, /composer-plus/, "no dead + in a group chat");
		assert.doesNotMatch(room, /type="file"/, "no picker either");
		assert.doesNotMatch(room, /aria-haspopup="menu"/);
	});
});

test("SSR: the chips above the field show the name and the human size, a busy word, and a failed chip its reason", async () => {
	await withSsr((ssr) => {
		const pending = ssr.renderChips([
			{ key: 1, file: { name: "report.pdf", size: 1_572_864 }, status: "pending" },
		]);
		assert.match(pending, /class="attach-chips"/);
		assert.match(pending, /class="attach-chip pending"/);
		assert.match(pending, /class="attach-name"[^>]*>report\.pdf</);
		assert.match(pending, /class="attach-size">1\.5 MB</);
		assert.match(pending, /<span class="sr-only">Remove report\.pdf<\/span>/);

		const uploading = ssr.renderChips([
			{ key: 2, file: { name: "a.png", size: 2048 }, status: "uploading" },
		]);
		assert.match(uploading, /aria-busy="true"/);
		assert.match(uploading, /Uploading…/);

		// A shrunk picture shows the bytes that will actually go up, and says what happened in its tooltip.
		const shrunk = ssr.renderChips([
			{
				key: 4,
				file: { name: "Holiday Photo.JPG", size: 3 * MiB },
				status: "pending",
				optimized: { originalSize: 25 * MiB, note: "Optimized from 25 MB" },
			},
		]);
		assert.match(shrunk, /title="Optimized from 25 MB"/, "the tooltip says what happened");
		assert.match(shrunk, /class="attach-name"[^>]*>Holiday Photo\.JPG</, "the user's name is kept");
		assert.match(shrunk, /class="attach-size">3 MB</, "the size that goes up, not the pick's");
		assert.doesNotMatch(shrunk, /25 MB</, "the original size is in the tooltip only");

		const failed = ssr.renderChips([
			{
				key: 3,
				file: { name: "big.zip", size: 4096 },
				status: "failed",
				reason: "That file is over 20 MB.",
			},
		]);
		assert.match(failed, /class="attach-chip failed"/);
		assert.match(failed, /title="That file is over 20 MB\."/, "the reason is the tooltip");
		assert.match(failed, /class="attach-bang" aria-hidden="true">!/, "a failed chip shows !");
		assert.match(failed, /<span class="sr-only">That file is over 20 MB\.<\/span>/);
		assert.doesNotMatch(failed, /aria-busy/, "not busy any more");

		assert.equal(ssr.renderChips([]), '<div class="attach-chips"></div>');
	});
});

test("SSR: a user message with attachments shows a chip per file that opens the Library's file route; without them nothing changes", async () => {
	await withSsr((ssr) => {
		const withFiles = ssr.renderChat([
			{
				id: 1,
				kind: "user",
				text: "Read this",
				at: 1000,
				attachments: [
					{ path: "uploads/20261118-abcd-report.pdf", name: "report.pdf", size: 1_572_864 },
					{ path: "uploads/20261118-ef01-notes.md", name: "notes.md", size: 512 },
				],
			},
			{ id: 2, kind: "assistant", text: "Done.", at: 2000, toolCalls: [] },
		]);
		assert.match(withFiles, /class="attach-bubble-chips"/);
		assert.match(withFiles, /class="bubble user">Read this</, "the text is still the bubble");
		assert.match(withFiles, /class="attach-name"[^>]*>report\.pdf</);
		assert.match(withFiles, /class="attach-size">1\.5 MB</);
		assert.match(withFiles, /class="attach-size">512 B</);
		const href = libraryFileUrl("pi", "uploads/20261118-abcd-report.pdf");
		assert.ok(withFiles.includes(`href="${href}"`), "the chip opens the file's own route");
		assert.match(withFiles, /target="_blank"/);
		assert.match(withFiles, /rel="noopener noreferrer"/);
		assert.equal(
			[...withFiles.matchAll(/class="attach-chip link-chip"/g)].length,
			2,
			"one chip per file",
		);

		const plain = ssr.renderChat([
			{ id: 1, kind: "user", text: "Read this", at: 1000 },
			{ id: 2, kind: "assistant", text: "Done.", at: 2000, toolCalls: [] },
		]);
		assert.doesNotMatch(plain, /attach-bubble-chips/, "an older message renders exactly as before");
		assert.doesNotMatch(plain, /attach-chip/);

		const empty = ssr.renderChat([
			{
				id: 1,
				kind: "user",
				text: "",
				at: 1000,
				attachments: [{ path: "uploads/a.txt", name: "a.txt", size: 1 }],
			},
		]);
		assert.doesNotMatch(empty, /class="bubble user"/, "files alone: no empty bubble");
		assert.match(empty, /class="attach-name"[^>]*>a\.txt</);
	});
});

test("SSR: previewable images render inline as lightbox buttons; non-images including svg stay link chips", async () => {
	await withSsr((ssr) => {
		const html = ssr.renderChat([
			{
				id: 1,
				kind: "user",
				text: "Look",
				at: 1000,
				attachments: [
					{ path: "uploads/20261118-abcd-shot.png", name: "shot.png", size: 2048 },
					{ path: "uploads/20261118-ef01-report.pdf", name: "report.pdf", size: 512 },
					{ path: "uploads/20261118-2222-mark.svg", name: "mark.svg", size: 64 },
				],
			},
		]);
		const imgUrl = libraryFileUrl("pi", "uploads/20261118-abcd-shot.png");
		// Single previewable image renders inline inside .attach-media.single with a lightbox button and no href navigation.
		assert.match(html, /<div class="attach-media single">/);
		assert.match(
			html,
			/<button type="button" class="attach-image-btn" title="shot\.png" aria-label="Open shot\.png">/,
		);
		assert.ok(
			html.includes(`<img class="attach-image" src="${imgUrl}" alt="shot.png" loading="lazy"/>`),
		);
		assert.doesNotMatch(html, new RegExp(`href="${imgUrl}"`));
		// Multiple images use .attach-media (without .single) for compact grid thumbnails.
		const multi = ssr.renderChat([
			{
				id: 2,
				kind: "user",
				text: "",
				at: 1000,
				attachments: [
					{ path: "uploads/a.png", name: "a.png", size: 100 },
					{ path: "uploads/b.jpg", name: "b.jpg", size: 200 },
				],
			},
		]);
		assert.match(multi, /<div class="attach-media">/);
		assert.equal([...multi.matchAll(/class="attach-image-btn"/g)].length, 2);
		assert.doesNotMatch(
			multi,
			/class="bubble user"/,
			"image-only message has no empty text bubble",
		);
		// Every other file stays a link chip, svg included (the server serves it as an attachment).
		const chips = html.split('class="attach-chip link-chip"').slice(1);
		assert.equal(chips.length, 2, "one link chip per non-image file");
		for (const path of ["uploads/20261118-ef01-report.pdf", "uploads/20261118-2222-mark.svg"])
			assert.ok(html.includes(`href="${libraryFileUrl("pi", path)}"`), path);
		assert.equal([...html.matchAll(/target="_blank"/g)].length, 2, "the two non-images");
		assert.equal([...html.matchAll(/rel="noopener noreferrer"/g)].length, 2);
	});
});

// ───────────────────────────── the wiring (source text) ─────────────────────────────

test("composer source: the guard runs first, then the uploads, then the one send call carries the paths", () => {
	const composer = source("Composer.tsx");
	const guardAt = composer.indexOf("guardSlash(");
	const uploadAt = composer.indexOf("uploadChips(");
	const sendAt = composer.indexOf("api.send(");
	assert.ok(guardAt > 0, "the guard is there");
	assert.ok(uploadAt > guardAt, "the uploads come after the guard (a /command never uploads)");
	assert.ok(sendAt > uploadAt, "the send comes after the uploads");
	assert.equal([...composer.matchAll(/api\.send\(/g)].length, 1, "one send path");
	assert.equal(
		[...composer.matchAll(/api\.upload\(/g)].length,
		1,
		"the upload is `api.upload`, not another `api.send`",
	);
	assert.match(
		composer.slice(guardAt, uploadAt),
		/if \(!guard\.send\)[\s\S]*return;/,
		"a guarded message returns before anything is uploaded",
	);
	assert.match(
		composer,
		/if \(!outcome\.ok\) \{[\s\S]*?return;\s*\}/,
		"a failed upload returns before the send",
	);
	assert.match(
		composer,
		/`Couldn't upload \$\{uploadFailure\.name\}\.`|tr\("Couldn't upload \{name\}\.", \{ name: uploadFailure\.name \}\)/,
		"the Alert names the file that did not go up",
	);
	assert.match(composer, /api\.send\(props\.slug, body, id, mode, answering\?\.id, paths\)/);
	assert.match(
		composer,
		/sameAttempt\(attempt\.current,/,
		"the retry check compares the file set too",
	);
	// The lightbox's open image may be the whole message (slice 9): it keeps Send enabled with no words and no chips.
	assert.match(
		composer,
		/disabled=\{sending \|\| \(!text\.trim\(\) && chips\.length === 0 && !props\.lightbox\)\}/,
	);
	assert.match(composer, /const stopping = busy && text\.trim\(\) === "" && chips\.length === 0;/);
});

test("composer source: the pick is optimised before the chip, and the upload sends that chip's file unchanged in shape", () => {
	const composer = source("Composer.tsx");
	// The pick goes through `attachFiles` (which runs `optimizeForUpload`), not the plain `addPicked`.
	assert.match(composer, /await attachFiles\(chipRow\.current, files, from, \{/);
	assert.doesNotMatch(composer, /\baddPicked\(/, "the pick's path is the optimising one");
	assert.match(
		composer,
		/resolveImageDeps\(files,\s*async \(\) =>\s*\(await import\("\.\/optimize-image-browser\.ts"\)\)\.optimizeBrowserDeps\(\),?\s*\)/,
		"the real browser pieces load only when an image needs optimizing, with a safe fallback",
	);
	assert.match(
		composer,
		/fileOf: \(bytes, original\) =>\s*new File\(\[bytes\], original\.name, \{ type: bytes\.type/,
		"the shrunk bytes become a File under the user's own name (the shape api.upload takes)",
	);
	// The upload still receives the chip's file, as it always did: nothing about Send changed.
	assert.match(composer, /uploadChips\(\s*chips,\s*\(file\) => api\.upload\(slug, file\),/);
	assert.equal([...composer.matchAll(/api\.upload\(/g)].length, 1);
	// The tooltip is the chip's title: the optimisation's note, or a failure's reason (chipTitle, tested above).
	assert.match(composer, /title=\{chipTitle\(chip\)\}/);
	assert.match(
		composer,
		/formatSize\((?:chip\.displaySize \?\? )?chip\.file\.size\)/,
		"the chip shows the uploaded or restored bytes",
	);
	// The optimisation is asynchronous: picks run in a queue over a ref of the row, so a × or a second pick is not undone.
	assert.match(composer, /picks\.current = picks\.current\.then\(async \(\) => \{/);
	assert.match(
		composer,
		/result\.chips\.filter\(\(chip\) => chip\.key >= from\)/,
		"only its own chips",
	);
	assert.match(
		composer,
		/picks\.current = picks\.current\.catch\(/,
		"a pick that throws anyway does not wedge the queue",
	);
	// Every chip change goes through the ref too, so a pick never reads a stale row (or revives a removed chip).
	assert.match(
		composer,
		/const putChips = \(update: \(current: Chip\[\]\) => Chip\[\]\): void => \{/,
	);
	const putStart = composer.indexOf("const putChips = ");
	const putEnd = composer.indexOf("};", putStart);
	const setters = [...composer.matchAll(/\bsetChips\(/g)].map((one) => one.index);
	assert.deepEqual(
		setters.filter((at) => at < putStart || at > putEnd),
		[],
		"no change bypasses putChips (the ref would then lag the screen)",
	);
});

test("composer source: the + opens the existing menu with one item, which opens the hidden picker; the menu closes on pick, Esc and outside", () => {
	const composer = source("Composer.tsx");
	assert.match(
		composer,
		/\{props\.slug \? \(\s*<button[\s\S]*?composer-plus/,
		"the + only when there is a slug",
	);
	assert.match(composer, /aria-haspopup="menu"/);
	assert.match(composer, /aria-expanded=\{picker !== undefined\}/);
	assert.match(composer, /disabled=\{sending\}/, "no + while sending");
	assert.match(composer, /<BotMenuPortal/, "the existing menu component");
	assert.match(
		composer,
		/items=\{\[\{ action: "attach", label: (?:tr\()?"Attach files"\)? \}\]\}/,
		"one item only",
	);
	assert.match(composer, /if \(action === "attach"\) fileInput\.current\?\.click\(\)/);
	assert.match(composer, /setPicker\(undefined\);/, "a choice closes the menu");
	assert.match(
		composer,
		/onClose=\{\(restoreFocus\) => \{[\s\S]*?setPicker\(undefined\);/,
		"Esc/outside close it",
	);
	assert.match(composer, /onChange=\{picked\}/, "the picker's answer becomes chips");
	assert.match(
		source("BotMenu.tsx"),
		/composer-plus/,
		"a second click on the + closes its own menu",
	);
	assert.match(composer, /type="file"\s+multiple\s+hidden/, "no accept: any file may be attached");
});

test("timeline source: an image chip opens the lightbox, every other chip the Library route in a new tab, and only a bot's chat passes a slug", () => {
	const timeline = source("Timeline.tsx");
	assert.match(
		timeline,
		/import \{ filePreviewable, formatSize, libraryFileUrl, mediaKind \} from "\.\/library\.ts";/,
	);
	// Previewable images render inline (and open the lightbox); video/audio get inline players; others stay links.
	assert.match(timeline, /filePreviewable\(file\.path\)/);
	assert.match(timeline, /mediaKind\(file\.path\)/);
	assert.match(
		timeline,
		/openLightbox\(\s*props\.slug,\s*file\.path,\s*props\.attachments\.map\(\(one\) => one\.path\),/,
		"the message's own images are the strip",
	);
	assert.match(timeline, /href=\{libraryFileUrl\(props\.slug, file\.path\)\}/);
	assert.match(timeline, /target="_blank"/);
	assert.match(timeline, /rel="noopener noreferrer"/);
	assert.match(timeline, /prompt\.attachments\?\.length/, "no attachments, no chips");
	assert.match(source("Chat.tsx"), /<TurnView[\s\S]*?slug=\{slug\}/, "a bot's chat knows its slug");
	const roomChat = source("RoomChat.tsx");
	const roomComposer = roomChat.slice(
		roomChat.indexOf("<Composer"),
		roomChat.indexOf("/>", roomChat.indexOf("<Composer")),
	);
	assert.doesNotMatch(roomComposer, /slug=/, "a group chat's composer has no bot to attach to");
	assert.doesNotMatch(roomChat, /TurnView/, "a group chat's messages never carry files");
});

// ───────────────────────────── clipboard paste (images & videos) ─────────────────────────────

test("isClipboardMediaFile: accepts image/*, video/*, and extension-only media; rejects docs/text", () => {
	assert.equal(isClipboardMediaFile({ name: "", type: "image/png" }), true);
	assert.equal(isClipboardMediaFile({ name: "clip.mp4", type: "video/mp4" }), true);
	assert.equal(
		isClipboardMediaFile({ name: "Screen Recording.mov", type: "video/quicktime" }),
		true,
	);
	assert.equal(isClipboardMediaFile({ name: "demo.MOV", type: "" }), true);
	assert.equal(isClipboardMediaFile({ name: "photo.heic", type: "" }), true);
	assert.equal(isClipboardMediaFile({ name: "report.pdf", type: "application/pdf" }), false);
	assert.equal(isClipboardMediaFile({ name: "notes.txt", type: "text/plain" }), false);
	assert.equal(isClipboardMediaFile({ name: "archive.zip", type: "" }), false);
});

test("pastedFileName: keeps real filenames and synthesizes readable names for unnamed or blob items", () => {
	assert.equal(pastedFileName({ name: "demo.mov", type: "video/quicktime" }), "demo.mov");
	assert.equal(pastedFileName({ name: "image.png", type: "image/png" }), "image.png");
	assert.equal(pastedFileName({ name: "", type: "image/png" }), "pasted-image.png");
	assert.equal(pastedFileName({ name: "blob", type: "image/jpeg" }), "pasted-image.jpg");
	assert.equal(pastedFileName({ name: "", type: "video/quicktime" }), "pasted-video.mov");
	assert.equal(pastedFileName({ name: "", type: "video/mp4" }, 1), "pasted-video-2.mp4");
	assert.equal(pastedFileName({ name: "BLOB", type: "video/webm" }), "pasted-video.webm");
});

test("clipboardMediaFiles: extracts images & videos from items/files, suppresses Finder filenames, keeps real prose", () => {
	const png = new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });
	const mov = new File([new Uint8Array([0, 0, 0, 20])], "Screen Recording.mov", {
		type: "video/quicktime",
	});
	const pdf = new File([new Uint8Array([37, 80, 68, 70])], "doc.pdf", {
		type: "application/pdf",
	});

	// 1. Screenshot paste via items (unnamed PNG, empty plain text)
	const shot = clipboardMediaFiles({
		items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
		getData: () => "",
	});
	assert.equal(shot.files.length, 1);
	assert.equal(shot.files[0]?.name, "pasted-image.png");
	assert.equal(shot.files[0]?.type, "image/png");
	assert.equal(shot.suppressText, true);

	// 2. macOS Finder Cmd+C on video file (items includes filename in text/plain) -> suppressText: true
	const finder = clipboardMediaFiles({
		items: [
			{ kind: "string", type: "text/plain", getAsFile: () => null },
			{ kind: "file", type: "video/quicktime", getAsFile: () => mov },
		],
		getData: (type) => (type === "text/plain" ? "Screen Recording.mov" : ""),
	});
	assert.equal(finder.files.length, 1);
	assert.equal(finder.files[0]?.name, "Screen Recording.mov");
	assert.equal(finder.suppressText, true);

	// 3. Fallback to data.files when items is absent, ignoring non-media files
	const fallback = clipboardMediaFiles({
		files: [pdf, mov],
		getData: () => "Look at this clip",
	});
	assert.equal(fallback.files.length, 1);
	assert.equal(fallback.files[0]?.name, "Screen Recording.mov");
	assert.equal(fallback.suppressText, false, "real prose text is preserved alongside media");

	// 4. Non-media paste (text or PDF only) -> empty files, never suppresses text
	const nonMedia = clipboardMediaFiles({
		items: [{ kind: "file", type: "application/pdf", getAsFile: () => pdf }],
		getData: () => "hello",
	});
	assert.deepEqual(nonMedia, { files: [], suppressText: false });
});

test("composer source: Cmd/Ctrl+V pastes clipboard images and videos in 1:1 bot chats only", () => {
	const composer = source("Composer.tsx");
	assert.match(composer, /onPaste=\{onPaste\}/);
	assert.match(composer, /if \(!props\.slug \|\| sending\) return;/);
	assert.match(composer, /clipboardMediaFiles\(event\.clipboardData\)/);
	assert.match(composer, /if \(suppressText\) event\.preventDefault\(\);/);
	assert.match(composer, /enqueueFiles\(files\);/);
});
