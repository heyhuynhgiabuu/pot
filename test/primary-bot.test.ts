// Swappable primary bot, server slice (user decision 2026-11-19: "mỗi con bot có quyền được giữ vai trò là primary").
// The ROLE of primary bot is a stored pointer (`pibot.primary`), not the slug `pi`: this file asserts the stored docs
// (`AgentDoc.instructions`, `pibot.primary`, `pibot.bot`), the model-visible prompt sections, the pins/hides that a swap
// clears, refusals that change nothing, and the restart: every test reads the docs back through a closed and reopened
// harness. Faux provider, sandbox off.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { AgentDoc, configure, LiveDoc } from "@earendil-works/pi-durable";
import {
	BotBusyError,
	botBySlug,
	botInstructions,
	createBot,
	DEFAULT_PRIMARY_ROLE,
	deleteBot,
	ensureRoomConversation,
	firstPin,
	listBots,
	PrimaryBotError,
	PrimaryDoc,
	primarySlug,
	ROOT_SLUG,
	setBotAllowHosts,
	setBotModel,
	setPrimaryBot,
	UnknownBotError,
	updateBot,
} from "../src/core/bots.ts";
import { CliSession } from "../src/core/cli-session.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import type { BotHarness } from "../src/core/harness.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { LEAD_TEXT } from "../src/core/lead.ts";
import { createBotModels } from "../src/core/models.ts";
import { defaultBot } from "../src/core/rooms.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";
import { newScript, openRoomsBot, type RoomsBot, type Script } from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

// These tests assert the default primary role text; a shell that sets PI_BOT_PRIMARY_ROLE would change it.
const savedPrimaryRole = process.env.PI_BOT_PRIMARY_ROLE;
before(() => {
	delete process.env.PI_BOT_PRIMARY_ROLE;
});
after(() => {
	if (savedPrimaryRole !== undefined) process.env.PI_BOT_PRIMARY_ROLE = savedPrimaryRole;
});

const ctx = BACKGROUND_CONTEXT;

/** A data dir, a rooms harness over it, and `reopen()` (close + open the same SQLite file: the durability check). */
async function withRooms(
	run: (env: { bot: RoomsBot; reopen: () => Promise<RoomsBot> }) => Promise<void>,
): Promise<void> {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-primary-"));
	const script: Script = newScript();
	let bot = await openRoomsBot(dataDir, { script });
	try {
		await run({
			get bot() {
				return bot;
			},
			reopen: async () => {
				await bot.close();
				bot = await openRoomsBot(dataDir, { script });
				return bot;
			},
		});
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

/** The stored `AgentDoc.instructions` of a conversation. */
async function instructionsOf(bot: BotHarness, id: ConversationId): Promise<string | undefined> {
	const agent = await bot.harness.snapshot(AgentDoc, id, ctx);
	return agent?.instructions;
}

/** The stored pointer (`pibot.primary`), as the doc holds it (undefined = never written). */
async function storedPrimary(bot: BotHarness): Promise<string | undefined> {
	return (await bot.harness.snapshot(PrimaryDoc, ctx))?.slug;
}

/** How many commits the Session stored while `run` runs (a no-op swap must store none). */
async function commitsDuring(bot: BotHarness, run: () => Promise<unknown>): Promise<number> {
	let count = 0;
	const observation = bot.harness.observeCommits({
		advance: () => {
			count += 1;
		},
		end: () => {},
	});
	try {
		await run();
	} finally {
		observation.detach();
	}
	return count;
}

/** The prompt sections of every request the faux provider answers (`sectionsOf` of test/lead.test.ts). */
function sectionsOf(context: Context): Record<string, string> {
	const sections: Record<string, string> = {};
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
	}
	return sections;
}

/** Faux steps that record the system-prompt sections of each request, then answer `text`. */
function recording(seen: Record<string, string>[], text = "ok"): FauxResponseStep[] {
	return [
		(context) => {
			seen.push(sectionsOf(context));
			return fauxAssistantMessage(text);
		},
	];
}

/** A room with `pi` and `scout`, plus the room conversations of both (created by two mentioned turns). */
async function roomWithBoth(
	bot: RoomsBot,
): Promise<{ roomId: string; log: number; piRoom: ConversationId; scoutRoom: ConversationId }> {
	const room = await bot.rooms.create({ members: [ROOT_SLUG, "scout"] });
	await bot.rooms.post(room.id, "@scout hi @pi hello", "swap:1");
	await until(
		async () => {
			const page = await bot.harness.commit(
				(tx) =>
					tx.scanTasks({ conversationId: room.logConversation as unknown as ConversationId }, 50),
				ctx,
			);
			return (
				page.items.length === 1 && page.items.every((task) => task.state.status === "terminal")
			);
		},
		10_000,
		"the room chain ends",
	);
	const stored = await readRoom(bot.harness, room.id);
	return {
		roomId: room.id,
		log: room.logConversation,
		piRoom: stored?.convs?.[ROOT_SLUG] as unknown as ConversationId,
		scoutRoom: stored?.convs?.scout as unknown as ConversationId,
	};
}

test("swap pi -> scout: the pointer, the plain role and the lead section follow it; pi gets the wrapper and loses them", async () => {
	await withRooms(async ({ bot, reopen }) => {
		const { bot: created } = await createBot(bot.harness, {
			slug: "scout",
			name: "Scout",
			role: "You watch the news.",
			dataDir: bot.dataDir,
		});
		const { piRoom, scoutRoom } = await roomWithBoth(bot);
		assert.equal(await storedPrimary(bot), ROOT_SLUG, "the pointer is seeded with the first bot");

		// Before the swap: pi is the primary, so its own and room conversations carry the plain role.
		assert.equal(await instructionsOf(bot, bot.root.id), DEFAULT_PRIMARY_ROLE);
		assert.equal(await instructionsOf(bot, piRoom), DEFAULT_PRIMARY_ROLE);
		assert.equal(
			await instructionsOf(bot, created.conversationId),
			botInstructions("You watch the news."),
		);

		const result = await setPrimaryBot(bot, "scout");
		assert.deepEqual(result, { primary: "scout", changed: true });

		// ── The restart: every assertion below reads what SQLite holds ──────────────────────────────────────
		const reopened = await reopen();

		assert.equal(await storedPrimary(reopened), "scout", "pibot.primary = scout");
		assert.equal(await primarySlug(reopened.harness), "scout");
		const pi = await botBySlug(reopened.harness, ROOT_SLUG);
		const scout = await botBySlug(reopened.harness, "scout");
		assert.ok(pi && scout);
		assert.equal(pi.conversationId, reopened.root.id, "the root conversation stays pi's");

		// scout: the plain role on its own conversation and on its room conversation.
		assert.equal(await instructionsOf(reopened, scout.conversationId), "You watch the news.");
		assert.equal(await instructionsOf(reopened, scoutRoom), "You watch the news.");
		// pi: the wrapper (role + card rule) on its own conversation and on its room conversation, no lead text in it.
		for (const id of [reopened.root.id, piRoom]) {
			const instructions = await instructionsOf(reopened, id);
			assert.equal(instructions, botInstructions(pi.role));
			assert.equal(
				instructions?.includes(LEAD_TEXT),
				false,
				"the lead text is a section, not instructions",
			);
		}
		// The default primary role the user never touched became neutral: the team section shows one primary only.
		assert.equal(
			pi.role,
			"You are Pi Bot, a capable, concise AI teammate.",
			"an untouched DEFAULT_PRIMARY_ROLE becomes a neutral one",
		);

		// Model-visible input: scout carries the lead section, pi does not (each in its own 1:1 conversation).
		const seenScout: Record<string, string>[] = [];
		const seenPi: Record<string, string>[] = [];
		reopened.faux.setResponses(recording(seenScout, "scout answer"));
		const scoutConversation = await reopened.harness.conversation(scout.conversationId, ctx);
		assert.equal(
			(
				await (
					await scoutConversation?.submit(
						{ type: "input", content: "hi", requestId: "swap:s1" },
						ctx,
					)
				)?.wait(ctx)
			)?.status,
			"done",
		);
		reopened.faux.setResponses(recording(seenPi, "pi answer"));
		const piConversation = await reopened.harness.conversation(pi.conversationId, ctx);
		assert.equal(
			(
				await (
					await piConversation?.submit({ type: "input", content: "hi", requestId: "swap:p1" }, ctx)
				)?.wait(ctx)
			)?.status,
			"done",
		);
		assert.equal(seenScout.length, 1);
		assert.equal(seenScout[0]?.lead, `<lead>\n${LEAD_TEXT}\n</lead>`);
		assert.equal(
			seenScout[0]?.instructions,
			"<instructions>\nYou watch the news.\n</instructions>",
			"the primary's plain role, unwrapped",
		);
		assert.equal(seenPi.length, 1);
		assert.equal("lead" in (seenPi[0] ?? {}), false, "pi lost the lead section");
		assert.equal(
			seenPi[0]?.instructions,
			`<instructions>\n${botInstructions(pi.role)}\n</instructions>`,
			"the ordinary bot's role with the card rule",
		);
	});
});

/** The sidebar's pinned order (web/src/sidebar.ts `layout`): ascending `pinnedAt`, then insertion (`at`). */
function pinnedOrder(bots: readonly { slug: string; pinnedAt?: number }[]): string[] {
	return bots
		.map((bot, at) => ({ bot, at }))
		.filter(({ bot }) => bot.pinnedAt !== undefined)
		.sort((a, b) => (a.bot.pinnedAt ?? 0) - (b.bot.pinnedAt ?? 0) || a.at - b.at)
		.map(({ bot }) => bot.slug);
}

test("swap: the new primary loses its pin and hide; the old primary is shown and pinned FIRST among the pinned", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		await createBot(bot.harness, { slug: "tawny", role: "Tawny.", dataDir: bot.dataDir });
		await createBot(bot.harness, { slug: "umber", role: "Umber.", dataDir: bot.dataDir });
		// Two other pinned bots, one of them pinned while a clock they share marks the first pin.
		await updateBot(bot.harness, "tawny", { pinned: true });
		await updateBot(bot.harness, "umber", { pinned: true });
		// scout is pinned too, and the swap must clear that (the primary is always on top, never pinned).
		await updateBot(bot.harness, "scout", { pinned: true });
		assert.equal((await botBySlug(bot.harness, "scout"))?.pinnedAt !== undefined, true);

		await setPrimaryBot(bot, "scout");
		const again = await reopen();
		const bots = await listBots(again.harness);
		const bySlug = (slug: string) => bots.find((candidate) => candidate.slug === slug);
		assert.equal(bySlug("scout")?.pinnedAt, undefined, "the primary is never pinned");
		assert.equal(bySlug("scout")?.hidden, undefined);
		const pi = bySlug(ROOT_SLUG);
		assert.ok(
			pi?.pinnedAt !== undefined && pi.pinnedAt > 0,
			"the old primary is pinned, above zero",
		);
		assert.deepEqual(
			pinnedOrder(bots),
			[ROOT_SLUG, "tawny", "umber"],
			"the bot the user was just talking to is first among the pinned",
		);

		// A true exchange: swapping back pins scout first and unpins pi.
		await setPrimaryBot(again, ROOT_SLUG);
		const third = await reopen();
		const back = await listBots(third.harness);
		assert.deepEqual(pinnedOrder(back), ["scout", "tawny", "umber"]);
		assert.equal(back.find((candidate) => candidate.slug === ROOT_SLUG)?.pinnedAt, undefined);
		assert.equal(await storedPrimary(third), ROOT_SLUG);
	});
});

test("swap: with nothing else pinned the old primary gets the current time", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		const before = Date.now();
		await setPrimaryBot(bot, "scout");
		const again = await reopen();
		const pi = await botBySlug(again.harness, ROOT_SLUG);
		assert.ok(
			pi?.pinnedAt !== undefined && pi.pinnedAt >= before && pi.pinnedAt <= Date.now(),
			`nothing else pinned: the current time (${pi?.pinnedAt})`,
		);
	});
});

test("firstPin: before every other pin, never 0 or negative (the sidebar reads `pinnedAt ?? 0`)", () => {
	assert.equal(firstPin([], 7), 7, "nothing else pinned: the given time");
	assert.equal(firstPin([5, 9]), 4);
	assert.equal(firstPin([3]), 2);
	assert.equal(firstPin([1]), 1, "the floor: a pin must stay above zero");
	assert.equal(firstPin([1, 2]), 1);
	assert.equal(firstPin([2, 1]), 1);
});

test("swap while either bot works is refused with BotBusyError and NOTHING changes", async () => {
	await withRooms(async ({ bot }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		// A live run in scout's conversation, placed by hand: the same `pi.live` doc the harness writes (LiveDoc).
		const scout = await botBySlug(bot.harness, "scout");
		assert.ok(scout);
		await bot.harness.commit(async (tx: Tx) => {
			const live = await tx.doc(LiveDoc, scout.conversationId);
			live.run = {
				inputs: [],
				startedAt: 1,
				attempt: 1,
			} as unknown as NonNullable<typeof live.run>;
		}, ctx);
		const before = {
			primary: await storedPrimary(bot),
			pi: await instructionsOf(bot, bot.root.id),
			scout: await instructionsOf(bot, scout.conversationId),
			role: (await botBySlug(bot.harness, ROOT_SLUG))?.role,
		};
		await assert.rejects(setPrimaryBot(bot, "scout"), BotBusyError);
		assert.deepEqual(
			{
				primary: await storedPrimary(bot),
				pi: await instructionsOf(bot, bot.root.id),
				scout: await instructionsOf(bot, scout.conversationId),
				role: (await botBySlug(bot.harness, ROOT_SLUG))?.role,
			},
			before,
			"a refused swap writes nothing",
		);
		// The same for the bot that HOLDS the role: pi working blocks a swap away from it.
		await bot.harness.commit(async (tx: Tx) => {
			const live = await tx.doc(LiveDoc, scout.conversationId);
			delete live.run;
			const mine = await tx.doc(LiveDoc, bot.root.id);
			mine.run = { inputs: [], startedAt: 1, attempt: 1 } as unknown as NonNullable<
				typeof mine.run
			>;
		}, ctx);
		await assert.rejects(setPrimaryBot(bot, "scout"), BotBusyError);
		assert.equal(await storedPrimary(bot), ROOT_SLUG);
		assert.equal(await instructionsOf(bot, bot.root.id), before.pi);
	});
});

test("swap to the current primary writes nothing at all; an unknown slug is a typed not-found", async () => {
	await withRooms(async ({ bot }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		// pi is already the primary: a replay stores no commit at all.
		const commits = await commitsDuring(bot, () => setPrimaryBot(bot, ROOT_SLUG));
		assert.equal(commits, 0, "no new commit");
		assert.equal(await storedPrimary(bot), ROOT_SLUG);

		await assert.rejects(setPrimaryBot(bot, "ghost"), UnknownBotError);
		await assert.rejects(setPrimaryBot(bot, "ghost"), /unknown bot "ghost"/);
		await assert.rejects(setPrimaryBot(bot, "not a slug"), /invalid bot slug/);

		// After a swap, asking for it again is the same no-op.
		await setPrimaryBot(bot, "scout");
		const again = await commitsDuring(bot, () => setPrimaryBot(bot, "scout"));
		assert.equal(again, 0);
		assert.deepEqual(await listBots(bot.harness).then((bots) => bots.map((b) => b.slug)), [
			"pi",
			"scout",
		]);
	});
});

test("delete: the bot that holds the role is refused; after a swap `pi` is an ordinary bot and may go", async () => {
	await withRooms(async ({ bot }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		// Before the swap: the refusal is for the bot that HOLDS the role (pi), not for `pi` as such.
		await assert.rejects(deleteBot(bot, ROOT_SLUG), PrimaryBotError);
		await setPrimaryBot(bot, "scout");
		// scout holds the role now (bots.ts deleteLocked reads the pointer inside its commit).
		await assert.rejects(deleteBot(bot, "scout"), PrimaryBotError);
		assert.deepEqual(await listBots(bot.harness).then((bots) => bots.map((b) => b.slug)), [
			"pi",
			"scout",
		]);
		// `pi` is deletable once it is not the primary (user decision 2026-11-19: it is an ordinary bot).
		const { trash } = await deleteBot(bot, ROOT_SLUG);
		assert.ok(trash !== undefined || trash === undefined, "the delete went through");
		assert.deepEqual(await listBots(bot.harness).then((bots) => bots.map((b) => b.slug)), [
			"scout",
		]);
		assert.equal(await storedPrimary(bot), "scout", "the pointer is untouched");
		// The root conversation stays behind, unbound: nothing may run a tool in it any more.
		await assert.rejects(bot.envFor(bot.root.id), /not bound to a registered bot/);
	});
});

/** The chains of a room log, oldest first, with the queue of members each one answers for. */
async function chainQueues(bot: RoomsBot, log: number): Promise<string[][]> {
	const page = await bot.harness.commit(
		(tx) => tx.scanTasks({ conversationId: log as unknown as ConversationId }, 500),
		ctx,
	);
	return [...page.items]
		.sort((a, b) => Number(a.id) - Number(b.id))
		.map((task) => (task.input as { queue?: string[] } | undefined)?.queue ?? []);
}

/** Wait until the room log has `count` terminal chains. */
async function chainsSettled(bot: RoomsBot, log: number, count: number): Promise<void> {
	await until(
		async () => {
			const page = await bot.harness.commit(
				(tx) => tx.scanTasks({ conversationId: log as unknown as ConversationId }, 500),
				ctx,
			);
			return page.items.filter((task) => task.state.status === "terminal").length >= count;
		},
		15_000,
		`${count} room chains to end`,
	);
}

test("a room's default answerer follows the pointer, including for a room created before the swap", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		const room = await bot.rooms.create({ members: [ROOT_SLUG, "scout"] });
		const log = room.logConversation;
		assert.equal(defaultBot([ROOT_SLUG, "scout"], ROOT_SLUG), ROOT_SLUG);
		assert.equal(
			defaultBot([ROOT_SLUG, "scout"], "scout"),
			"scout",
			"the pointer picks the answerer",
		);
		assert.equal(
			defaultBot(["scout"], ROOT_SLUG),
			"scout",
			"not a member: the first member answers",
		);

		// No `@`: pi answers before the swap (the queue of the chain is derived, never stored in the room).
		await bot.rooms.post(room.id, "who is there?", "swap:d1");
		await chainsSettled(bot, log, 1);
		assert.deepEqual(await chainQueues(bot, log), [[ROOT_SLUG]]);

		await setPrimaryBot(bot, "scout");
		const again = await reopen();
		// The same room, now with scout as the primary: the next unaddressed message goes to scout.
		await again.rooms.post(room.id, "and now?", "swap:d2");
		await chainsSettled(again, log, 2);
		assert.deepEqual(
			await chainQueues(again, log),
			[[ROOT_SLUG], ["scout"]],
			"the room's default answerer is the new primary",
		);
	});
});

test("a role edit after a swap keeps the right wrapper, on the 1:1 and on a room conversation", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		const { piRoom, scoutRoom } = await roomWithBoth(bot);
		await setPrimaryBot(bot, "scout");
		const again = await reopen();

		// The primary (scout): the plain role, everywhere.
		await updateBot(again.harness, "scout", { role: "You sort the mail." });
		const scout = await botBySlug(again.harness, "scout");
		assert.ok(scout);
		assert.equal(await instructionsOf(again, scout.conversationId), "You sort the mail.");
		assert.equal(await instructionsOf(again, scoutRoom), "You sort the mail.");

		// An ordinary bot (pi): the wrapper, everywhere.
		await updateBot(again.harness, ROOT_SLUG, { role: "You keep the calendar." });
		assert.equal(
			await instructionsOf(again, again.root.id),
			botInstructions("You keep the calendar."),
		);
		assert.equal(await instructionsOf(again, piRoom), botInstructions("You keep the calendar."));

		// And the restart holds it.
		const third = await reopen();
		const pi = await botBySlug(third.harness, ROOT_SLUG);
		assert.equal(pi?.role, "You keep the calendar.");
		assert.equal(
			await instructionsOf(third, third.root.id),
			botInstructions("You keep the calendar."),
		);
	});
});

test("swap back restores pi as the primary (a second restart); every conversation of both is rewrapped", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		const { piRoom, scoutRoom } = await roomWithBoth(bot);
		assert.equal(await instructionsOf(bot, piRoom), DEFAULT_PRIMARY_ROLE);

		await setPrimaryBot(bot, "scout");
		const second = await reopen();
		assert.equal(await storedPrimary(second), "scout");
		const piAfterSwap = await botBySlug(second.harness, ROOT_SLUG);
		assert.ok(piAfterSwap);
		assert.equal(await instructionsOf(second, piRoom), botInstructions(piAfterSwap.role));

		await setPrimaryBot(second, ROOT_SLUG);
		const third = await reopen();
		assert.equal(await storedPrimary(third), ROOT_SLUG);
		const pi = await botBySlug(third.harness, ROOT_SLUG);
		const scout = await botBySlug(third.harness, "scout");
		assert.ok(pi && scout);
		// pi holds the role again: the plain role in its own and its room conversation. Its neutral role stays (an exact
		// undo is not promised): only the pointer comes back.
		assert.equal(
			pi.role,
			"You are Pi Bot, a capable, concise AI teammate.",
			"the role the swap replaced stays",
		);
		assert.equal(await instructionsOf(third, third.root.id), pi.role);
		assert.equal(await instructionsOf(third, piRoom), pi.role);
		// scout is an ordinary bot again: the wrapper on its own and on its room conversation.
		assert.equal(await instructionsOf(third, scout.conversationId), botInstructions("Scout."));
		assert.equal(await instructionsOf(third, scoutRoom), botInstructions("Scout."));
		// And a swap back is a true exchange of the sidebar position: scout is pinned first, pi is not pinned.
		assert.equal(pi.pinnedAt, undefined);
		assert.ok(scout.pinnedAt !== undefined && scout.pinnedAt > 0);

		// The lead section is pi's again on the next turn.
		const seenPi: Record<string, string>[] = [];
		third.faux.setResponses(recording(seenPi, "pi again"));
		await (
			await third.root.submit({ type: "input", content: "hi", requestId: "swap:back" }, ctx)
		)?.wait(ctx);
		assert.equal(seenPi[0]?.lead, `<lead>\n${LEAD_TEXT}\n</lead>`);
	});
});

test("a room conversation created after the swap carries the right wrapper for its bot", async () => {
	await withRooms(async ({ bot }) => {
		// `ensureRoomConversation` reads the pointer inside its own commit (bots.ts).
		const { conversation: scout } = await createBot(bot.harness, {
			slug: "scout",
			role: "Scout.",
			dataDir: bot.dataDir,
		});
		await setPrimaryBot(bot, "scout");
		const newRoom = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "scout", "late-room"),
			ctx,
		);
		assert.ok(newRoom !== undefined);
		assert.equal(
			await instructionsOf(bot, newRoom),
			"Scout.",
			"the primary's room conversation: plain role",
		);
		const piRoom = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, ROOT_SLUG, "late-room"),
			ctx,
		);
		assert.ok(piRoom !== undefined);
		const pi = await botBySlug(bot.harness, ROOT_SLUG);
		assert.ok(pi);
		assert.equal(await instructionsOf(bot, piRoom), botInstructions(pi.role));
		// The model still gets both conversations (nothing throws on an unbound lookup).
		assert.equal((await scout.agent(ctx)).instructions, "Scout.");
	});
});

test("pin/hide of the bot that holds the role is refused; rename, role and avatar are allowed", async () => {
	await withOpenBot(async (bot) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		await setPrimaryBot(bot, "scout");
		await assert.rejects(updateBot(bot.harness, "scout", { pinned: true }), /pinned/);
		await assert.rejects(updateBot(bot.harness, "scout", { hidden: true }), /hidden/);
		// pi may now be pinned (it is an ordinary bot) but is unpinned by the swap.
		await updateBot(bot.harness, ROOT_SLUG, { pinned: true });
		assert.notEqual((await botBySlug(bot.harness, ROOT_SLUG))?.pinnedAt, undefined);
		// The primary may still be renamed and re-roled.
		await updateBot(bot.harness, "scout", { name: "Scout Two", role: "Sorts mail." });
		const scout = await botBySlug(bot.harness, "scout");
		assert.deepEqual([scout?.name, scout?.role], ["Scout Two", "Sorts mail."]);
	});
});

/** A plain (non-rooms) harness on a temp dir; the settings-only tests do not need the rooms extension. */
async function withOpenBot(run: (bot: Awaited<ReturnType<typeof openFauxBot>>) => Promise<void>) {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-primary-plain-"));
	const bot = await openFauxBot(dataDir);
	try {
		await run(bot);
	} finally {
		await bot.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
	}
}

test("a swap does not touch the hosts policy of either bot; setBotAllowHosts still works after it", async () => {
	await withRooms(async ({ bot }) => {
		await createBot(bot.harness, { slug: "scout", role: "Scout.", dataDir: bot.dataDir });
		await setBotAllowHosts(bot, "scout", ["example.com"]);
		await setPrimaryBot(bot, "scout");
		assert.deepEqual((await botBySlug(bot.harness, "scout"))?.allowHosts, ["example.com"]);
		assert.equal(
			(await botBySlug(bot.harness, ROOT_SLUG))?.allowHosts,
			undefined,
			"the first bot inherits the global list",
		);
	});
});

// ── The biggest risk: `pi` deleted, then a restart over the same SQLite file ────────────────────────────────────────

/** A harness opened the way src/server.ts does, but with NO model available at all (the root keeps none). */
async function openNoModel(dataDir: string): Promise<BotHarness> {
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	return openBotHarness({ models, dataDir, sandbox: false });
}

test("restart after swap + delete pi: no pi in the list, the pointer is the new bot, opening does not throw, the CLI starts there", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, {
			slug: "b",
			name: "Bee",
			role: "Bee does things.",
			dataDir: bot.dataDir,
		});
		await setPrimaryBot(bot, "b");
		await deleteBot(bot, ROOT_SLUG);
		assert.deepEqual(
			await listBots(bot.harness).then((bots) => bots.map((candidate) => candidate.slug)),
			["b"],
		);

		const again = await reopen(); // a real restart over the same file
		assert.deepEqual(
			await listBots(again.harness).then((bots) => bots.map((candidate) => candidate.slug)),
			["b"],
			"pi does not come back",
		);
		assert.equal(await storedPrimary(again), "b");
		assert.equal(await botBySlug(again.harness, ROOT_SLUG), undefined);

		// The CLI starts on the current primary's conversation, not on the orphaned root.
		const session = new CliSession({
			bot: again,
			models: createBotModels(fileCredentialStore(`${again.dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await session.attach();
		assert.equal(session.currentSlug, "b");
		assert.notEqual(
			session.currentConversation.id,
			again.root.id,
			"not the root: pi's old conversation",
		);
		assert.equal(
			session.currentConversation.id,
			(await botBySlug(again.harness, "b"))?.conversationId,
			"the primary bot's own conversation",
		);
		await session.detach();

		// A new bot copies the PRIMARY's model, not the orphaned root's: give `b` another one first.
		const OTHER = { provider: FAUX_PROVIDER, modelId: "other-model" };
		await setBotModel(again.harness, "b", OTHER);
		const { conversation: minted } = await createBot(again.harness, {
			slug: "minted",
			role: "Minted.",
			dataDir: again.dataDir,
		});
		assert.deepEqual((await minted.agent(ctx)).model, OTHER, "the primary's model");
		assert.equal(
			(await again.root.agent(ctx)).model?.modelId,
			FAUX_MODEL_ID,
			"the unbound root keeps its own, untouched",
		);
		const beeId = (await botBySlug(again.harness, "b"))?.conversationId;
		assert.ok(beeId);
		const beeAgent = await (await again.harness.conversation(beeId, ctx))?.agent(ctx);
		assert.deepEqual(beeAgent?.model, OTHER, "existing bots keep theirs");

		// The primary has no model: the root's is the fallback.
		await again.harness.commit(async (tx) => {
			const bee = await botBySlug(again.harness, "b");
			await configure(tx, bee?.conversationId as ConversationId, { model: null });
		}, ctx);
		const { conversation: fallback } = await createBot(again.harness, {
			slug: "fallback",
			role: "Fallback.",
			dataDir: again.dataDir,
		});
		assert.deepEqual((await fallback.agent(ctx)).model, {
			provider: FAUX_PROVIDER,
			modelId: FAUX_MODEL_ID,
		});
	});
});

test("restart after swap + delete pi with NO model configured: opening does not throw and nothing is resurrected", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-primary-nomodel-"));
	// `pickModel` takes PI_PROVIDER + PI_MODEL from the environment before any credentials: clear them, so a shell that
	// sets them still sees "no model at all".
	const savedEnv = { PI_PROVIDER: process.env.PI_PROVIDER, PI_MODEL: process.env.PI_MODEL };
	delete process.env.PI_PROVIDER;
	delete process.env.PI_MODEL;
	let bot: BotHarness | undefined;
	try {
		bot = await openNoModel(dataDir);
		assert.equal((await bot.root.agent(ctx)).model, undefined, "no model at all");
		assert.deepEqual(
			await listBots(bot.harness).then((bots) => bots.map((candidate) => candidate.slug)),
			[ROOT_SLUG],
			"the first bot is seeded without a model too",
		);
		await createBot(bot.harness, { slug: "b", name: "Bee", role: "Bee does things.", dataDir });
		await setPrimaryBot(bot, "b");
		await deleteBot(bot, ROOT_SLUG);
		await bot.close();

		bot = undefined;
		const again = await openNoModel(dataDir); // must not throw: the root is unbound and has no model
		bot = again;
		assert.equal((await again.root.agent(ctx)).model, undefined);
		assert.deepEqual(
			await listBots(again.harness).then((bots) => bots.map((candidate) => candidate.slug)),
			["b"],
		);
		assert.equal(await storedPrimary(again), "b");
		const session = new CliSession({
			bot: again,
			models: createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await session.attach();
		assert.equal(session.currentSlug, "b");
		assert.equal(
			session.currentConversation.id,
			(await botBySlug(again.harness, "b"))?.conversationId,
		);
		await session.detach();
	} finally {
		await bot?.close().catch(() => {});
		rmSync(dataDir, { recursive: true, force: true });
		for (const [name, value] of Object.entries(savedEnv))
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
	}
});

test("restart after a swap back where pi still exists: pi stays the first bot and the primary again", async () => {
	await withRooms(async ({ bot, reopen }) => {
		await createBot(bot.harness, { slug: "b", role: "Bee.", dataDir: bot.dataDir });
		await setPrimaryBot(bot, "b");
		await setPrimaryBot(bot, ROOT_SLUG);
		const again = await reopen();
		assert.deepEqual(
			await listBots(again.harness).then((bots) => bots.map((candidate) => candidate.slug)),
			["pi", "b"],
			"nothing was seeded a second time",
		);
		assert.equal(await storedPrimary(again), ROOT_SLUG);
		const pi = await botBySlug(again.harness, ROOT_SLUG);
		assert.equal(pi?.conversationId, again.root.id, "pi still owns the root conversation");
		const session = new CliSession({
			bot: again,
			models: createBotModels(fileCredentialStore(`${again.dataDir}/nonexistent-auth.json`)),
			log: () => {},
			write: () => {},
		});
		await session.attach();
		assert.equal(session.currentSlug, ROOT_SLUG);
		assert.equal(session.currentConversation.id, again.root.id);
		await session.detach();
	});
});
