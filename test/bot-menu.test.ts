// M2.6 bot menu: rename, pin, hide. Registry (core), PATCH /api/bots/:slug, `/bot rename`, and old registry data.
// Faux provider, sandbox off.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import {
	BOT_NAME_MAX,
	BotNameError,
	BotNameTakenError,
	botBySlug,
	createBot,
	deleteBot,
	listBots,
	PrimaryBotError,
	updateBot,
} from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { createBotModels } from "../src/core/models.ts";
import { messageText } from "../src/core/text.ts";
import { MAX_NAME_CHARS } from "../src/web/api.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

async function withDataDir(run: (dataDir: string) => Promise<void>): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-menu-"));
	try {
		await run(dataDir);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
}

let counter = 0;
const run = async (conversation: Conversation, content: string) =>
	(
		await conversation.submit({ type: "input", content, requestId: `menu-test:${++counter}` }, ctx)
	).wait(ctx);

/** The prompt sections a conversation's next request carries. */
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

const call = (name: string, args: Record<string, string | boolean>) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("the name limit is one number everywhere: core, API, New bot form", () => {
	assert.equal(BOT_NAME_MAX, 120);
	assert.equal(MAX_NAME_CHARS, BOT_NAME_MAX);
});

test("rename: stored trimmed; slug, role and conversation stay; the identity section and the other bots' roster use the new name on the next turn", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			const { conversation: scribe, bot: before } = await createBot(bot.harness, {
				slug: "scribe",
				name: "Scribe",
				role: "Write things down.",
			});
			assert.match(
				(await sectionsOf(bot, scribe)).identity ?? "",
				/You are Scribe \(bot `scribe`\)/,
			);
			assert.match((await sectionsOf(bot, bot.root)).team ?? "", /^- scribe \(Scribe\)/m);

			const after = await updateBot(bot.harness, "scribe", { name: "  Quill  " });
			assert.equal(after.name, "Quill");
			assert.equal(after.slug, "scribe");
			assert.equal(after.role, before.role);
			assert.equal(after.conversationId, before.conversationId);
			assert.equal(after.createdAt, before.createdAt);

			assert.match(
				(await sectionsOf(bot, scribe)).identity ?? "",
				/You are Quill \(bot `scribe`\)/,
			);
			assert.match((await sectionsOf(bot, bot.root)).team ?? "", /^- scribe \(Quill\)/m);

			// The primary bot may be renamed too.
			await updateBot(bot.harness, "pi", { name: "Atlas" });
			assert.match((await sectionsOf(bot, bot.root)).identity ?? "", /You are Atlas \(bot `pi`\)/);
			assert.match((await sectionsOf(bot, scribe)).team ?? "", /^- pi \(Atlas\)/m);
		} finally {
			await bot.close();
		}
	});
});

test("rename is refused: empty, too long, another bot's name (any case; the slug-capital fallback counts), unknown bot", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", name: "Scribe", role: "Write." });
			await createBot(bot.harness, { slug: "scout", name: "", role: "Look." }); // shown as "Scout"
			await assert.rejects(updateBot(bot.harness, "scribe", { name: "   " }), BotNameError);
			await assert.rejects(
				updateBot(bot.harness, "scribe", { name: "n".repeat(BOT_NAME_MAX + 1) }),
				BotNameError,
			);
			await assert.rejects(
				updateBot(bot.harness, "scribe", { name: " pi bot " }),
				BotNameTakenError,
			);
			await assert.rejects(updateBot(bot.harness, "scribe", { name: "scout" }), BotNameTakenError);
			await assert.rejects(updateBot(bot.harness, "pi", { name: "SCRIBE" }), BotNameTakenError);
			await assert.rejects(updateBot(bot.harness, "ghost", { name: "X" }), /unknown bot "ghost"/);
			assert.equal((await botBySlug(bot.harness, "scribe"))?.name, "Scribe");
			// Its own name (another case) is fine, and the longest allowed name too.
			assert.equal((await updateBot(bot.harness, "scribe", { name: "SCRIBE" })).name, "SCRIBE");
			const longest = "n".repeat(BOT_NAME_MAX);
			assert.equal((await updateBot(bot.harness, "scribe", { name: longest })).name, longest);
		} finally {
			await bot.close();
		}
	});
});

test("two renames to the same name at once: exactly one wins", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "a", role: "A." });
			await createBot(bot.harness, { slug: "b", role: "B." });
			const results = await Promise.allSettled([
				updateBot(bot.harness, "a", { name: "Same" }),
				updateBot(bot.harness, "b", { name: "same" }),
			]);
			assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
		} finally {
			await bot.close();
		}
	});
});

test("pin / unpin persist across a reopen; hide / show too; pinned and hidden are one choice; pi is always on top", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const first = await openFauxBot(dataDir);
		await createBot(first.harness, { slug: "a", role: "A." });
		await createBot(first.harness, { slug: "b", role: "B." });
		await createBot(first.harness, { slug: "c", role: "C." });
		// New bots are neither pinned nor hidden: the fields are absent.
		assert.equal("pinnedAt" in ((await botBySlug(first.harness, "a")) ?? {}), false);
		assert.equal("hidden" in ((await botBySlug(first.harness, "a")) ?? {}), false);

		const pinnedB = await updateBot(first.harness, "b", { pinned: true });
		assert.ok(pinnedB.pinnedAt && pinnedB.pinnedAt > 0);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await updateBot(first.harness, "a", { pinned: true });
		// Pinning again keeps the first pin time (the order is the pin time).
		assert.equal(
			(await updateBot(first.harness, "b", { pinned: true })).pinnedAt,
			pinnedB.pinnedAt,
		);
		await updateBot(first.harness, "c", { hidden: true });

		// Hiding a pinned bot unpins it; pinning a hidden bot shows it.
		await updateBot(first.harness, "a", { hidden: true });
		assert.equal((await botBySlug(first.harness, "a"))?.pinnedAt, undefined);
		assert.equal((await botBySlug(first.harness, "a"))?.hidden, true);
		await updateBot(first.harness, "c", { pinned: true });
		assert.equal((await botBySlug(first.harness, "c"))?.hidden, undefined);
		assert.ok((await botBySlug(first.harness, "c"))?.pinnedAt);
		await assert.rejects(
			updateBot(first.harness, "b", { pinned: true, hidden: true }),
			/pinned and hidden/,
		);

		// The primary bot: never pinned or hidden; the opposite is a no-op.
		await assert.rejects(updateBot(first.harness, "pi", { pinned: true }), PrimaryBotError);
		await assert.rejects(updateBot(first.harness, "pi", { hidden: true }), PrimaryBotError);
		const pi = await updateBot(first.harness, "pi", { pinned: false, hidden: false });
		assert.equal(pi.pinnedAt, undefined);
		assert.equal(pi.hidden, undefined);
		await first.close();

		const second = await openFauxBot(dataDir);
		try {
			const bots = await listBots(second.harness);
			const state = Object.fromEntries(
				bots.map((b) => [b.slug, [b.pinnedAt !== undefined, b.hidden === true]]),
			);
			assert.deepEqual(state, {
				pi: [false, false],
				a: [false, true],
				b: [true, false],
				c: [true, false],
			});
			assert.equal(bots.find((b) => b.slug === "b")?.pinnedAt, pinnedB.pinnedAt);
			// Unpin and show again.
			await updateBot(second.harness, "b", { pinned: false });
			await updateBot(second.harness, "a", { hidden: false });
			assert.equal(Object.hasOwn((await botBySlug(second.harness, "b")) ?? {}, "pinnedAt"), false);
			assert.equal(Object.hasOwn((await botBySlug(second.harness, "a")) ?? {}, "hidden"), false);
			// Unpinning something that is not pinned is a no-op.
			await updateBot(second.harness, "b", { pinned: false });
		} finally {
			await second.close();
		}
	});
});

test("a hidden bot still works: it stays in the roster and answers ask_bot", {
	timeout: 30000,
}, async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			const { conversation: scribe } = await createBot(bot.harness, {
				slug: "scribe",
				name: "Scribe",
				role: "Write things down.",
			});
			await updateBot(bot.harness, "scribe", { hidden: true });
			assert.match((await sectionsOf(bot, bot.root)).team ?? "", /^- scribe \(Scribe\)/m);

			const step: FauxResponseStep = async (context): Promise<AssistantMessage> => {
				const last = context.messages.at(-1);
				const content = messageText(last);
				if (last?.role === "toolResult") return fauxAssistantMessage(`got: ${content}`);
				if (content === "ask")
					return call("ask_bot", { bot: "scribe", question: "are you there?", wait: true });
				return fauxAssistantMessage("hidden but here");
			};
			bot.faux.setResponses(Array.from({ length: 20 }, () => step));
			assert.equal((await run(bot.root, "ask")).status, "done");
			const page = await bot.root.commit(
				(tx) => tx.scanEntries({ conversationId: bot.root.id }, 50, undefined),
				ctx,
			);
			const result = page.items.find((entry) => entry.model?.[0]?.role === "toolResult");
			assert.match(messageText(result?.model?.[0]), /bot scribe answered .*hidden but here/s);
			assert.equal((await run(scribe, "direct")).status, "done");
		} finally {
			await bot.close();
		}
	});
});

test("a deleted bot's slug comes back neither pinned, hidden nor renamed", async () => {
	await withDataDir(async (dataDir) => {
		const bot = await openFauxBot(dataDir);
		try {
			await createBot(bot.harness, { slug: "scribe", name: "Old", role: "Old." });
			await updateBot(bot.harness, "scribe", { pinned: true });
			await deleteBot(bot, "scribe");
			const { bot: fresh } = await createBot(bot.harness, { slug: "scribe", role: "New." });
			assert.equal(fresh.name, "scribe");
			assert.equal(fresh.pinnedAt, undefined);
			await updateBot(bot.harness, "scribe", { hidden: true });
			await deleteBot(bot, "scribe");
			const { bot: again } = await createBot(bot.harness, { slug: "scribe", role: "New." });
			assert.equal(again.hidden, undefined);
		} finally {
			await bot.close();
		}
	});
});

test("old registry data (no pinnedAt / hidden) loads: list, API, and a first pin works", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", role: "Scout.", name: "Scout" });
		// A record written before M2.6 simply lacks both fields (createBot never writes them): that is the old shape.
		const record = await botBySlug(h.bot.harness, "scout");
		assert.deepEqual(Object.keys(record ?? {}).sort(), [
			"allowHosts",
			"conversationId",
			"createdAt",
			"name",
			"role",
			"slug",
		]);
		const list = (await h.get("/api/bots")).json.bots;
		for (const entry of list) {
			assert.equal(entry.pinned, false);
			assert.equal(entry.pinnedAt, null);
			assert.equal(entry.hidden, false);
		}
		assert.equal(
			(await h.request("PATCH", "/api/bots/scout", { body: { pinned: true } })).status,
			200,
		);
	});
});

test("PATCH /api/bots/:slug: rename, pin, hide, with the right refusals and the same CSRF rules as every mutation", {
	timeout: 30000,
}, async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", role: "Scout.", name: "Scout" });
		await h.post("/api/bots", { slug: "rex", role: "Rex.", name: "Rex" });
		const patch = (slug: string, body: unknown) =>
			h.request("PATCH", `/api/bots/${slug}`, { body });
		const bots = async () =>
			Object.fromEntries(
				(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => [b.slug, b]),
			);

		// Rename: the list shows it; slug and role unchanged; trimmed.
		const renamed = await patch("scout", { name: "  Scout Two  " });
		assert.equal(renamed.status, 200);
		assert.equal(renamed.json.bot.name, "Scout Two");
		assert.equal(renamed.json.bot.slug, "scout");
		assert.equal((await bots()).scout.name, "Scout Two");
		assert.equal((await bots()).scout.role, "Scout.");
		assert.equal(
			(await patch("pi", { name: "Atlas" })).status,
			200,
			"the primary bot may be renamed",
		);
		assert.equal((await bots()).pi.name, "Atlas");

		// Name refusals.
		assert.equal((await patch("scout", { name: "" })).status, 400);
		assert.equal((await patch("scout", { name: "   " })).status, 400);
		assert.equal((await patch("scout", { name: "n".repeat(MAX_NAME_CHARS + 1) })).status, 400);
		assert.equal((await patch("scout", { name: 5 })).status, 400);
		const taken = await patch("scout", { name: "rex" });
		assert.equal(taken.status, 409);
		assert.equal(taken.json.error, "Another bot already uses this name.");
		assert.equal((await bots()).scout.name, "Scout Two", "a refused rename changes nothing");

		// Pin / unpin; order is the pin time.
		const first = await patch("rex", { pinned: true });
		assert.equal(first.status, 200);
		assert.equal(first.json.bot.pinned, true);
		assert.ok(first.json.bot.pinnedAt > 0);
		assert.equal(first.json.bot.hidden, false);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await patch("scout", { pinned: true });
		assert.ok((await bots()).scout.pinnedAt > (await bots()).rex.pinnedAt);
		assert.equal((await patch("rex", { pinned: false })).json.bot.pinned, false);
		assert.equal((await bots()).rex.pinnedAt, null);

		// Hide / show; hiding unpins.
		const hidden = await patch("scout", { hidden: true });
		assert.equal(hidden.json.bot.hidden, true);
		assert.equal(hidden.json.bot.pinned, false);
		assert.equal((await patch("scout", { hidden: false })).json.bot.hidden, false);

		// The primary bot: not pinned, not hidden (403); the opposite is fine.
		assert.equal((await patch("pi", { hidden: true })).status, 403);
		assert.equal((await patch("pi", { pinned: true })).status, 403);
		assert.equal((await patch("pi", { hidden: false, pinned: false })).status, 200);
		assert.equal((await bots()).pi.hidden, false);
		assert.equal((await bots()).pi.pinned, false);

		// Other refusals.
		assert.equal((await patch("ghost", { name: "X" })).status, 404);
		assert.equal((await patch("scout", {})).status, 400, "nothing to change");
		assert.equal(
			(await patch("scout", { slug: "other" })).status,
			400,
			"the address cannot change",
		);
		assert.equal(
			(await patch("scout", { conversationId: 1 })).status,
			400,
			"only name, role, pinned and hidden can change (role: About)",
		);
		assert.equal((await patch("scout", { pinned: "yes" })).status, 400);
		assert.equal((await patch("scout", { hidden: 1 })).status, 400);
		assert.equal((await patch("scout", { pinned: true, hidden: true })).status, 400);

		// Auth, Origin and JSON rules like every mutation.
		assert.equal(
			(await h.request("PATCH", "/api/bots/scout", { body: { name: "X" }, cookie: false })).status,
			401,
		);
		assert.equal(
			(await h.request("PATCH", "/api/bots/scout", { body: { name: "X" }, proper: false })).status,
			403,
		);
		assert.equal(
			(
				await h.request("PATCH", "/api/bots/scout", {
					body: { name: "X" },
					headers: { Origin: "http://evil.example" },
				})
			).status,
			403,
		);
		assert.equal(
			(
				await h.request("PATCH", "/api/bots/scout", {
					raw: '{"name":"X"}',
					headers: { "Content-Type": "text/plain" },
				})
			).status,
			415,
		);
		assert.equal((await bots()).scout.name, "Scout Two");
		assert.equal((await h.request("PATCH", "/api/bots")).status, 405);
	});
});

test("PATCH /api/bots/:slug {avatar}: a valid pick is stored and listed, null resets, junk is 400, unknown bot 404, the primary bot may change it", {
	timeout: 30000,
}, async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", role: "Scout.", name: "Scout" });
		const patch = (slug: string, body: unknown) =>
			h.request("PATCH", `/api/bots/${slug}`, { body });
		const listed = async (slug: string) =>
			(await h.get("/api/bots")).json.bots.find((b: { slug: string }) => b.slug === slug);
		assert.equal((await listed("scout")).avatar, undefined, "no avatar until one is picked");

		const picked = await patch("scout", { avatar: { shape: "heart", color: 5 } });
		assert.equal(picked.status, 200);
		assert.deepEqual(picked.json.bot.avatar, { shape: "heart", color: 5 });
		assert.deepEqual((await listed("scout")).avatar, { shape: "heart", color: 5 }, "persisted");
		assert.equal((await listed("scout")).name, "Scout", "nothing else changed");

		// Refusals change nothing.
		for (const avatar of [
			{ shape: "square", color: 1 },
			{ shape: "heart", color: 12 },
			{ shape: "heart", color: 1.5 },
			{ shape: "heart", color: "1" },
			{ shape: "heart" },
			"heart",
			[],
		]) {
			assert.equal((await patch("scout", { avatar })).status, 400, JSON.stringify(avatar));
		}
		assert.deepEqual((await listed("scout")).avatar, { shape: "heart", color: 5 });
		assert.equal((await patch("ghost", { avatar: { shape: "heart", color: 1 } })).status, 404);

		// The primary bot may change its avatar (unlike pin/hide).
		assert.equal((await patch("pi", { avatar: { shape: "cloud", color: 2 } })).status, 200);
		assert.deepEqual((await listed("pi")).avatar, { shape: "cloud", color: 2 });

		// null = reset: the stored avatar is gone.
		const reset = await patch("scout", { avatar: null });
		assert.equal(reset.status, 200);
		assert.equal(reset.json.bot.avatar, undefined);
		assert.equal((await listed("scout")).avatar, undefined);
		assert.equal((await patch("pi", { avatar: null })).status, 200);
		assert.equal((await listed("pi")).avatar, undefined);
	});
});

test("CLI /bot rename <slug> <new name>: renames (spaces allowed), refuses unknown, taken and empty names; `rename` is a reserved address", async () => {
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
			await createBot(bot.harness, { slug: "scribe", name: "Scribe", role: "Scribe." });
			await session.handleLine("/bot rename scribe Quill Pen");
			assert.equal((await botBySlug(bot.harness, "scribe"))?.name, "Quill Pen");
			assert.match(lines.join("\n"), /scribe is now named Quill Pen/);
			await session.handleLine("/bot rename pi Atlas");
			assert.equal((await botBySlug(bot.harness, "pi"))?.name, "Atlas");
			await assert.rejects(
				session.handleLine("/bot rename scribe atlas"),
				/already uses this name/,
			);
			await assert.rejects(session.handleLine("/bot rename ghost X"), /unknown bot/);
			await assert.rejects(session.handleLine("/bot rename scribe"), /usage: \/bot rename/);
			await assert.rejects(session.handleLine("/bot rename"), /usage: \/bot rename/);
			await assert.rejects(createBot(bot.harness, { slug: "rename", role: "x" }), /reserved/);
		} finally {
			await session.detach();
			await bot.close();
		}
	});
});

test("a new bot cannot take a name another bot shows: core, API 409 and CLI, same rule and words as rename", {
	timeout: 30000,
}, async () => {
	await withServer(async (h) => {
		const taken = "Another bot already uses this name.";
		await h.post("/api/bots", { slug: "scribe", role: "Write.", name: "Scribe" });
		await h.post("/api/bots", { slug: "scout", role: "Look." }); // no name: shown as "Scout"

		// API: trimmed, any case, the slug-capital fallback and the primary bot's name all count.
		for (const name of ["scribe", "  SCRIBE ", "Scout", "pi bot"]) {
			const reply = await h.post("/api/bots", { slug: "fresh", role: "x", name });
			assert.equal(reply.status, 409, name);
			assert.equal(reply.json.error, taken);
		}
		assert.equal(
			(await h.post("/api/bots", { slug: "scout2", role: "x", name: "scout" })).status,
			409,
		);
		// No name given: the slug is the name, and a slug that equals another bot's name is refused too.
		await h.post("/api/bots", { slug: "other", role: "x", name: "Quill" });
		assert.equal((await h.post("/api/bots", { slug: "quill", role: "x" })).status, 409);
		assert.deepEqual(
			(await h.get("/api/bots")).json.bots.map((b: { slug: string }) => b.slug),
			["pi", "scribe", "scout", "other"],
			"a refused create leaves nothing behind",
		);
		assert.equal(
			(await h.post("/api/bots", { slug: "fresh", role: "x", name: "Fresh" })).status,
			201,
		);

		// Core: the same error type as rename; two creators of one name at once, exactly one wins.
		await assert.rejects(
			createBot(h.bot.harness, { slug: "again", role: "x", name: "scribe" }),
			BotNameTakenError,
		);
		const race = await Promise.allSettled([
			createBot(h.bot.harness, { slug: "r1", role: "x", name: "Racer" }),
			createBot(h.bot.harness, { slug: "r2", role: "x", name: "racer" }),
		]);
		assert.deepEqual(race.map((r) => r.status).sort(), ["fulfilled", "rejected"]);

		// CLI: `/bot new <slug>` names the bot by its slug.
		const session = new CliSession({
			bot: h.bot,
			models: createBotModels(fileCredentialStore(`${h.dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await assert.rejects(
			session.handleLine("/bot new quill Quill things"),
			/Another bot already uses this name/,
		);
		await session.handleLine("/bot new unique Unique things");
		assert.equal((await botBySlug(h.bot.harness, "unique"))?.name, "unique");
	});
});
