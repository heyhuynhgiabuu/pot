// P4-server (docs/grok-parity-plan.md §8): the stored sidebar order `pibot.order`, the pure `effectiveOrder`, the
// PATCH `before` rules, create/delete/swap keeping the array, and `position` on the bot DTO.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { deleteBot, effectiveOrder, OrderDoc, setPrimaryBot } from "../src/core/bots.ts";
import { type Harnessed, withServer } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

test("effectiveOrder: stored live slugs first, then pinned by pinnedAt asc, then unpinned by createdAt desc; primary dropped", () => {
	const records = [
		{ slug: "pi", createdAt: 1 },
		{ slug: "a", createdAt: 10 },
		{ slug: "b", createdAt: 20 },
		{ slug: "c", createdAt: 30, pinnedAt: 500 },
		{ slug: "d", createdAt: 40, pinnedAt: 400 },
		{ slug: "e", createdAt: 50 },
	];
	assert.deepEqual(effectiveOrder(records, [], "pi"), ["d", "c", "e", "b", "a"]);
	// stored: ghost (deleted) and the primary are skipped, a repeat counts once; the missing ones follow by the fallback
	assert.deepEqual(effectiveOrder(records, ["b", "ghost", "pi", "a", "b"], "pi"), [
		"b",
		"a",
		"d",
		"c",
		"e",
	]);
	// a swap: the old primary is an ordinary bot, the new one is dropped
	assert.deepEqual(effectiveOrder(records, [], "a"), ["d", "c", "e", "b", "pi"]);
});

test("effectiveOrder: bots created or pinned in the same millisecond tie on the clock and fall back to registry order", () => {
	// Two bots made faster than the clock ticks share `createdAt`; the registry order (creation order) decides, so the
	// sidebar does not reshuffle with the machine's speed. Later in the registry = newer = on top.
	const sameMinute = [
		{ slug: "a", createdAt: 7 },
		{ slug: "b", createdAt: 7 },
		{ slug: "c", createdAt: 7 },
		{ slug: "d", createdAt: 7 },
	];
	assert.deepEqual(effectiveOrder(sameMinute, [], "pi"), ["d", "c", "b", "a"]);
	// A pinned tie is older-created first (the same ascending rule as distinct pins).
	const pinnedTie = [
		{ slug: "a", createdAt: 10, pinnedAt: 500 },
		{ slug: "b", createdAt: 20, pinnedAt: 500 },
	];
	assert.deepEqual(effectiveOrder(pinnedTie, [], "pi"), ["a", "b"]);
	// Both ties at once, with a stored array in front: the stored order still wins.
	const mixed = [
		{ slug: "a", createdAt: 10, pinnedAt: 500 },
		{ slug: "b", createdAt: 20, pinnedAt: 500 },
		{ slug: "c", createdAt: 30 },
		{ slug: "d", createdAt: 30 },
	];
	assert.deepEqual(effectiveOrder(mixed, ["d"], "pi"), ["d", "a", "b", "c"]);
});

async function stored(h: Harnessed): Promise<string[] | undefined> {
	return (await h.bot.harness.snapshot(OrderDoc, ctx))?.slugs;
}
async function slugsByPosition(h: Harnessed): Promise<(string | null)[]> {
	const bots = (await h.get("/api/bots")).json.bots as { slug: string; position: number | null }[];
	const out: (string | null)[] = [];
	for (const b of bots) if (b.position !== null) out[b.position] = b.slug;
	return out;
}
async function makeBots(h: Harnessed, slugs: string[]): Promise<void> {
	for (const slug of slugs)
		await h.post("/api/bots", { slug, name: slug.toUpperCase(), role: "Does a thing." });
}

/**
 * Make the bots with the clock frozen, as on a loaded machine where two creations land in one millisecond: every
 * `createdAt` (and every `pinnedAt` asked for here) is the same number, so only the tiebreaker can order them.
 */
async function makeBotsAtOneInstant(h: Harnessed, slugs: string[]): Promise<void> {
	const realNow = Date.now;
	Date.now = () => 1_700_000_000_000;
	try {
		await makeBots(h, slugs);
	} finally {
		Date.now = realNow;
	}
}
const patch = (h: Harnessed, slug: string, body: unknown) =>
	h.request("PATCH", `/api/bots/${slug}`, { body });

test("no stored order: position follows the fallback, GET keeps creation order, nothing is written on read", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]);
		const bots = (await h.get("/api/bots")).json.bots as {
			slug: string;
			position: number | null;
		}[];
		assert.deepEqual(
			bots.map((b) => b.slug),
			["pi", "a", "b", "c"],
		);
		assert.deepEqual(
			bots.map((b) => b.position),
			[null, 2, 1, 0],
		);
		assert.deepEqual((await stored(h)) ?? [], []);
	});
});

test("PATCH before: moves inside the group, null = end, vanished = end; one commit also writes pinnedAt", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]); // effective: c b a
		const moved = await patch(h, "a", { before: "c" });
		assert.equal(moved.status, 200);
		assert.equal(moved.json.bot.position, 0);
		assert.deepEqual(await stored(h), ["a", "c", "b"]);
		await patch(h, "a", { before: null });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
		await patch(h, "a", { before: "ghost" });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
		await patch(h, "b", { before: "c" });
		assert.deepEqual(await slugsByPosition(h), ["b", "c", "a"]);

		// pinned + before: pins and lands before a pinned neighbour, in one request
		await patch(h, "c", { pinned: true });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
		const pin = await patch(h, "a", { pinned: true, before: "c" });
		assert.equal(pin.json.bot.pinned, true);
		assert.deepEqual(await stored(h), ["a", "c", "b"]);
		// a pinned bot dropped among the unpinned ones: pinned:false + before
		const drop = await patch(h, "a", { pinned: false, before: "b" });
		assert.equal(drop.json.bot.pinned, false);
		assert.deepEqual(await stored(h), ["c", "a", "b"]);
		// no `pinned` field: the bot's current group
		await patch(h, "b", { before: "a" });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
	});
});

test("menu Pin = end of Pinned, Unpin = top of the unpinned list", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c", "d"]); // d c b a
		await patch(h, "b", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["b", "d", "c", "a"]);
		await patch(h, "a", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["b", "a", "d", "c"]);
		await patch(h, "b", { pinned: false }); // top of the unpinned, not the bottom
		assert.deepEqual(await slugsByPosition(h), ["a", "b", "d", "c"]);
		await patch(h, "c", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["a", "c", "b", "d"]);
		await patch(h, "a", { pinned: false });
		await patch(h, "c", { pinned: false });
		assert.deepEqual(await slugsByPosition(h), ["c", "a", "b", "d"]);
	});
});

test("bots created in one millisecond: the fallback and both menu moves still hold (the clock tie is not an order)", async () => {
	await withServer(async (h) => {
		await makeBotsAtOneInstant(h, ["a", "b", "c", "d"]); // all createdAt = 1_700_000_000_000
		// Newest-first: the registry (creation) order, reversed — not the registry order itself.
		assert.deepEqual(await slugsByPosition(h), ["d", "c", "b", "a"]);
		await patch(h, "b", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["b", "d", "c", "a"]);
		await patch(h, "b", { pinned: false }); // top of the unpinned
		assert.deepEqual(await slugsByPosition(h), ["b", "d", "c", "a"]);
		await patch(h, "a", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["a", "b", "d", "c"]);
	});
});

test("PATCH before refusals: primary, itself, hidden, other group, bad type, full array, hidden mover, primary mover", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]);
		await patch(h, "c", { pinned: true });
		await patch(h, "b", { hidden: true });
		const before = await stored(h);
		const status = async (slug: string, body: unknown) => (await patch(h, slug, body)).status;
		assert.equal(await status("a", { before: "pi" }), 400, "the primary is not a target");
		assert.equal(await status("a", { before: "a" }), 400, "itself");
		assert.equal(await status("a", { before: "b" }), 400, "a hidden bot is not a target");
		assert.equal(await status("a", { before: "c" }), 400, "other group (current group unpinned)");
		assert.equal(await status("a", { pinned: true, before: "a" }), 400);
		assert.equal(await status("a", { before: 3 }), 400, "mistyped");
		assert.equal(
			await status("a", { slugs: ["a", "b", "c"] }),
			400,
			"a full array is an unknown field",
		);
		assert.equal(await status("a", { slugs: ["a"], before: null }), 400);
		assert.equal(await status("b", { before: "a" }), 400, "a hidden bot is not movable");
		assert.equal(await status("b", { hidden: true, before: null }), 400);
		assert.equal(await status("pi", { before: "a" }), 403, "the primary is never a mover");
		assert.equal(await status("ghost", { before: null }), 404);
		assert.deepEqual(await stored(h), before, "refusals write nothing");
		// shown again, it is movable; and pinned:false on a bot that stays hidden does not move it
		assert.equal(await status("b", { hidden: false, before: "a" }), 200);
		await patch(h, "a", { hidden: true });
		const kept = await stored(h);
		assert.equal(await status("a", { pinned: false }), 200);
		assert.deepEqual(await stored(h), kept, "a hidden bot keeps its slot");
	});
});

test("hide keeps the slot; unhide keeps it; create goes to the top of the unpinned part; delete removes", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]);
		await patch(h, "b", { before: "c" }); // b c a
		await patch(h, "c", { pinned: true }); // c b a
		await patch(h, "b", { hidden: true });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
		await patch(h, "b", { hidden: false });
		assert.deepEqual(await stored(h), ["c", "b", "a"]);
		await makeBots(h, ["d"]);
		assert.deepEqual(
			await stored(h),
			["c", "d", "b", "a"],
			"behind the pinned, on top of the unpinned",
		);
		await deleteBot(h.bot, "b");
		assert.deepEqual(await stored(h), ["c", "d", "a"]);
		assert.deepEqual(await slugsByPosition(h), ["c", "d", "a"]);
	});
});

test("interleaved groups: hide a pinned bot, unhide it, then move across the groups (membership, not array contiguity)", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]);
		await patch(h, "a", { pinned: true });
		await patch(h, "c", { pinned: true });
		// Hide a pinned bot: its slot stays (the groups interleave in the array) and the pin is dropped (hiding clears
		// pinnedAt, as it always has).
		await patch(h, "c", { hidden: true });
		assert.deepEqual(await stored(h), ["a", "c", "b"]);
		await patch(h, "c", { hidden: false });
		const pins = (await h.get("/api/bots")).json.bots as { slug: string; pinned: boolean }[];
		assert.deepEqual(
			pins.filter((bot) => bot.pinned).map((bot) => bot.slug),
			["a"],
			"c came back unpinned",
		);
		// Pin b: end of pinned = just after the last pinned member (a), even though c sits between them in the array.
		await patch(h, "b", { pinned: true });
		assert.deepEqual(await slugsByPosition(h), ["a", "b", "c"]);
		// Menu Unpin: top of the unpinned = the same boundary, back over c.
		await patch(h, "b", { pinned: false });
		assert.deepEqual(await slugsByPosition(h), ["a", "b", "c"]);
		// Move a pinned bot before a specific pinned neighbour.
		await patch(h, "b", { pinned: true });
		await patch(h, "b", { before: "a" });
		assert.deepEqual(await slugsByPosition(h), ["b", "a", "c"]);
	});
});

test("two tabs move different bots at once: pi-durable serialises commits, neither move is lost", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c", "d"]);
		await patch(h, "a", { pinned: true });
		await patch(h, "c", { pinned: true });
		const [x, y] = await Promise.all([
			patch(h, "c", { before: "a" }), // c jumps in front of a
			patch(h, "d", { pinned: true }), // d joins the pinned group at its end
		]);
		assert.equal(x.status, 200);
		assert.equal(y.status, 200);
		// Either commit order lands here: c before a, and d inside the pinned region after it.
		assert.deepEqual(await slugsByPosition(h), ["c", "a", "d", "b"]);
	});
});

test("setPrimaryBot: the old primary goes to the front of a stored order, the new one leaves it; no stored order = nothing written", async () => {
	await withServer(async (h) => {
		await makeBots(h, ["a", "b", "c"]);
		await setPrimaryBot(h.bot, "a");
		assert.deepEqual((await stored(h)) ?? [], [], "no array: the fallback pins pi first");
		assert.deepEqual(await slugsByPosition(h), ["pi", "c", "b"]);
		await patch(h, "c", { before: null }); // materializes pi c b, then c to the end
		assert.deepEqual(await stored(h), ["pi", "b", "c"]);
		await setPrimaryBot(h.bot, "b");
		assert.deepEqual(await stored(h), ["a", "pi", "c"]);
		const bots = (await h.get("/api/bots")).json.bots as {
			slug: string;
			position: number | null;
			pinned: boolean;
		}[];
		const by = Object.fromEntries(bots.map((b) => [b.slug, b]));
		assert.equal(by.b.position, null);
		assert.equal(by.a.position, 0);
		assert.equal(by.a.pinned, true);
	});
});
