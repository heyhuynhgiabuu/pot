// M2.5 delete a bot: unregistered everywhere (list, roster, ask_bot, API), its data does not come back under the same
// slug, its files are MOVED to <dataDir>/trash (never deleted), the primary bot and a working bot are refused, and a
// restart keeps it gone. Faux provider, sandbox off. The API/CSRF side is in test/web/api.test.ts style at the end.
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import {
	BotBusyError,
	botBySlug,
	createBot,
	DeleteFilesError,
	deleteBot,
	LeftoverFilesError,
	listBots,
	PrimaryBotError,
	setBotAllowHosts,
	updateBot,
} from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import { listBotsApi } from "../src/web/api.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-delete-"));
	try {
		await run(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

/** One reply policy for every conversation: tool result → `got: <result>`; else the first matching rule. */
function route(bot: Bot, rules: [RegExp, () => AssistantMessage][]) {
	const step: FauxResponseStep = async (context) => {
		const last = context.messages.at(-1);
		const content = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage(`got: ${content}`);
		for (const [pattern, reply] of rules) if (pattern.test(content)) return reply();
		return fauxAssistantMessage(`no rule for: ${content}`);
	};
	bot.faux.setResponses(Array.from({ length: 60 }, () => step));
}
const call = (name: string, args: Record<string, string | boolean>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

let counter = 0;
const run = async (conversation: Conversation, content: string) =>
	(
		await conversation.submit(
			{ type: "input", content, requestId: `delete-test:${++counter}` },
			ctx,
		)
	).wait(ctx);

/** The prompt sections (`team`, `memory`, ...) a conversation's next request carries. */
async function sectionsOf(bot: Bot, conversation: Conversation): Promise<Record<string, string>> {
	const sections: Record<string, string> = {};
	bot.faux.setResponses([
		(context) => {
			for (const message of context.messages) {
				if (message.role !== "system") continue;
				for (const [key, value] of Object.entries(message.sections ?? {})) {
					if (value === null) delete sections[key];
					else sections[key] = value;
				}
			}
			return fauxAssistantMessage("ok");
		},
	]);
	assert.equal((await run(conversation, "hi")).status, "done");
	return sections;
}

async function lastToolResult(conversation: Conversation): Promise<string> {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 50, undefined),
		ctx,
	);
	const results = page.items.filter((entry) => entry.model?.[0]?.role === "toolResult");
	return messageText(results[0]?.model?.[0]); // newest first
}

async function waitBusy(bot: Bot, conversation: Conversation): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if ((await bot.harness.snapshot(LiveDoc, conversation.id, ctx))?.run) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("conversation never became busy");
}

test("deleting a bot removes it from the list, the roster of the others, the sidebar API and ask_bot", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", name: "Scribe", role: "Write things down." });
			assert.match((await sectionsOf(bot, bot.root)).team ?? "", /^- scribe \(Scribe\)/m);

			await deleteBot(bot, "scribe");

			assert.deepEqual(
				(await listBots(bot.harness)).map((b) => b.slug),
				["pi"],
			);
			assert.equal(await botBySlug(bot.harness, "scribe"), undefined);
			const roster = (await sectionsOf(bot, bot.root)).team ?? "";
			assert.doesNotMatch(roster, /^- scribe /m);
			assert.match(roster, /^- pi \(Pi Bot\) \[you\]/m);
			const api = await listBotsApi(bot);
			assert.deepEqual(
				(api.json as { bots: { slug: string }[] }).bots.map((b) => b.slug),
				["pi"],
			);

			route(bot, [[/^ask$/, () => call("ask_bot", { bot: "scribe", question: "still there?" })]]);
			assert.equal((await run(bot.root, "ask")).status, "done");
			assert.match(await lastToolResult(bot.root), /not available|unknown bot "scribe"/);
		} finally {
			await bot.close();
		}
	});
});

test("a new bot with the same slug starts clean: no old notes, websites, files or conversation; user notes stay", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			const { conversation: old, bot: oldRecord } = await createBot(bot.harness, {
				slug: "scribe",
				role: "Old role.",
			});
			await setBotAllowHosts(bot, "scribe", ["old-site.example"]);
			route(bot, [
				[/^bot note$/, () => call("memory", { action: "add", scope: "bot", text: "OLD-BOT-NOTE" })],
				[/^user note$/, () => call("memory", { action: "add", scope: "user", text: "USER-NOTE" })],
			]);
			assert.equal((await run(old, "bot note")).status, "done");
			assert.equal((await run(old, "user note")).status, "done");
			assert.match((await sectionsOf(bot, old)).memory ?? "", /OLD-BOT-NOTE/);

			const workspace = bot.workspaceFor("scribe");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(path.join(workspace, "draft.txt"), "old draft");

			await deleteBot(bot, "scribe");

			const { conversation: fresh, bot: freshRecord } = await createBot(bot.harness, {
				slug: "scribe",
				role: "New role.",
			});
			assert.notEqual(freshRecord.conversationId, oldRecord.conversationId, "a fresh conversation");
			assert.equal(freshRecord.allowHosts, undefined, "no old allowed websites");
			assert.equal(freshRecord.role, "New role.");
			const sections = await sectionsOf(bot, fresh);
			assert.doesNotMatch(sections.memory ?? "", /OLD-BOT-NOTE/, "no old notes");
			assert.match(sections.memory ?? "", /USER-NOTE/, "shared user notes are untouched");
			await bot.envFor(fresh.id); // the bot's environment creates its workspace on first use
			assert.deepEqual(readdirSync(workspace), [], "an empty workspace");
			// The old conversation is an orphan: no longer bound to any bot.
			await assert.rejects(bot.envFor(old.id), /not bound to a registered bot/);
		} finally {
			await bot.close();
		}
	});
});

test("the bot that holds the primary role cannot be deleted; an unknown slug is refused; nothing changes", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			// `pi` is the primary bot on a fresh install (the pointer), so it is refused while it holds the role.
			await assert.rejects(deleteBot(bot, "pi"), PrimaryBotError);
			await assert.rejects(deleteBot(bot, "ghost"), /unknown bot "ghost"/);
			await assert.rejects(deleteBot(bot, "../x"), /unknown bot/);
			assert.deepEqual(
				(await listBots(bot.harness)).map((b) => b.slug),
				["pi"],
			);
			assert.equal(existsSync(path.join(dataDir, "trash")), false);
		} finally {
			await bot.close();
		}
	});
});

test("files are MOVED to <dataDir>/trash/<slug>-<timestamp>/ after the bot's environment is stopped; nothing is deleted", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", role: "Scribe." });
			const workspace = path.join(dataDir, "workspace", "scribe");
			const disk = path.join(dataDir, "state", "vm", "scribe.raw");
			mkdirSync(path.join(workspace, "sub"), { recursive: true });
			writeFileSync(path.join(workspace, "sub", "a.txt"), "file a");
			mkdirSync(path.dirname(disk), { recursive: true });
			writeFileSync(disk, "disk image");
			// Another bot's files are not touched.
			mkdirSync(path.join(dataDir, "workspace", "pi"), { recursive: true });
			writeFileSync(path.join(dataDir, "workspace", "pi", "mine.txt"), "pi file");
			writeFileSync(path.join(dataDir, "state", "vm", "pi.raw"), "pi disk");

			// The environment (a VM when sandboxed) is stopped first: at that moment the files are still in place.
			const order: string[] = [];
			const watched = {
				...bot,
				invalidateEnv: async (slug: string) => {
					order.push(
						`invalidate ${slug}, files in place: ${existsSync(disk) && existsSync(workspace)}`,
					);
					await bot.invalidateEnv(slug);
				},
			};
			const result = await deleteBot(watched, "scribe");
			assert.deepEqual(order, ["invalidate scribe, files in place: true"]);

			assert.ok(result.trash);
			assert.equal(path.dirname(result.trash), path.join(dataDir, "trash"));
			assert.match(path.basename(result.trash), /^scribe-\d{8}T\d{6}Z$/);
			assert.deepEqual(result.moved, [
				{ from: workspace, to: path.join(result.trash, "workspace") },
				{ from: disk, to: path.join(result.trash, "scribe.raw") },
			]);
			assert.equal(existsSync(workspace), false);
			assert.equal(existsSync(disk), false);
			assert.equal(
				readFileSync(path.join(result.trash, "workspace", "sub", "a.txt"), "utf8"),
				"file a",
			);
			assert.equal(readFileSync(path.join(result.trash, "scribe.raw"), "utf8"), "disk image");
			assert.equal(
				readFileSync(path.join(dataDir, "workspace", "pi", "mine.txt"), "utf8"),
				"pi file",
			);
			assert.equal(readFileSync(path.join(dataDir, "state", "vm", "pi.raw"), "utf8"), "pi disk");

			// Same slug again, deleted again: a second trash folder, the first one is kept.
			await createBot(bot.harness, { slug: "scribe", role: "Scribe two." });
			mkdirSync(workspace, { recursive: true });
			writeFileSync(path.join(workspace, "b.txt"), "file b");
			const second = await deleteBot(bot, "scribe");
			assert.ok(second.trash);
			assert.notEqual(second.trash, result.trash);
			assert.equal(readFileSync(path.join(second.trash, "workspace", "b.txt"), "utf8"), "file b");
			assert.equal(readFileSync(path.join(result.trash, "scribe.raw"), "utf8"), "disk image");
			assert.equal(readdirSync(path.join(dataDir, "trash")).length, 2);

			// A bot that never made any file has nothing to move (and no empty trash folder).
			await createBot(bot.harness, { slug: "quiet", role: "Quiet." });
			assert.deepEqual(await deleteBot(bot, "quiet"), {
				trash: undefined,
				moved: [],
				renamedInPlace: [],
			});
			assert.equal(readdirSync(path.join(dataDir, "trash")).length, 2);
		} finally {
			await bot.close();
		}
	});
});

test("a working bot cannot be deleted; an ask_bot in flight keeps its target and still gets the answer", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir, { slowToolMs: 500 });
		try {
			const { conversation: scribe } = await createBot(bot.harness, {
				slug: "scribe",
				role: "Scribe.",
			});
			route(bot, [
				[/^ask$/, () => call("ask_bot", { bot: "scribe", question: "slow one", wait: true })],
				[/^\[from bot pi\] slow one$/, () => call("slow", { ms: "500" })],
			]);
			const asking = run(bot.root, "ask");
			await waitBusy(bot, scribe);
			// scribe is working on the ask: delete is refused, nothing is removed.
			await assert.rejects(deleteBot(bot, "scribe"), BotBusyError);
			assert.equal((await botBySlug(bot.harness, "scribe"))?.slug, "scribe");
			// The ask does not hang: it ends with scribe's answer.
			assert.equal((await asking).status, "done");
			assert.match(await lastToolResult(bot.root), /bot scribe answered .*got: slept/s);
			// Idle again: now it can go.
			await deleteBot(bot, "scribe");
			assert.equal(await botBySlug(bot.harness, "scribe"), undefined);
		} finally {
			await bot.close();
		}
	});
});

test("restart after a delete: the bot stays gone and the harness resumes; the slug is free", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		await createBot(first.harness, { slug: "scribe", role: "Scribe." });
		await createBot(first.harness, { slug: "scout", role: "Scout." });
		mkdirSync(path.join(dataDir, "workspace", "scribe"), { recursive: true });
		const { trash } = await deleteBot(first, "scribe");
		assert.ok(trash);
		await first.close();

		const second = await openFauxBot(dataDir); // opens and calls harness.resume()
		try {
			assert.deepEqual(
				(await listBots(second.harness)).map((b) => b.slug),
				["pi", "scout"],
			);
			assert.equal(await botBySlug(second.harness, "scribe"), undefined);
			assert.equal(existsSync(path.join(dataDir, "workspace", "scribe")), false);
			assert.equal(existsSync(trash), true);
			assert.match((await sectionsOf(second, second.root)).team ?? "", /scout/);
			const { bot: again } = await createBot(second.harness, { slug: "scribe", role: "Back." });
			assert.equal(again.role, "Back.");
			assert.deepEqual(
				(await listBots(second.harness)).map((b) => b.slug),
				["pi", "scout", "scribe"],
			);
		} finally {
			await second.close();
		}
	});
});

test("CLI /bot delete: asks y/N, anything but y cancels, refuses pi and unknown bots, deleting the current bot goes back to pi", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		const lines: string[] = [];
		const session = new CliSession({
			bot,
			models: createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`)),
			log: (line) => lines.push(line),
			write: () => {},
		});
		try {
			await session.attach();
			await createBot(bot.harness, { slug: "scribe", role: "Scribe." });
			await assert.rejects(
				session.handleLine("/bot delete pi"),
				/Pi Bot is your main bot, so it can't be deleted/,
			);
			await assert.rejects(session.handleLine("/bot delete ghost"), /unknown bot/);
			await assert.rejects(session.handleLine("/bot delete"), /usage/);
			await assert.rejects(createBot(bot.harness, { slug: "delete", role: "x" }), /reserved/);

			await session.handleLine("/bot delete scribe");
			const question = lines.join("\n");
			assert.match(
				question,
				/Delete scribe \(scribe\)\? It will disappear from Pot with its notes and files\. Its files are kept in .*trash\. \[y\/N\]/,
			);
			assert.doesNotMatch(question, /chat/);
			await session.handleLine("n");
			assert.ok(await botBySlug(bot.harness, "scribe"), "n keeps the bot");
			await session.handleLine("/bot delete scribe");
			await session.handleLine(""); // an empty answer is no
			assert.ok(await botBySlug(bot.harness, "scribe"));

			await session.handleLine("/bot scribe");
			assert.equal(session.currentSlug, "scribe");
			await session.handleLine("/bot delete scribe");
			await session.handleLine("y");
			assert.equal(await botBySlug(bot.harness, "scribe"), undefined);
			assert.equal(session.currentSlug, "pi");
			assert.match(lines.join("\n"), /deleted scribe/);
			// A plain line after the answer is input again, not another answer.
			bot.faux.setResponses([fauxAssistantMessage("hello")]);
			const submission = await session.handleLine("hi");
			assert.equal((await submission?.wait(ctx))?.status, "done");
		} finally {
			await session.detach();
			await bot.close();
		}
	});
});

test("DELETE /api/bots/:slug: 200 + trash path, 404 unknown, 403 primary, 409 while working, same CSRF rules as every mutation", {
	timeout: 30000,
}, async () => {
	await withServer(
		async (h) => {
			await h.post("/api/bots", { slug: "scout", role: "Scout.", name: "Scout" });
			const slugs = async () =>
				(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => b.slug);
			mkdirSync(path.join(h.dataDir, "workspace", "scout"), { recursive: true });
			writeFileSync(path.join(h.dataDir, "workspace", "scout", "f.txt"), "x");

			// Refusals first: nothing changes.
			const primary = await h.request("DELETE", "/api/bots/pi");
			assert.equal(primary.status, 403);
			assert.match(primary.json.error, /is your main bot, so it can't be deleted/);
			assert.equal((await h.request("DELETE", "/api/bots/ghost")).status, 404);
			assert.equal((await h.request("DELETE", "/api/bots")).status, 405);
			assert.equal(
				(
					await h.request("DELETE", "/api/bots/scout", {
						headers: { Origin: "http://evil.example" },
					})
				).status,
				403,
			);
			assert.equal((await h.request("DELETE", "/api/bots/scout", { proper: false })).status, 403);
			assert.equal((await h.request("DELETE", "/api/bots/scout", { cookie: false })).status, 401);
			assert.deepEqual(await slugs(), ["pi", "scout"]);

			// Working: 409 with plain words; after Stop it can go.
			await h.post("/api/bots/scout/messages", { text: "work", requestId: "del-busy" });
			await until(async () => (await h.get("/api/bots/scout/messages")).json.busy, 5000, "busy");
			const busy = await h.request("DELETE", "/api/bots/scout");
			assert.equal(busy.status, 409);
			assert.match(busy.json.error, /Scout is working\. Stop it first/);
			assert.deepEqual(await slugs(), ["pi", "scout"]);
			assert.equal((await h.post("/api/bots/scout/abort")).status, 200);
			await until(async () => !(await h.get("/api/bots/scout/messages")).json.busy, 8000, "idle");

			const gone = await h.request("DELETE", "/api/bots/scout");
			assert.equal(gone.status, 200);
			assert.equal(gone.json.ok, true);
			assert.match(path.basename(gone.json.trash), /^scout-\d{8}T\d{6}Z$/);
			assert.equal(readFileSync(path.join(gone.json.trash, "workspace", "f.txt"), "utf8"), "x");
			assert.deepEqual(await slugs(), ["pi"]);
			assert.equal((await h.get("/api/bots/scout/messages")).status, 404);
			assert.equal((await h.request("DELETE", "/api/bots/scout")).status, 404, "already gone");
			assert.equal((await h.get("/api/memory")).json.bots.scout, undefined);
			assert.equal((await h.get("/api/usage")).json.bots.scout, undefined);
			// The slug can be used again, from scratch.
			const again = await h.post("/api/bots", { slug: "scout", role: "New scout." });
			assert.equal(again.status, 201);
			assert.equal(again.json.bot.preview, "");
		},
		{ slowToolMs: 1500 },
	);
});

const canBlockWrites = process.getuid?.() !== 0; // chmod does not stop root

/** Block every move: `<dataDir>/trash` is a regular file, and (with `lockDirs`) the folders holding the files are read-only. */
function blockMoves(dataDir: string, lockDirs: boolean): () => void {
	writeFileSync(path.join(dataDir, "trash"), "not a folder");
	const dirs = [path.join(dataDir, "workspace"), path.join(dataDir, "state", "vm")];
	if (lockDirs) for (const dir of dirs) if (existsSync(dir)) chmodSync(dir, 0o555);
	return () => {
		for (const dir of dirs) if (existsSync(dir)) chmodSync(dir, 0o755);
	};
}

test("a failed move to the trash renames the files in place (<slug>.deleted-<timestamp>); the next bot with that slug starts clean", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", role: "Scribe." });
			const files = {
				workspace: path.join(dataDir, "workspace", "scribe"),
				disk: path.join(dataDir, "state", "vm", "scribe.raw"),
			};
			mkdirSync(files.workspace, { recursive: true });
			writeFileSync(path.join(files.workspace, "keep.txt"), "kept");
			mkdirSync(path.dirname(files.disk), { recursive: true });
			writeFileSync(files.disk, "disk");
			writeFileSync(path.join(dataDir, "trash"), "a regular file where the trash folder should be");

			const result = await deleteBot(bot, "scribe"); // must not throw
			assert.equal(result.trash, undefined);
			assert.deepEqual(result.moved, []);
			assert.equal(result.renamedInPlace.length, 2);
			const [ws, disk] = result.renamedInPlace;
			assert.equal(ws?.from, files.workspace);
			assert.match(path.basename(ws?.to ?? ""), /^scribe\.deleted-\d{8}T\d{6}Z$/);
			assert.equal(path.dirname(ws?.to ?? ""), path.dirname(files.workspace));
			assert.equal(disk?.from, files.disk);
			assert.match(path.basename(disk?.to ?? ""), /^scribe\.deleted-\d{8}T\d{6}Z$/);
			assert.equal(path.dirname(disk?.to ?? ""), path.dirname(files.disk));
			// Nothing deleted, nothing left at the old places.
			assert.equal(readFileSync(path.join(ws?.to ?? "", "keep.txt"), "utf8"), "kept");
			assert.equal(readFileSync(disk?.to ?? "", "utf8"), "disk");
			assert.equal(existsSync(files.workspace), false);
			assert.equal(existsSync(files.disk), false);

			// The same slug is free again and starts with an empty workspace.
			const { conversation } = await createBot(bot.harness, {
				slug: "scribe",
				role: "Again.",
				dataDir,
			});
			await bot.envFor(conversation.id);
			assert.deepEqual(readdirSync(files.workspace), []);
		} finally {
			await bot.close();
		}
	});
});

test("when even the in-place rename fails, delete reports the paths (the bot is already gone) and a new bot with that slug is refused", {
	skip: !canBlockWrites && "root ignores read-only folders",
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		let unblock = () => {};
		try {
			await createBot(bot.harness, { slug: "scribe", name: "Scribe", role: "Scribe." });
			const workspace = path.join(dataDir, "workspace", "scribe");
			const disk = path.join(dataDir, "state", "vm", "scribe.raw");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(path.join(workspace, "keep.txt"), "kept");
			mkdirSync(path.dirname(disk), { recursive: true });
			writeFileSync(disk, "disk");
			unblock = blockMoves(dataDir, true);

			const failure = await deleteBot(bot, "scribe").then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(failure instanceof DeleteFilesError, String(failure));
			assert.deepEqual([...failure.leftovers].sort(), [disk, workspace].sort());
			assert.match(failure.message, /Scribe was removed, but its files could not be moved away/);
			assert.ok(failure.message.includes(workspace) && failure.message.includes(disk));
			assert.equal(await botBySlug(bot.harness, "scribe"), undefined, "the bot is unregistered");

			// The leftovers block a new bot with the same slug, with a plain message; other slugs are fine.
			await assert.rejects(
				createBot(bot.harness, { slug: "scribe", role: "Again.", dataDir }),
				(error: unknown) =>
					error instanceof LeftoverFilesError &&
					/^Files from an earlier bot named scribe are still there; move them away first/.test(
						error.message,
					),
			);
			assert.equal(await botBySlug(bot.harness, "scribe"), undefined);
			await createBot(bot.harness, { slug: "other", role: "Other.", dataDir });
			// Once the user moves them away, the slug works again.
			unblock();
			rmSync(workspace, { recursive: true });
			rmSync(disk);
			await createBot(bot.harness, { slug: "scribe", role: "Again.", dataDir });
		} finally {
			unblock();
			await bot.close();
		}
	});
});

test("creating a bot is refused while a workspace or VM disk with that slug is on disk (API, CLI, core)", {
	timeout: 30000,
}, async () => {
	await withServer(async (h) => {
		const workspace = path.join(h.dataDir, "workspace", "scout");
		const disk = path.join(h.dataDir, "state", "vm", "scout.raw");
		const refused = /Files from an earlier bot named scout are still there; move them away first/;

		mkdirSync(workspace, { recursive: true });
		const viaApi = await h.post("/api/bots", { slug: "scout", role: "Scout." });
		assert.equal(viaApi.status, 409);
		assert.match(viaApi.json.error, refused);
		assert.ok(viaApi.json.error.includes(workspace));
		assert.deepEqual(
			(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => b.slug),
			["pi"],
		);
		await assert.rejects(
			createBot(h.bot.harness, { slug: "scout", role: "x", dataDir: h.dataDir }),
			refused,
		);

		const session = new CliSession({
			bot: h.bot,
			models: createBotModels(fileCredentialStore(`${h.dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await assert.rejects(session.handleLine("/bot new scout Scout things"), refused);

		// A VM disk alone is enough.
		rmSync(workspace, { recursive: true });
		mkdirSync(path.dirname(disk), { recursive: true });
		writeFileSync(disk, "disk");
		assert.equal((await h.post("/api/bots", { slug: "scout", role: "Scout." })).status, 409);
		await assert.rejects(session.handleLine("/bot new scout Scout things"), refused);

		// Clean: allowed.
		rmSync(disk);
		assert.equal((await h.post("/api/bots", { slug: "scout", role: "Scout." })).status, 201);
	});
});

test("a create racing a delete of the same slug waits for it: the fresh workspace is not moved to the trash", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", role: "Old." });
			const workspace = path.join(dataDir, "workspace", "scribe");
			mkdirSync(workspace, { recursive: true });
			writeFileSync(path.join(workspace, "old.txt"), "old");

			// The delete is stuck in the environment teardown until we let it go.
			let teardownStarted: () => void = () => {};
			const started = new Promise<void>((resolve) => (teardownStarted = resolve));
			let finishTeardown: () => void = () => {};
			const teardown = new Promise<void>((resolve) => (finishTeardown = resolve));
			const slow = {
				...bot,
				invalidateEnv: async (slug: string) => {
					teardownStarted();
					await teardown;
					await bot.invalidateEnv(slug);
				},
			};
			const deleting = deleteBot(slow, "scribe");
			await started;

			let created = false;
			const creating = createBot(bot.harness, { slug: "scribe", role: "New.", dataDir }).then(
				(made) => {
					created = true;
					return made;
				},
			);
			await new Promise((resolve) => setTimeout(resolve, 150));
			assert.equal(created, false, "the create waits while the delete holds the slug");
			assert.equal(
				await botBySlug(bot.harness, "scribe"),
				undefined,
				"the old bot is already gone",
			);

			finishTeardown();
			const { trash } = await deleting;
			assert.ok(trash);
			const { conversation } = await creating;
			// The new bot's workspace (made on first use) is its own and stays.
			await bot.envFor(conversation.id);
			writeFileSync(path.join(workspace, "new.txt"), "new");
			assert.deepEqual(readdirSync(workspace), ["new.txt"]);
			assert.deepEqual(readdirSync(path.join(trash, "workspace")), ["old.txt"]);
			assert.equal((await botBySlug(bot.harness, "scribe"))?.role, "New.");

			// Deletes of one slug are serialized too, and another slug is not held up.
			await createBot(bot.harness, { slug: "free", role: "Free." });
			const second = deleteBot(bot, "scribe");
			const third = deleteBot(bot, "scribe");
			assert.ok((await second).trash);
			await assert.rejects(third, /unknown bot "scribe"/);
		} finally {
			await bot.close();
		}
	});
});

test("DELETE /api/bots/:slug when files cannot be moved at all: a clear error naming the paths, not a generic 500", {
	skip: !canBlockWrites && "root ignores read-only folders",
	timeout: 30000,
}, async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", role: "Scout.", name: "Scout" });
		const workspace = path.join(h.dataDir, "workspace", "scout");
		mkdirSync(workspace, { recursive: true });
		writeFileSync(path.join(workspace, "f.txt"), "x");
		const unblock = blockMoves(h.dataDir, true);
		try {
			const reply = await h.request("DELETE", "/api/bots/scout");
			assert.equal(reply.status, 500);
			assert.notEqual(reply.json.error, "internal error");
			assert.match(reply.json.error, /Scout was removed, but its files could not be moved away/);
			assert.ok(reply.json.error.includes(workspace));
			assert.deepEqual(
				(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => b.slug),
				["pi"],
			);
			assert.equal((await h.post("/api/bots", { slug: "scout", role: "Again." })).status, 409);
		} finally {
			unblock();
		}
	});
});

test("deleteBot clears computer, provenance, and roleBefore so recreating the same slug starts clean", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, {
				slug: "imported",
				name: "Imported",
				role: "Old role.",
				computer: "ask",
				provenance: {
					source: "link",
					origin: "https://bots.example.com",
					importedAt: 1234,
					verified: false,
				},
			});
			await updateBot(bot.harness, "imported", { role: "Updated role.", roleCard: 10 });
			const before = await botBySlug(bot.harness, "imported");
			assert.equal(before?.computer, "ask");
			assert.equal(before?.provenance?.source, "link");
			assert.deepEqual(before?.roleBefore, { "10": "Old role." });

			await deleteBot(bot, "imported");
			await createBot(bot.harness, { slug: "imported", name: "Fresh", role: "Fresh role." });
			const after = await botBySlug(bot.harness, "imported");
			assert.equal(
				after?.computer,
				undefined,
				"computer rule must not leak across delete/recreate",
			);
			assert.equal(after?.provenance, undefined, "provenance must not leak across delete/recreate");
			assert.equal(after?.roleBefore, undefined, "roleBefore must not leak across delete/recreate");
		} finally {
			await bot.close();
		}
	});
});
