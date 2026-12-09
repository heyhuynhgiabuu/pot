// The info pane's avatar queue (web/src/avatar-changes.ts): picks show at once, uploads do not (the page may not show a blob: URL),
// both are saved one at a time per bot in the order they were made, a refused newest change goes back to the server's last
// confirmed look (avatar + image), and the bot-list poll never undoes a change being saved.
import assert from "node:assert/strict";
import test from "node:test";
import type { StoredAvatar } from "../../web/src/avatar.ts";
import {
	type AvatarValue,
	createAvatarChanges,
	type Look,
	lookOf,
} from "../../web/src/avatar-changes.ts";

type Bot = { slug: string; avatar?: AvatarValue; avatarImage?: string; name: string };

const A: StoredAvatar = { shape: "heart", color: 2 };
const B: StoredAvatar = { shape: "cloud", color: 7 };
const OLD: StoredAvatar = { shape: "circle", color: 1 };

/**
 * A fake server: every PATCH and PUT waits until the test settles it; `calls` is the order they were *started* in. A PATCH saves
 * the avatar and drops the image (the contract); a PUT keeps the avatar and sets the image to "v<n>".
 */
function harness(initial: Bot[] = [{ slug: "scout", name: "Scout", avatar: OLD }]) {
	let list: Bot[] = initial;
	type Call = {
		kind: "pick" | "upload";
		slug: string;
		avatar: StoredAvatar | null;
		image?: Blob;
		ok: () => void;
		fail: (why: string) => void;
	};
	const calls: Call[] = [];
	const server = new Map<string, Bot>(initial.map((bot) => [bot.slug, bot]));
	let version = 0;
	const entry = (slug: string): Bot => server.get(slug) as Bot;
	const changes = createAvatarChanges<Bot>({
		save: (slug, avatar) =>
			new Promise<Bot>((resolve, reject) => {
				calls.push({
					kind: "pick",
					slug,
					avatar,
					ok: () => {
						server.set(slug, { slug, name: "Scout", ...(avatar ? { avatar } : {}) });
						resolve(entry(slug));
					},
					fail: (why) => reject(new Error(why)),
				});
			}),
		send: (slug, image) =>
			new Promise<Bot>((resolve, reject) => {
				calls.push({
					kind: "upload",
					slug,
					avatar: null,
					image,
					ok: () => {
						server.set(slug, { ...entry(slug), avatarImage: `v${++version}` });
						resolve(entry(slug));
					},
					fail: (why) => reject(new Error(why)),
				});
			}),
		show: (slug, look) => {
			list = list.map((bot) => {
				if (bot.slug !== slug) return bot;
				const { avatar: _avatar, avatarImage: _image, ...rest } = bot;
				return {
					...rest,
					...(look.avatar ? { avatar: look.avatar } : {}),
					...(look.image ? { avatarImage: look.image } : {}),
				};
			});
		},
		saved: (_slug, saved) => {
			list = list.map((bot) => (bot.slug === saved.slug ? saved : bot));
		},
	});
	return {
		changes,
		calls,
		bot: (slug = "scout") => list.find((bot) => bot.slug === slug) as Bot,
		/** The pair the list shows for the bot. */
		look: (slug = "scout"): Look => lookOf(list.find((bot) => bot.slug === slug) as Bot),
		server: (slug = "scout") => entry(slug).avatar,
		serverLook: (slug = "scout"): Look => lookOf(entry(slug)),
		/** The poll: take a clock reading and the server's list now; calling the result applies the merge, as App does. */
		poll: () => {
			const since = changes.clock();
			const fetched = [...server.values()].map((bot) => ({ ...bot }));
			return () => {
				list = changes.merge(fetched, since);
				return list;
			};
		},
	};
}

/** Let queued promise callbacks run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a pick shows at once, its PATCH carries the pick, and the server's bot replaces the optimistic one on success", async () => {
	const h = harness();
	const done = h.changes.change("scout", { avatar: OLD }, A);
	assert.deepEqual(h.bot().avatar, A, "optimistic, before the server answered");
	await tick();
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.calls[0]?.avatar, A);
	h.calls[0]?.ok();
	await done;
	assert.deepEqual(h.bot().avatar, A);
	assert.equal(h.changes.pending("scout"), false);
});

test("rapid picks A then B: B's PATCH starts only after A's settled (so they reach the server in order), and B ends up saved and shown", async () => {
	const h = harness();
	const a = h.changes.change("scout", { avatar: OLD }, A);
	const b = h.changes.change("scout", h.look(), B);
	assert.deepEqual(h.bot().avatar, B, "the newest pick is on screen at once");
	await tick();
	assert.equal(h.calls.length, 1, "B has not been sent while A is in flight");
	assert.deepEqual(h.calls[0]?.avatar, A);
	h.calls[0]?.ok();
	await a;
	assert.deepEqual(h.bot().avatar, B, "A's answer does not flash A back over B");
	await tick();
	assert.equal(h.calls.length, 2);
	assert.deepEqual(h.calls[1]?.avatar, B);
	h.calls[1]?.ok();
	await b;
	assert.deepEqual(h.server(), B, "the server ended with the last pick, never the older one");
	assert.deepEqual(h.bot().avatar, B);
	assert.deepEqual(
		h.calls.map((call) => call.avatar),
		[A, B],
		"sent in pick order",
	);
});

test("A and B both refused: the list goes back to the avatar the server holds (OLD), not to A, and the newest pick's reason is reported", async () => {
	const h = harness();
	const a = h.changes.change("scout", { avatar: OLD }, A);
	const b = h.changes.change("scout", h.look(), B);
	const bResult = b.then(
		() => "ok",
		(cause: Error) => cause.message,
	);
	await tick();
	h.calls[0]?.fail("A refused");
	assert.equal(await a, undefined, "an older pick's refusal is moot: a newer one decides");
	assert.deepEqual(h.bot().avatar, B, "still the optimistic newest while it is being tried");
	await tick();
	h.calls[1]?.fail("B refused");
	assert.equal(await bResult, "B refused");
	assert.deepEqual(h.bot().avatar, OLD, "the confirmed avatar, not A (which was never saved)");
	assert.equal(h.changes.pending("scout"), false);
});

test("A saved, B refused: the list shows A (the server's), and B's reason is reported", async () => {
	const h = harness();
	const a = h.changes.change("scout", { avatar: OLD }, A);
	const b = h.changes.change("scout", h.look(), B);
	const bResult = b.then(
		() => "ok",
		(cause: Error) => cause.message,
	);
	await tick();
	h.calls[0]?.ok();
	await a;
	await tick();
	h.calls[1]?.fail("B refused");
	assert.equal(await bResult, "B refused");
	assert.deepEqual(h.bot().avatar, A);
	assert.deepEqual(h.server(), A);
});

test("A refused, B saved: B is shown and no error is reported (the older pick is moot)", async () => {
	const h = harness();
	const a = h.changes.change("scout", { avatar: OLD }, A);
	const b = h.changes.change("scout", h.look(), B);
	await tick();
	h.calls[0]?.fail("A refused");
	await a;
	await tick();
	h.calls[1]?.ok();
	await b;
	assert.deepEqual(h.bot().avatar, B);
});

test("a single refused pick reverts to the previous avatar; a refused reset (null) too; the next pick starts from what the list shows then", async () => {
	const h = harness();
	const one = h.changes.change("scout", { avatar: OLD }, A);
	const oneResult = one.then(
		() => "ok",
		(cause: Error) => cause.message,
	);
	await tick();
	h.calls[0]?.fail("nope");
	assert.equal(await oneResult, "nope");
	assert.deepEqual(h.bot().avatar, OLD);
	const reset = h.changes.change("scout", h.look(), null);
	assert.equal(h.bot().avatar, undefined, "Reset shows the derived look at once");
	const resetResult = reset.then(
		() => "ok",
		(cause: Error) => cause.message,
	);
	await tick();
	assert.equal(h.calls[1]?.avatar, null, "Reset is PATCH {avatar: null}");
	h.calls[1]?.fail("nope again");
	assert.equal(await resetResult, "nope again");
	assert.deepEqual(h.bot().avatar, OLD, "a refused reset puts the avatar back");
	// The failure leaves the queue usable.
	const next = h.changes.change("scout", h.look(), B);
	await tick();
	h.calls[2]?.ok();
	await next;
	assert.deepEqual(h.bot().avatar, B);
});

test("a bot on its derived look (no avatar): a refused first pick goes back to no avatar", async () => {
	const h = harness([{ slug: "scout", name: "Scout" }]);
	const pick = h.changes.change("scout", {}, A);
	const result = pick.then(
		() => "ok",
		(cause: Error) => cause.message,
	);
	await tick();
	h.calls[0]?.fail("nope");
	assert.equal(await result, "nope");
	assert.equal(h.bot().avatar, undefined);
});

test("each bot has its own queue: a slow PATCH of one bot never holds up another's", async () => {
	const h = harness([
		{ slug: "scout", name: "Scout", avatar: OLD },
		{ slug: "kairos", name: "Kairos", avatar: OLD },
	]);
	const slow = h.changes.change("scout", { avatar: OLD }, A);
	const other = h.changes.change("kairos", { avatar: OLD }, B);
	await tick();
	assert.deepEqual(
		h.calls.map((call) => call.slug),
		["scout", "kairos"],
		"both sent at once",
	);
	h.calls[1]?.ok();
	await other;
	assert.deepEqual(h.bot("kairos").avatar, B);
	assert.equal(h.changes.pending("scout"), true);
	h.calls[0]?.ok();
	await slow;
	assert.equal(h.changes.pending("scout"), false);
});

test("the poll while a pick is pending keeps the optimistic avatar; once the queue is empty the server's list is believed again", async () => {
	const h = harness();
	const a = h.changes.change("scout", { avatar: OLD }, A);
	const b = h.changes.change("scout", h.look(), B);
	await tick();
	// The server still has OLD: a poll answering now must not put it on screen.
	assert.deepEqual(h.poll()()[0]?.avatar, B, "the newest optimistic pick, not the server's OLD");
	assert.deepEqual(h.bot().avatar, B);
	h.calls[0]?.ok();
	await a;
	assert.deepEqual(h.poll()()[0]?.avatar, B, "A saved but B still queued: still B");
	await tick();
	h.calls[1]?.ok();
	await b;
	assert.equal(h.changes.pending("scout"), false);
	// Queue empty and the poll started after it settled: the list is taken as fetched (e.g. changed from another tab).
	const fetched = [{ slug: "scout", name: "Scout", avatar: OLD }];
	assert.equal(h.changes.merge(fetched, h.changes.clock())[0], fetched[0]);
});

test("a poll whose request started before the change settled cannot bring the old avatar back after it", async () => {
	const h = harness();
	const since = h.changes.clock(); // the poll's request is sent now: the server still says OLD
	const pick = h.changes.change("scout", { avatar: OLD }, A);
	await tick();
	h.calls[0]?.ok();
	await pick;
	assert.equal(h.changes.pending("scout"), false);
	const stale = [{ slug: "scout", name: "Scout", avatar: OLD }];
	assert.deepEqual(h.changes.merge(stale, since)[0]?.avatar, A, "the stale answer is overridden");
	assert.deepEqual(
		h.changes.merge(stale, h.changes.clock())[0]?.avatar,
		OLD,
		"a poll that started after the settle is believed",
	);
});

test("a poll leaves other bots, and bots with no change, exactly as fetched", async () => {
	const h = harness([
		{ slug: "scout", name: "Scout", avatar: OLD },
		{ slug: "kairos", name: "Kairos", avatar: OLD },
	]);
	void h.changes.change("scout", { avatar: OLD }, A);
	const fetched = [
		{ slug: "scout", name: "Scout", avatar: OLD },
		{ slug: "kairos", name: "Kairos", avatar: B },
		{ slug: "iris", name: "Iris" },
	];
	const merged = h.changes.merge(fetched, h.changes.clock());
	assert.deepEqual(merged[0]?.avatar, A);
	assert.equal(merged[1], fetched[1], "same object: untouched");
	assert.equal(merged[2], fetched[2]);
});

// ───────── uploads: the same queue, not optimistic ─────────

const PHOTO = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
const WITH_IMAGE: Bot[] = [{ slug: "scout", name: "Scout", avatar: OLD, avatarImage: "v0" }];
const reason = (promise: Promise<void>): Promise<string> =>
	promise.then(
		() => "ok",
		(cause: Error) => cause.message,
	);

test("an upload is not optimistic: the bot keeps its look while the PUT is in flight, then shows the server's bot (image included)", async () => {
	const h = harness();
	const done = h.changes.upload("scout", h.look(), PHOTO);
	assert.deepEqual(
		h.look(),
		{ avatar: OLD },
		"nothing on screen yet: a blob: URL is blocked by the CSP",
	);
	assert.equal(h.changes.pending("scout"), true);
	await tick();
	assert.equal(h.calls.length, 1);
	assert.equal(h.calls[0]?.kind, "upload");
	assert.equal(h.calls[0]?.image, PHOTO, "the blob the caller prepared is what is sent");
	assert.deepEqual(h.look(), { avatar: OLD }, "still the old look while in flight");
	h.calls[0]?.ok();
	await done;
	assert.deepEqual(h.look(), { avatar: OLD, image: "v1" });
	assert.deepEqual(h.look(), h.serverLook());
	assert.equal(h.changes.pending("scout"), false);
});

test("pick → upload → pick: one request at a time, in the order made; the screen follows the picks and the final server look is the last pick's (no image)", async () => {
	const h = harness(WITH_IMAGE);
	const first = h.changes.change("scout", h.look(), A);
	assert.deepEqual(h.look(), { avatar: A }, "a pick drops the image at once");
	const up = h.changes.upload("scout", h.look(), PHOTO);
	assert.deepEqual(h.look(), { avatar: A }, "the upload changes nothing on screen");
	const last = h.changes.change("scout", h.look(), B);
	assert.deepEqual(h.look(), { avatar: B });
	await tick();
	assert.deepEqual(
		h.calls.map((call) => call.kind),
		["pick"],
		"the upload waits for the first pick",
	);
	h.calls[0]?.ok();
	await first;
	await tick();
	assert.deepEqual(
		h.calls.map((call) => call.kind),
		["pick", "upload"],
		"the last pick waits for the upload",
	);
	h.calls[1]?.ok();
	await up;
	assert.deepEqual(
		h.look(),
		{ avatar: B },
		"the upload's image does not flash over the newer pick",
	);
	await tick();
	assert.deepEqual(
		h.calls.map((call) => call.kind),
		["pick", "upload", "pick"],
	);
	assert.deepEqual(h.calls[2]?.avatar, B);
	h.calls[2]?.ok();
	await last;
	assert.deepEqual(h.serverLook(), { avatar: B }, "the pick that came last cleared the image");
	assert.deepEqual(h.look(), { avatar: B });
});

test("upload → pick: the upload's confirmed image is not shown over the newer queued pick", async () => {
	const h = harness();
	const up = h.changes.upload("scout", h.look(), PHOTO);
	const pick = h.changes.change("scout", h.look(), A);
	await tick();
	h.calls[0]?.ok();
	await up;
	assert.deepEqual(h.look(), { avatar: A }, "no image over the queued pick");
	await tick();
	h.calls[1]?.ok();
	await pick;
	assert.deepEqual(h.look(), { avatar: A });
});

test("a pick or a Reset drops the image from the list at once; refused, the image comes back", async () => {
	const h = harness(WITH_IMAGE);
	const pick = reason(h.changes.change("scout", h.look(), A));
	assert.equal(h.bot().avatarImage, undefined, "gone at once");
	await tick();
	h.calls[0]?.fail("nope");
	assert.equal(await pick, "nope");
	assert.deepEqual(
		h.look(),
		{ avatar: OLD, image: "v0" },
		"back to the confirmed pair, both fields",
	);
	const reset = reason(h.changes.change("scout", h.look(), null));
	assert.deepEqual(h.look(), {}, "Reset: no avatar and no image");
	await tick();
	h.calls[1]?.fail("again");
	assert.equal(await reset, "again");
	assert.deepEqual(h.look(), { avatar: OLD, image: "v0" });
});

test("a refused upload (the newest change) leaves the confirmed pair on screen and rejects with the reason; the queue stays usable", async () => {
	const h = harness(WITH_IMAGE);
	const up = reason(h.changes.upload("scout", h.look(), PHOTO));
	await tick();
	h.calls[0]?.fail("That image is too big");
	assert.equal(await up, "That image is too big");
	assert.deepEqual(h.look(), { avatar: OLD, image: "v0" });
	assert.equal(h.changes.pending("scout"), false);
	const next = h.changes.upload("scout", h.look(), PHOTO);
	await tick();
	assert.equal(h.calls.length, 2, "the next upload is sent");
	h.calls[1]?.ok();
	await next;
	assert.deepEqual(h.look(), { avatar: OLD, image: "v1" });
});

test("a refused pick after a confirmed upload goes back to the upload's pair, not to the one before it", async () => {
	const h = harness();
	const up = h.changes.upload("scout", h.look(), PHOTO);
	const pick = reason(h.changes.change("scout", h.look(), A));
	await tick();
	h.calls[0]?.ok();
	await up;
	await tick();
	h.calls[1]?.fail("B refused");
	assert.equal(await pick, "B refused");
	assert.deepEqual(h.look(), { avatar: OLD, image: "v1" }, "what the server really holds");
	assert.deepEqual(h.look(), h.serverLook());
});

test("an upload refused while a newer pick is queued is moot (the pick decides); a pick refused while a newer upload is queued is moot too", async () => {
	const h = harness();
	const up = h.changes.upload("scout", h.look(), PHOTO);
	const pick = h.changes.change("scout", h.look(), A);
	await tick();
	h.calls[0]?.fail("upload refused");
	assert.equal(await up, undefined, "no error for the older change");
	assert.deepEqual(h.look(), { avatar: A });
	await tick();
	h.calls[1]?.ok();
	await pick;
	assert.deepEqual(h.look(), { avatar: A });
	const first = h.changes.change("scout", h.look(), B);
	const second = reason(h.changes.upload("scout", h.look(), PHOTO));
	await tick();
	h.calls[2]?.fail("pick refused");
	assert.equal(await first, undefined);
	await tick();
	h.calls[3]?.fail("upload refused too");
	assert.equal(await second, "upload refused too", "the newest change says why");
	assert.deepEqual(h.look(), { avatar: A }, "the last confirmed look");
});

test("the poll while an upload is pending cannot replace the bot's look; one that started before the upload settled cannot bring the old image back", async () => {
	const h = harness(WITH_IMAGE);
	const since = h.changes.clock();
	const up = h.changes.upload("scout", h.look(), PHOTO);
	await tick();
	// Another tab changed the avatar meanwhile: not believed while this bot has a change pending.
	const other = [{ slug: "scout", name: "Scout", avatar: B, avatarImage: "v9" }];
	assert.deepEqual(lookOf(h.changes.merge(other, h.changes.clock())[0] as Bot), {
		avatar: OLD,
		image: "v0",
	});
	h.calls[0]?.ok();
	await up;
	const stale = [{ slug: "scout", name: "Scout", avatar: OLD, avatarImage: "v0" }];
	assert.deepEqual(
		lookOf(h.changes.merge(stale, since)[0] as Bot),
		{ avatar: OLD, image: "v1" },
		"stale poll overridden",
	);
	assert.equal(h.changes.merge(stale, h.changes.clock())[0], stale[0], "a later poll is believed");
});

test("merge overrides both fields while a pick is pending: the server's image does not show over the pick, and the pick's missing image is not filled in", async () => {
	const h = harness(WITH_IMAGE);
	void h.changes.change("scout", h.look(), A);
	await tick();
	const merged = h.poll()();
	assert.deepEqual(lookOf(merged[0] as Bot), { avatar: A });
	assert.equal(merged[0]?.avatarImage, undefined);
});
