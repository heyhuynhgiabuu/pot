// Move up / Move down in the sidebar (docs/grok-parity-plan.md §8 items 6, 7): the row moves at once, the PATCH carries the
// target (`before`), the list is read again, and a bot-list poll that was fetched before the server had the move must not
// put the row back. Pure of React and the DOM: App passes the I/O in (the way avatar-changes.ts does).
import { ApiError, type BotInfo, UnauthorizedError } from "./api.ts";
import { positionsOf, withMove, withPositions } from "./sidebar.ts";

export type MoveTarget = { before: string | null; pinned: boolean };

/** What the PATCH carries: `before` alone, or with `pinned` when the move crosses into the other group. */
export type MoveBody = { before: string | null; pinned?: boolean };

/**
 * The PATCH body of a move. A same-group move sends `before` ONLY: the server knows the bot's group, and a stale client
 * `pinned` (another tab pinned it within the poll window) would silently re-pin or unpin it. A drag that crosses groups
 * cannot do without `pinned` (the server places `before` in the group `pinned` names), so it is sent exactly then.
 */
export function moveBody(bot: BotInfo, to: MoveTarget): MoveBody {
	return to.pinned === Boolean(bot.pinned)
		? { before: to.before }
		: { before: to.before, pinned: to.pinned };
}

export type BotMoves = {
	/**
	 * Show the move, send it, read the list again, announce it. A second call while one is in flight does nothing.
	 * "drag" (the pointer drag, which Grok Bot does not announce either) is the same move with a silent live region: the user
	 * watched the row land.
	 */
	move: (bot: BotInfo, direction: "back" | "forward" | "drag", to: MoveTarget) => Promise<void>;
	/** The list as a poll fetched it, with the positions of a move in flight kept. */
	keep: (fetched: BotInfo[]) => BotInfo[];
	/** A reading to take before a poll's request starts: if it differs afterwards, a move settled meanwhile and the poll is stale. */
	epoch: () => number;
};

export function createBotMoves(io: {
	/** The list now (undefined while it loads). */
	list: () => BotInfo[] | undefined;
	set: (list: BotInfo[]) => void;
	patch: (slug: string, body: MoveBody) => Promise<unknown>;
	/** `GET /api/bots` (already merged with whatever else App keeps over a poll). */
	fetch: () => Promise<BotInfo[]>;
	name: (bot: BotInfo) => string;
	/** The server's sentence or ours, for the notice. */
	problem: (message: string) => void;
	expired: () => void;
	/** The live region: "" first (so the same words announce again), then the sentence. */
	announce: (text: string) => void;
}): BotMoves {
	let override: ReadonlyMap<string, number> | undefined;
	let crossed: { slug: string; pinned: boolean } | undefined; // a drag into the other group: the flag is kept over a poll too
	let epoch = 0;
	let locked = false; // a double click sends once (the approval card's guard)

	const move: BotMoves["move"] = async (bot, direction, to) => {
		const before = io.list();
		if (locked || !before) return;
		locked = true;
		io.announce("");
		const name = io.name(bot);
		const shown = withMove(before, bot.slug, to.before, to.pinned);
		override = positionsOf(shown);
		crossed = to.pinned === Boolean(bot.pinned) ? undefined : { slug: bot.slug, pinned: to.pinned };
		io.set(shown);
		let moved = false;
		try {
			await io.patch(bot.slug, moveBody(bot, to));
			moved = true;
		} catch (cause) {
			if (cause instanceof UnauthorizedError) io.expired();
			else if (cause instanceof ApiError && cause.status === 404) io.problem(`${name} is gone.`);
			else if (cause instanceof ApiError && cause.status === 400) io.problem(cause.message);
			else io.problem(`Couldn't move ${name}.`);
		}
		try {
			// Either way the server's list decides now: the override goes as its answer is applied.
			const fresh = await io.fetch();
			override = undefined;
			crossed = undefined;
			epoch++;
			io.set(fresh);
		} catch (cause) {
			override = undefined;
			crossed = undefined;
			epoch++;
			if (cause instanceof UnauthorizedError) io.expired();
			else if (!moved) io.set(before); // refused and no fresh list: put the row back by hand
		} finally {
			locked = false;
		}
		if (direction === "drag") return;
		// A pinned tile moves left / right, a row up / down (the menu says the same words).
		const way = to.pinned
			? direction === "back"
				? "left"
				: "right"
			: direction === "back"
				? "up"
				: "down";
		if (moved) io.announce(`Moved ${name} ${way}`);
	};

	return {
		move,
		keep: (fetched) => {
			if (!override) return fetched;
			const kept = withPositions(fetched, override);
			const flag = crossed;
			if (!flag) return kept;
			return kept.map((b) =>
				b.slug === flag.slug && Boolean(b.pinned) !== flag.pinned
					? { ...b, pinned: flag.pinned, pinnedAt: flag.pinned ? (b.pinnedAt ?? Date.now()) : null }
					: b,
			);
		},
		epoch: () => epoch,
	};
}
