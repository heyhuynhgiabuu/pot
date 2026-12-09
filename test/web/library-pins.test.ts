// Library pins, server half (info pane slice 7a, docs/info-pane-plan.md): PUT /api/bots/:slug/pins behind the real HTTP
// server, and the `pinned: true` mark the library list adds. A pin is a workspace-relative path in the registry
// (`BotRecord.pins`): pinning checks the file through the library's own containment rules, unpinning never touches the
// disk, the list is capped, and the whole thing survives a restart like an avatar does.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { botBySlug, createBot, setBotPin } from "../../src/core/bots.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { type Harnessed, tempDir, withServer } from "./helpers.ts";

const pinsUrl = (slug = "scribe") => `/api/bots/${slug}/pins`;
const setPin = (h: Harnessed, body: unknown) => h.request("PUT", pinsUrl(), { body });
const listing = async (h: Harnessed) => (await h.get("/api/bots/scribe/library")).json;
const pinnedPaths = (body: { files: { path: string; pinned?: boolean }[] }) =>
	body.files.filter((file) => file.pinned === true).map((file) => file.path);

/** The scribe bot's workspace directory (created on demand). */
function workspace(h: Harnessed) {
	const root = h.bot.workspaceFor("scribe");
	return {
		root,
		write(rel: string, data: string, mtimeSeconds?: number): string {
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

test("pin: 200 with the pins, the list marks the file pinned: true and leaves the others without the field", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("notes.md", "hello", 3_000_000);
		ws.write("docs/report.txt", "body", 2_000_000);
		const before = await listing(h);
		assert.equal(
			before.files.some((file: { pinned?: boolean }) => "pinned" in file),
			false,
			"no pins, no field",
		);
		const pinned = await setPin(h, { path: "notes.md", pinned: true });
		assert.equal(pinned.status, 200);
		assert.deepEqual(pinned.json, { pins: ["notes.md"] });
		const second = await setPin(h, { path: "docs/report.txt", pinned: true });
		assert.equal(second.status, 200);
		assert.deepEqual(second.json, { pins: ["notes.md", "docs/report.txt"] });
		const again = await setPin(h, { path: "notes.md", pinned: true });
		assert.deepEqual(
			again.json,
			{ pins: ["notes.md", "docs/report.txt"] },
			"pinning twice is a no-op",
		);
		const body = await listing(h);
		assert.deepEqual(pinnedPaths(body), ["notes.md", "docs/report.txt"], "the walk's own order");
		assert.deepEqual(
			body.files.map((file: { path: string }) => file.path),
			["notes.md", "docs/report.txt"],
		);
		assert.equal(body.files[0].pinned, true);
		assert.deepEqual(Object.keys(body.files[0]).sort(), ["mtime", "path", "pinned", "size"]);
		const record = await botBySlug(h.bot.harness, "scribe");
		assert.deepEqual(record?.pins, ["notes.md", "docs/report.txt"]);
		// The bot list is untouched by pins.
		const listed = (await h.get("/api/bots")).json.bots.find(
			(entry: { slug: string }) => entry.slug === "scribe",
		);
		assert.equal("pins" in listed, false);
		// A bot deleted and created again under the slug starts with no pins.
		assert.equal((await h.request("DELETE", "/api/bots/scribe", { body: {} })).status, 200);
		assert.equal(
			(await h.post("/api/bots", { slug: "scribe", role: "Scribe again." })).status,
			201,
		);
		assert.equal((await botBySlug(h.bot.harness, "scribe"))?.pins, undefined, "no inherited pins");
	});
});

test("unpin: no existence check, an unknown path is a no-op success, the mark goes away", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("keep.txt", "k");
		ws.write("gone.txt", "g");
		assert.equal((await setPin(h, { path: "keep.txt", pinned: true })).status, 200);
		assert.equal((await setPin(h, { path: "gone.txt", pinned: true })).status, 200);
		rmSync(path.join(ws.root, "gone.txt"));
		const unknown = await setPin(h, { path: "never-existed.txt", pinned: false });
		assert.equal(unknown.status, 200, "unpinning a path that was never pinned is fine");
		assert.deepEqual(unknown.json, { pins: ["keep.txt", "gone.txt"] });
		// A file the bot deleted is still unpinnable (the mark on the list simply never showed it).
		const deletedFile = await setPin(h, { path: "gone.txt", pinned: false });
		assert.equal(deletedFile.status, 200);
		assert.deepEqual(deletedFile.json, { pins: ["keep.txt"] });
		assert.equal((await setPin(h, { path: "keep.txt", pinned: false })).json.pins.length, 0);
		const body = await listing(h);
		assert.deepEqual(pinnedPaths(body), []);
		assert.equal((await botBySlug(h.bot.harness, "scribe"))?.pins, undefined, "absent, not []");
		// Unpinning an absolute or traversing path is still a bad request: the stored pins are always plain paths.
		assert.equal((await setPin(h, { path: "/etc/passwd", pinned: false })).status, 400);
		assert.equal((await setPin(h, { path: "../x", pinned: false })).status, 400);
	});
});

test("pin: a missing file, a directory, a symlink (inside or out) and a dot path are refused", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("inside.txt", "inside");
		mkdirSync(path.join(ws.root, "folder"));
		const outside = mkdtempSync(path.join(os.tmpdir(), "pibot-pin-out-"));
		try {
			writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
			symlinkSync(path.join(outside, "secret.txt"), path.join(ws.root, "escape.txt"));
			symlinkSync("inside.txt", path.join(ws.root, "alias.txt"));
			symlinkSync(outside, path.join(ws.root, "outdir"));
			for (const rel of [
				"missing.txt",
				"nodir/missing.txt",
				"folder",
				"escape.txt",
				"alias.txt",
				"outdir/secret.txt",
			]) {
				const reply = await setPin(h, { path: rel, pinned: true });
				assert.equal(reply.status, 404, rel);
				assert.equal(reply.text.includes("TOP SECRET"), false, rel);
			}
			assert.equal((await setPin(h, { path: ".env", pinned: true })).status, 404, "a dot path");
			assert.equal((await botBySlug(h.bot.harness, "scribe"))?.pins, undefined, "nothing stored");
			assert.equal((await setPin(h, { path: "inside.txt", pinned: true })).status, 200);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

test("pin: an absolute, '..', NUL or backslash path is 400 in both directions", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		ws.write("a.txt", "a");
		for (const bad of [
			"",
			"..",
			"../a.txt",
			"sub/../a.txt",
			"sub/../../x",
			path.join(ws.root, "a.txt"),
			"/etc/passwd",
			"a.txt\0",
			"a\0.txt",
			"sub\\b.txt",
			"..\\a.txt",
		]) {
			for (const pinned of [true, false]) {
				const reply = await setPin(h, { path: bad, pinned });
				assert.equal(reply.status, 400, `${JSON.stringify(bad)} pinned=${pinned}`);
				assert.equal(reply.headers["content-type"]?.startsWith("application/json"), true);
			}
		}
		assert.equal((await botBySlug(h.bot.harness, "scribe"))?.pins, undefined);
		// A dot segment is a library refusal, not junk: 404 like the serving route.
		assert.equal((await setPin(h, { path: "./a.txt", pinned: true })).status, 404);
	});
});

test("pin: the 50-path cap — the 51st is a clear 400, and unpinning one makes room again", async () => {
	await withBot(async (h) => {
		const ws = workspace(h);
		for (let i = 0; i < 51; i++) ws.write(`f${String(i).padStart(2, "0")}.txt`, "x");
		for (let i = 0; i < 50; i++) {
			const reply = await setPin(h, { path: `f${String(i).padStart(2, "0")}.txt`, pinned: true });
			assert.equal(reply.status, 200, `pin ${i}`);
		}
		const record = await botBySlug(h.bot.harness, "scribe");
		assert.equal(record?.pins?.length, 50);
		const full = await setPin(h, { path: "f50.txt", pinned: true });
		assert.equal(full.status, 400);
		assert.match(full.json.error, /at most 50/);
		assert.equal((await botBySlug(h.bot.harness, "scribe"))?.pins?.length, 50, "unchanged");
		assert.equal((await setPin(h, { path: "f00.txt", pinned: false })).status, 200);
		assert.equal((await setPin(h, { path: "f50.txt", pinned: true })).status, 200);
	});
});

test("pins: an unknown bot is 404, the wrong body shapes are 400, no session is 401, a foreign Origin 403", async () => {
	await withBot(async (h) => {
		workspace(h).write("a.txt", "a");
		assert.equal(
			(await h.request("PUT", pinsUrl("nobody"), { body: { path: "a.txt", pinned: true } })).status,
			404,
		);
		for (const body of [
			{},
			{ path: "a.txt" },
			{ pinned: true },
			{ path: 42, pinned: true },
			{ path: "a.txt", pinned: "true" },
			{ path: "a.txt", pinned: 1 },
			{ path: ["a.txt"], pinned: true },
		]) {
			const reply = await h.request("PUT", pinsUrl(), { body });
			assert.equal(reply.status, 400, JSON.stringify(body));
			assert.equal(reply.headers["content-type"]?.startsWith("application/json"), true);
		}
		const anon = await h.request("PUT", pinsUrl(), {
			body: { path: "a.txt", pinned: true },
			cookie: false,
		});
		assert.equal(anon.status, 401);
		const foreign = await h.request("PUT", pinsUrl(), {
			body: { path: "a.txt", pinned: true },
			headers: { Origin: "http://evil.example" },
		});
		assert.equal(foreign.status, 403);
		assert.equal(
			(await botBySlug(h.bot.harness, "scribe"))?.pins,
			undefined,
			"nothing slipped through",
		);
	});
});

test("pins survive a restart; an older record has no such field", async () => {
	const dataDir = tempDir();
	let pins: string[] | undefined;
	{
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", role: "Scribe." });
			await createBot(bot.harness, { slug: "plain", role: "Plain." });
			mkdirSync(bot.workspaceFor("scribe"), { recursive: true });
			writeFileSync(path.join(bot.workspaceFor("scribe"), "kept.txt"), "kept");
			assert.equal((await botBySlug(bot.harness, "scribe"))?.pins, undefined);
			await setBotPin(bot, "scribe", "kept.txt", true);
			pins = (await botBySlug(bot.harness, "scribe"))?.pins;
			assert.deepEqual(pins, ["kept.txt"]);
			await assert.rejects(setBotPin(bot, "ghost", "kept.txt", true), /unknown bot "ghost"/);
		} finally {
			await bot.close();
		}
	}
	const reopened = await openFauxBot(dataDir);
	try {
		assert.deepEqual((await botBySlug(reopened.harness, "scribe"))?.pins, pins);
		const plain = await botBySlug(reopened.harness, "plain");
		assert.ok(plain);
		assert.equal("pins" in plain, false, "an older record has no such field");
	} finally {
		await reopened.close();
	}
});
