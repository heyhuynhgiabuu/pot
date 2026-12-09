// The info pane's avatar changes (docs/info-pane-plan.md): a pick shows at once, but changes are saved one at a time per bot. A pick's
// PATCH starts only after the bot's previous change settled (two in flight could reach the server out of order and leave the
// older one saved); the last look the server confirmed is kept, so a refused newest change goes back to what is really
// saved — not to whatever was on screen before it, which may itself be an unsaved pick. An upload goes through the same queue
// (pick → upload → pick lands in that order) but is not optimistic: the page may not show a `blob:` URL (CSP `img-src 'self'
// data:`), so the bot keeps the look it had until the server confirms the image. The bot-list poll must not undo a change
// that is still being saved. A bot's "look" is the pair the list carries: its stored avatar and its uploaded image's version.
// Pure: no React, no DOM, no fetch (they are passed in).
import type { StoredAvatar } from "./avatar.ts";

/** An avatar as the bot list carries it (`BotInfo["avatar"]`): undefined = the derived look. */
export type AvatarValue = { shape: string; color: number } | undefined;

/** What a bot looks like: its stored avatar and the version of its uploaded image (either may be absent; the image wins on screen). */
export type Look = { avatar?: { shape: string; color: number }; image?: string };

/** The bot-list fields a look lives in. */
type Looked = { avatar?: AvatarValue; avatarImage?: string };

/** The look of a bot-list entry. */
export const lookOf = (bot: Looked): Look => look(bot.avatar, bot.avatarImage);

/** A look with only the fields that are set (so two equal looks are `deepEqual`). */
function look(avatar: AvatarValue, image: string | undefined): Look {
	return { ...(avatar ? { avatar } : {}), ...(image === undefined ? {} : { image }) };
}

type Slot = {
	/** The newest look the server confirmed (or the list's, when nothing was pending). */
	confirmed: Look;
	/** What the list should show for this bot while a change is pending or has just settled. */
	shown: Look;
	/** The newest change's number: only it may apply its result. */
	newest: number;
	/** Changes queued or in flight. */
	pending: number;
	/** The end of the bot's queue. */
	tail: Promise<void>;
	/** `clock` at the last start or settle of a change. */
	touched: number;
};

/** The queue of avatar changes of every bot; see the file header. */
export type AvatarChanges = {
	/**
	 * Show `avatar` (`null` = reset; either way the image is dropped) at once and save it after the bot's earlier changes. `before` is
	 * the bot's look in the list; it is the starting point only when nothing is pending. Resolves once saved or superseded by a newer
	 * change of the bot; rejects with the reason only when the newest change was refused (the list is back at the confirmed look by then).
	 */
	change: (slug: string, before: Look, avatar: StoredAvatar | null) => Promise<void>;
	/**
	 * Save `image` (already shrunk) as the bot's picture after the bot's earlier changes. Nothing changes on screen until the server
	 * confirms. Settles like `change`: a refusal rejects only when this upload is the bot's newest change.
	 */
	upload: (slug: string, before: Look, image: Blob) => Promise<void>;
	/** The bot list as a poll fetched it, with every bot that has a change pending — or settled since `since` — showing its own look. */
	merge: <B extends { slug: string } & Looked>(list: readonly B[], since: number) => B[];
	/** A reading to pass to `merge` as `since`: take it before the poll's request starts. */
	clock: () => number;
	/** Is a change of this bot queued or in flight? */
	pending: (slug: string) => boolean;
};

/** Make the queue: `save` PATCHes a pick, `send` PUTs an image, `show` puts a look into the list, `saved` puts the server's bot into it. */
export function createAvatarChanges<R extends Looked>(io: {
	save: (slug: string, avatar: StoredAvatar | null) => Promise<R>;
	send: (slug: string, image: Blob) => Promise<R>;
	show: (slug: string, look: Look) => void;
	saved: (slug: string, result: R) => void;
}): AvatarChanges {
	const slots = new Map<string, Slot>();
	let clock = 0;

	const slotOf = (slug: string, before: Look): Slot => {
		let slot = slots.get(slug);
		if (!slot) {
			slot = {
				confirmed: before,
				shown: before,
				newest: 0,
				pending: 0,
				tail: Promise.resolve(),
				touched: 0,
			};
			slots.set(slug, slot);
		}
		if (slot.pending === 0) slot.confirmed = before;
		return slot;
	};

	/** Queue one change; `optimistic` is what to show at once (undefined: keep what is shown). */
	const enqueue = (
		slug: string,
		before: Look,
		optimistic: Look | undefined,
		send: () => Promise<R>,
	): Promise<void> => {
		const slot = slotOf(slug, before);
		const mine = ++slot.newest;
		slot.pending++;
		slot.touched = ++clock;
		if (slot.pending === 1) slot.shown = before;
		if (optimistic) {
			slot.shown = optimistic;
			io.show(slug, slot.shown);
		}
		const run = async (): Promise<void> => {
			try {
				const result = await send();
				slot.confirmed = lookOf(result);
				if (slot.newest === mine) {
					slot.shown = slot.confirmed;
					io.saved(slug, result);
				}
			} catch (cause) {
				// An older change's refusal is moot once a newer one is queued: that one decides what is shown, and says why if it fails.
				if (slot.newest !== mine) return;
				slot.shown = slot.confirmed;
				io.show(slug, slot.confirmed);
				throw cause;
			} finally {
				slot.pending--;
				slot.touched = ++clock;
			}
		};
		const done = slot.tail.then(run);
		slot.tail = done.catch(() => {});
		return done;
	};

	return {
		change: (slug, before, avatar) =>
			enqueue(slug, before, look(avatar ?? undefined, undefined), () => io.save(slug, avatar)),
		upload: (slug, before, image) => enqueue(slug, before, undefined, () => io.send(slug, image)),
		merge: (list, since) =>
			list.map((bot) => {
				const slot = slots.get(bot.slug);
				if (!slot || (slot.pending === 0 && slot.touched <= since)) return bot;
				const { avatar, image } = slot.shown;
				return avatar === bot.avatar && image === bot.avatarImage
					? bot
					: { ...bot, avatar, avatarImage: image };
			}),
		clock: () => clock,
		pending: (slug) => (slots.get(slug)?.pending ?? 0) > 0,
	};
}
