// Swappable primary bot, API slice (user decision 2026-11-19): `POST /api/primary { slug }` moves the ROLE, the bot DTO
// carries `primary`, and pin/hide/delete answer 403 for the bot that holds it. The web slice builds its "Replace with a
// different bot" menu on exactly this contract. Faux provider, sandbox off, real HTTP server + session cookie.

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc } from "@earendil-works/pi-durable";
import { botBySlug, botInstructions, PrimaryDoc } from "../../src/core/bots.ts";
import { scriptedFauxResponses } from "../helpers/faux-bot.ts";
import { until, withServer } from "./helpers.ts";

// These tests assert the default primary role text; a shell that sets PI_BOT_PRIMARY_ROLE would change it.
const savedPrimaryRole = process.env.PI_BOT_PRIMARY_ROLE;
before(() => {
	delete process.env.PI_BOT_PRIMARY_ROLE;
});
after(() => {
	if (savedPrimaryRole !== undefined) process.env.PI_BOT_PRIMARY_ROLE = savedPrimaryRole;
});

const ctx = BACKGROUND_CONTEXT;

type Dto = {
	slug: string;
	primary: boolean;
	pinned: boolean;
	pinnedAt: number | null;
	hidden: boolean;
};

/** The bots list, by slug. */
async function bots(h: { get: (path: string) => Promise<{ json: { bots: Dto[] } }> }) {
	const list = (await h.get("/api/bots")).json.bots;
	return Object.fromEntries(list.map((bot) => [bot.slug, bot])) as Record<string, Dto>;
}

test("POST /api/primary: 200 {primary}, the DTO flag moves, the stored docs follow; 400/404/409 as designed", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", name: "Scout", role: "You watch the news." });
		// A fresh install: pi holds the role, and exactly one DTO says so.
		const start = await bots(h);
		assert.equal(start.pi?.primary, true);
		assert.equal(start.scout?.primary, false);

		const swapped = await h.post("/api/primary", { slug: "scout" });
		assert.equal(swapped.status, 200);
		assert.deepEqual(swapped.json, { primary: "scout" });
		const after = await bots(h);
		assert.equal(after.pi?.primary, false);
		assert.equal(after.scout?.primary, true);
		assert.deepEqual(
			Object.values(after)
				.filter((bot) => bot.primary)
				.map((bot) => bot.slug),
			["scout"],
			"exactly one bot is the primary",
		);

		// Stored docs, read through the harness (not the DTO).
		assert.equal((await h.bot.harness.snapshot(PrimaryDoc, ctx))?.slug, "scout");
		const scout = await botBySlug(h.bot.harness, "scout");
		assert.ok(scout);
		assert.equal(
			(await h.bot.harness.snapshot(AgentDoc, scout.conversationId, ctx))?.instructions,
			"You watch the news.",
			"the new primary keeps the plain role",
		);
		const pi = await botBySlug(h.bot.harness, "pi");
		assert.ok(pi);
		assert.equal(pi.role, "You are Pi Bot, a capable, concise AI teammate.");
		assert.equal(
			(await h.bot.harness.snapshot(AgentDoc, pi.conversationId, ctx))?.instructions,
			botInstructions(pi.role),
			"the old primary gets the card rule",
		);

		// The old primary is pinned first, the new one is not pinned and not hidden.
		assert.equal(after.pi?.pinned, true);
		assert.ok((after.pi?.pinnedAt ?? 0) > 0);
		assert.equal(after.scout?.pinned, false);
		assert.equal(after.scout?.pinnedAt, null);
		assert.equal(after.scout?.hidden, false);

		// Idempotent: sending the same slug again is 200 and writes nothing.
		const again = await h.post("/api/primary", { slug: "scout" });
		assert.equal(again.status, 200);
		assert.deepEqual(again.json, { primary: "scout" });

		// Refusals.
		const bad = await h.post("/api/primary", { slug: "Not A Slug" });
		assert.equal(bad.status, 400);
		assert.match(bad.json.error, /"slug" must be a lowercase letter/);
		assert.equal((await h.post("/api/primary", {})).status, 400);
		assert.equal((await h.post("/api/primary", { slug: 5 })).status, 400);
		const missing = await h.post("/api/primary", { slug: "ghost" });
		assert.equal(missing.status, 404);
		assert.match(missing.json.error, /unknown bot "ghost"/);

		// Session + Origin + JSON rules, exactly like every other mutation.
		assert.equal(
			(await h.request("POST", "/api/primary", { body: { slug: "pi" }, cookie: false })).status,
			401,
		);
		assert.equal(
			(await h.request("POST", "/api/primary", { body: { slug: "pi" }, proper: false })).status,
			403,
		);
		assert.equal(
			(
				await h.request("POST", "/api/primary", {
					raw: "slug=pi",
					headers: { Origin: h.origin, "Content-Type": "text/plain" },
				})
			).status,
			415,
			"a JSON body is required, as on every mutation",
		);
		assert.equal((await h.get("/api/primary")).status, 405, "GET is not a route");
		// None of the refusals moved the role.
		assert.equal((await bots(h)).scout?.primary, true);
	});
});

test("POST /api/primary while either bot works: 409 with the delete-style sentence, and the role does not move", async () => {
	await withServer(
		async (h) => {
			await h.post("/api/bots", { slug: "scout", name: "Scout", role: "Scout." });
			// scout is working (a slow tool keeps its run open): fresh responses per run, then wait until it is live.
			h.bot.faux.setResponses(scriptedFauxResponses());
			await h.post("/api/bots/scout/messages", { text: "work", requestId: "primary-busy" });
			await until(
				async () => (await h.get("/api/bots/scout/messages")).json.busy,
				5000,
				"scout busy",
			);
			const busy = await h.post("/api/primary", { slug: "scout" });
			assert.equal(busy.status, 409);
			assert.match(
				busy.json.error,
				/^Scout is working\. Stop it first, or wait until it finishes\.$/,
			);
			assert.equal((await bots(h)).scout?.primary, false);
			// And with pi working, the other direction is refused too. A live run is what `botBusy` reads (`pi.live`), the
			// doc a real run writes; placed here so the test does not depend on a second faux run's timing.
			await h.post("/api/bots/scout/abort");
			await until(async () => !(await h.get("/api/bots/scout/messages")).json.busy, 8000, "idle");
			await h.bot.harness.commit(async (tx) => {
				const live = await tx.doc(LiveDoc, h.bot.root.id);
				live.run = { inputs: [], startedAt: 1, attempt: 1 } as unknown as NonNullable<
					typeof live.run
				>;
			}, BACKGROUND_CONTEXT);
			const other = await h.post("/api/primary", { slug: "scout" });
			assert.equal(other.status, 409);
			assert.match(other.json.error, /Pi Bot is working\. Stop it first/);
			assert.equal((await bots(h)).pi?.primary, true);
		},
		{ slowToolMs: 1200 },
	);
});

test("pin, hide and delete of the bot that holds the role: 403 with plain words; rename, role and avatar still allowed; pi is deletable after a swap", async () => {
	await withServer(async (h) => {
		await h.post("/api/bots", { slug: "scout", name: "Scout", role: "Scout." });
		const patch = (slug: string, body: unknown) =>
			h.request("PATCH", `/api/bots/${slug}`, { body });
		const primaryOf = async () => (await bots(h)).pi?.primary === true;

		// pi holds the role.
		const pinned = await patch("pi", { pinned: true });
		assert.equal(pinned.status, 403);
		assert.match(pinned.json.error, /primary bot is always on top/);
		assert.equal((await patch("pi", { hidden: true })).status, 403);
		const deleted = await h.request("DELETE", "/api/bots/pi");
		assert.equal(deleted.status, 403);
		assert.match(deleted.json.error, /^Pi Bot is your main bot, so it can't be deleted/);
		// Rename, role and avatar stay allowed for the primary.
		assert.equal((await patch("pi", { name: "Pi Prime" })).status, 200);
		assert.equal((await patch("pi", { role: "You keep the calendar." })).status, 200);
		const avatar = await patch("pi", { avatar: { shape: "blob", color: 3 } });
		assert.equal(avatar.status, 200);
		assert.deepEqual(avatar.json.bot.avatar, { shape: "blob", color: 3 });

		// After the swap the roles flip: scout is protected, pi is not.
		assert.ok(await primaryOf());
		assert.equal((await h.post("/api/primary", { slug: "scout" })).status, 200);
		const scoutPinned = await patch("scout", { pinned: true });
		assert.equal(scoutPinned.status, 403);
		assert.equal((await patch("scout", { hidden: true })).status, 403);
		const scoutDelete = await h.request("DELETE", "/api/bots/scout");
		assert.equal(scoutDelete.status, 403);
		assert.match(scoutDelete.json.error, /^Scout is your main bot, so it can't be deleted/);
		// pi may now be pinned (it is an ordinary bot) and deleted.
		assert.equal((await patch("pi", { pinned: true })).status, 200);
		const piDelete = await h.request("DELETE", "/api/bots/pi");
		assert.equal(piDelete.status, 200);
		assert.deepEqual(
			(await h.get("/api/bots")).json.bots.map((bot: { slug: string }) => bot.slug),
			["scout"],
		);
		assert.equal((await bots(h)).scout?.primary, true, "the pointer is untouched by the delete");
		assert.equal((await h.request("DELETE", "/api/bots/pi")).status, 404, "already gone");
	});
});
