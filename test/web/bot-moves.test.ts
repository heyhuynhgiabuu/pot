// P4-client-A (docs/grok-parity-plan.md §8): the optimistic Move up / Move down — the row moves at once, a stale poll does
// not put it back, the refetch settles it; a 400 is the server's sentence, a 401 the expired session, a double click sends
// once. The controller is pure (bot-moves.ts): the fake server below is a list that the "PATCH" reorders.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { ApiError, type BotInfo, UnauthorizedError } from "../../web/src/api.ts";
import { type BotMoves, createBotMoves, type MoveBody, moveBody } from "../../web/src/bot-moves.ts";
import { layout, withMove } from "../../web/src/sidebar.ts";

const bot = (slug: string, position: number | null, extra: Partial<BotInfo> = {}): BotInfo => ({
	slug,
	name: slug.toUpperCase(),
	role: "r",
	busy: false,
	failed: false,
	lastActivityAt: 1,
	preview: "",
	hosts: [],
	hostsSource: "global",
	sandboxed: true,
	primary: slug === "pi",
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
	position,
	...extra,
});
const fresh = (): BotInfo[] => [bot("pi", null), bot("a", 0), bot("b", 1), bot("c", 2)];
const order = (list: readonly BotInfo[] | undefined) => layout(list ?? []).list.map((b) => b.slug);
const gate = <T>() => {
	let resolve: (value: T) => void = () => {};
	let reject: (reason: unknown) => void = () => {};
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
};

function rig(overrides: { patch?: (slug: string, to: MoveBody) => Promise<unknown> } = {}) {
	const state = { list: fresh() as BotInfo[] | undefined };
	// The server's list: what a refetch returns (array in creation order, positions as the server has them).
	const server = { list: fresh() };
	const log: string[] = [];
	const notices: string[] = [];
	const said: string[] = [];
	let expired = 0;
	const moves: BotMoves = createBotMoves({
		list: () => state.list,
		set: (list) => {
			state.list = list;
		},
		patch: async (slug, to) => {
			log.push(`PATCH ${slug} ${JSON.stringify(to)}`);
			if (overrides.patch) return overrides.patch(slug, to);
			// The fake server applies the move to its own list.
			const ids = order(server.list);
			const rest = ids.filter((id) => id !== slug);
			const at = to.before === null ? rest.length : rest.indexOf(to.before);
			rest.splice(at, 0, slug);
			server.list = server.list.map((b) =>
				b.primary ? b : { ...b, position: rest.indexOf(b.slug) },
			);
			return {};
		},
		fetch: async () => {
			log.push("GET /api/bots");
			return server.list.map((b) => ({ ...b }));
		},
		name: (b) => b.name,
		problem: (message) => notices.push(message),
		expired: () => {
			expired++;
		},
		announce: (text) => said.push(text),
	});
	return { state, server, log, notices, said, moves, expired: () => expired };
}

test("optimistic: the row moves at once, before the PATCH answers; the refetch settles it and the announcement follows", async () => {
	const patched = gate<unknown>();
	const r = rig({ patch: () => patched.promise });
	const done = r.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(order(r.state.list), ["a", "c", "b"], "applied synchronously, no await needed");
	assert.deepEqual(
		r.said,
		[""],
		"the live region is cleared first (so the same words announce again)",
	);
	r.server.list = r.server.list.map((b) =>
		b.slug === "c" ? { ...b, position: 1 } : b.slug === "b" ? { ...b, position: 2 } : b,
	);
	patched.resolve({});
	await done;
	assert.deepEqual(order(r.state.list), ["a", "c", "b"], "the server's list agrees");
	assert.deepEqual(r.said, ["", "Moved C up"]);
	assert.deepEqual(r.notices, []);
});

test("a stale poll between the PATCH and the refetch does not put the row back; once the refetch landed the override is gone", async () => {
	const patched = gate<unknown>();
	const r = rig({ patch: () => patched.promise });
	const done = r.moves.move(bot("a", 0), "forward", { before: "c", pinned: false });
	assert.deepEqual(order(r.state.list), ["b", "a", "c"]);
	// A poll that was fetched before the server had the move: the old positions.
	const poll = r.moves.keep(fresh());
	assert.deepEqual(order(poll), ["b", "a", "c"], "the optimistic order is kept over it");
	assert.equal(order(fresh()).join(), "a,b,c", "(the stale list alone would snap back)");
	r.server.list = r.server.list.map((b) => ({
		...b,
		position: { a: 1, b: 0, c: 2, pi: null }[b.slug] ?? null,
	}));
	const epoch = r.moves.epoch();
	patched.resolve({});
	await done;
	assert.notEqual(r.moves.epoch(), epoch, "a poll that started before the settle is stale");
	assert.deepEqual(
		order(r.moves.keep(fresh())),
		["a", "b", "c"],
		"no override after the refetch landed",
	);
	assert.deepEqual(order(r.state.list), ["b", "a", "c"]);
});

test("a pinned tile announces left / right, a row up / down", async () => {
	const r = rig();
	await r.moves.move(bot("a", 0, { pinned: true }), "forward", { before: null, pinned: true });
	assert.deepEqual(r.said.at(-1), "Moved A right");
	await r.moves.move(bot("a", 0, { pinned: true }), "back", { before: "b", pinned: true });
	assert.deepEqual(r.said.at(-1), "Moved A left");
});

test("a same-group move sends one PATCH with before only, then one refetch (the order of calls)", async () => {
	const r = rig();
	await r.moves.move(bot("b", 1), "back", { before: "a", pinned: false });
	assert.deepEqual(r.log, [`PATCH b {"before":"a"}`, "GET /api/bots"]);
	assert.deepEqual(order(r.state.list), ["b", "a", "c"]);
	await r.moves.move(bot("a", 1), "forward", { before: null, pinned: false });
	assert.deepEqual(
		order(r.state.list),
		["b", "c", "a"],
		"down past the last neighbour: before null = the end",
	);
});

test("a double click sends once: the second move while one is in flight does nothing", async () => {
	const patched = gate<unknown>();
	const r = rig({ patch: () => patched.promise });
	const first = r.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	const second = r.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	await second;
	patched.resolve({});
	await first;
	assert.equal(r.log.filter((line) => line.startsWith("PATCH")).length, 1);
	// Once settled, the next move goes out again.
	await r.moves.move(bot("a", 0), "forward", { before: "c", pinned: false });
	assert.equal(r.log.filter((line) => line.startsWith("PATCH")).length, 2);
});

test("a 400 shows the server's sentence as a notice and the list goes back to what the server has", async () => {
	const r = rig({
		patch: async () => {
			throw new ApiError(400, "Scout is hidden: it can't be moved.");
		},
	});
	await r.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(r.notices, ["Scout is hidden: it can't be moved."]);
	assert.deepEqual(order(r.state.list), ["a", "b", "c"], "the refetch drops the optimistic move");
	assert.deepEqual(r.said, [""], "nothing is announced for a move that did not happen");
	assert.equal(r.expired(), 0);
});

test("a 401 is the expired session, a 404 says the bot is gone, anything else a plain sentence", async () => {
	const unauthorized = rig({
		patch: async () => {
			throw new UnauthorizedError();
		},
	});
	await unauthorized.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.equal(unauthorized.expired(), 1);
	assert.deepEqual(unauthorized.notices, []);
	const gone = rig({
		patch: async () => {
			throw new ApiError(404, "no such bot");
		},
	});
	await gone.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(gone.notices, ["C is gone."]);
	const other = rig({
		patch: async () => {
			throw new Error("network");
		},
	});
	await other.moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(other.notices, ["Couldn't move C."]);
});

test("a refused move with no list to read back is put back by hand; the lock is released either way", async () => {
	let fail = true;
	const state = { list: fresh() as BotInfo[] | undefined };
	const moves = createBotMoves({
		list: () => state.list,
		set: (list) => {
			state.list = list;
		},
		patch: async () => {
			if (fail) throw new ApiError(400, "no");
		},
		fetch: async () => {
			throw new Error("offline");
		},
		name: (b) => b.name,
		problem: () => {},
		expired: () => {},
		announce: () => {},
	});
	await moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(order(state.list), ["a", "b", "c"]);
	fail = false;
	await moves.move(bot("c", 2), "back", { before: "b", pinned: false });
	assert.deepEqual(order(state.list), ["a", "c", "b"], "not locked after a failure");
});

test("wiring (source): the menu's Move rows call onMove, App owns one controller, one live region, and the poll goes through it", () => {
	const src = (name: string) =>
		readFileSync(path.resolve(import.meta.dirname, "../../web/src", name), "utf8");
	const app = src("App.tsx");
	const botList = src("useBotList.ts");
	assert.match(botList, /createBotMoves\(/);
	assert.match(botList, /botMoves\.keep\(fetched\)/, "a poll keeps a move in flight");
	assert.match(app, /<p className="sr-only" role="status" aria-live="polite">/);
	assert.match(
		app,
		/onMove=\{\(bot, direction, to\) => void botMoves\.move\(bot, direction, to\)\}/,
	);
	const sidebar = src("Sidebar.tsx");
	assert.match(
		sidebar,
		/movesOf\(shape, menuBot\.slug\)/,
		"the menu offers what the order on screen allows",
	);
	assert.match(sidebar, /action === "move-back" \|\| action === "move-forward"/);
	// A poll fetched before a move settled is stale, and the PATCH carries only `before`: a stale client `pinned` would
	// silently re-pin / unpin / un-hide the bot when another tab changed it within the poll window. The server knows
	// the bot's group.
	assert.match(botList, /epoch !== botMoves\.epoch\(\)/);
	assert.match(
		botList,
		/patch: \(slug, body\) => api\.patchBot\(slug, body\)/,
		"the body is moveBody's",
	);
	assert.doesNotMatch(
		src("bot-moves.ts"),
		/api\.(patchBot|bots)\(/,
		"the controller takes the request as I/O",
	);
});

/* ───────────────────────────── 5 · P4-client-B: the pointer drag goes through the same controller ───────────────────────────── */

test("moveBody: a same-group move sends before ONLY (the stale-pinned race stays closed); a crossing sends before and pinned", () => {
	assert.deepEqual(moveBody(bot("a", 0), { before: "b", pinned: false }), { before: "b" });
	assert.deepEqual(moveBody(bot("a", 0, { pinned: true }), { before: null, pinned: true }), {
		before: null,
	});
	// Into Pinned / out of Pinned: the server places `before` in the group `pinned` names, so it must be sent.
	assert.deepEqual(moveBody(bot("a", 0), { before: "p", pinned: true }), {
		before: "p",
		pinned: true,
	});
	assert.deepEqual(moveBody(bot("p", 0, { pinned: true }), { before: null, pinned: false }), {
		before: null,
		pinned: false,
	});
	// A bot with no pinned flag at all counts as unpinned.
	assert.deepEqual(
		moveBody(
			{ ...bot("a", 0), pinned: undefined as unknown as boolean },
			{ before: "x", pinned: false },
		),
		{ before: "x" },
	);
});

test("a drag is silent in the live region, and a crossing drag shows the bot in its new group at once and keeps it over a stale poll", async () => {
	const start = (): BotInfo[] => [
		bot("pi", null),
		bot("p", 0, { pinned: true, pinnedAt: 5 }),
		bot("a", 1),
		bot("b", 2),
	];
	const state = { list: start() as BotInfo[] | undefined };
	const patched = gate<unknown>();
	const bodies: unknown[] = [];
	const said: string[] = [];
	const moves = createBotMoves({
		list: () => state.list,
		set: (list) => {
			state.list = list;
		},
		patch: (_slug, body) => {
			bodies.push(body);
			return patched.promise;
		},
		fetch: async () => [
			bot("pi", null),
			bot("a", 0, { pinned: true, pinnedAt: 9 }),
			bot("p", 1, { pinned: true, pinnedAt: 5 }),
			bot("b", 2),
		],
		name: (b) => b.name,
		problem: () => {},
		expired: () => {},
		announce: (text) => said.push(text),
	});
	const done = moves.move(bot("b", 2), "drag", { before: "p", pinned: true });
	const shape = layout(state.list ?? []);
	assert.deepEqual(
		shape.pinned.map((b) => b.slug),
		["b", "p"],
		"b is a tile before p at once",
	);
	assert.deepEqual(
		shape.list.map((b) => b.slug),
		["a"],
	);
	const poll = layout(moves.keep(start()));
	assert.deepEqual(
		poll.pinned.map((b) => b.slug),
		["b", "p"],
		"a poll fetched before the PATCH landed does not unpin it again",
	);
	patched.resolve({});
	await done;
	assert.deepEqual(bodies, [{ before: "p", pinned: true }]);
	assert.deepEqual(said, [""], "cleared, and nothing said for a drag");
	assert.deepEqual(
		layout(state.list ?? []).pinned.map((b) => b.slug),
		["a", "p"],
		"the server's list decides after the refetch",
	);
});

test("a crossing drag to the end of a group ends THAT group (withMove with pinned)", () => {
	const list = [
		bot("pi", null),
		bot("p", 0, { pinned: true, pinnedAt: 5 }),
		bot("q", 1, { pinned: true, pinnedAt: 6 }),
		bot("a", 2),
		bot("b", 3),
	];
	const toPinned = layout(withMove(list, "a", null, true));
	assert.deepEqual(
		toPinned.pinned.map((x) => x.slug),
		["p", "q", "a"],
	);
	const toList = layout(withMove(list, "p", null, false));
	assert.deepEqual(
		toList.list.map((x) => x.slug),
		["a", "b", "p"],
	);
	assert.equal(
		toList.pinned.find((x) => x.slug === "p"),
		undefined,
	);
});

test("wiring (source): a drop calls the one controller with direction 'drag'; the controller has no second PATCH path", () => {
	const src = (name: string) =>
		readFileSync(path.resolve(import.meta.dirname, "../../web/src", name), "utf8");
	assert.match(src("Sidebar.tsx"), /props\.onMove\?\.\(bot, "drag", to\)/);
	assert.doesNotMatch(
		src("sidebar-drag.ts"),
		/api\.(patchBot|bots)|fetch\(/,
		"the drag only reports a drop",
	);
	assert.match(src("bot-moves.ts"), /moveBody\(bot, to\)/);
});
