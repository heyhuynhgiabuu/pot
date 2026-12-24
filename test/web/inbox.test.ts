// The Needs you inbox's pure view model (web/src/inbox.ts, issue 29): row keys, the plain words, the undo window and the
// live-region announcement. Behaviour, no DOM.
import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalInfo, NeedsYouItem } from "../../web/src/api.ts";
import { approvalLine, approvalPlain } from "../../web/src/approvals.ts";
import {
	announceRise,
	announceText,
	cancelledNotice,
	canDecide,
	createUndoQueue,
	decisionWords,
	inboxWakeDelay,
	itemKey,
	itemMeta,
	itemPlain,
	itemRule,
	itemTitle,
	itemUrl,
	liveInboxKeys,
	needsYouKey,
	originWords,
	replyCancelledNotice,
	resolvedMeta,
	resolvedOutcome,
	rowApproval,
	sameDay,
	sentLabel,
	snoozeOptions,
	snoozeWakeDelay,
	snoozeWords,
	UNDO_WINDOW_MS,
	undoLeft,
} from "../../web/src/inbox.ts";

const approval = (over: Partial<ApprovalInfo> = {}): ApprovalInfo => ({
	id: "a1",
	bot: "alpha",
	conversation: 7,
	origin: "chat",
	kind: "egress",
	method: "POST",
	host: "site.test",
	pathPreview: "/x",
	status: "pending",
	createdAt: 1_000,
	expiresAt: null,
	decidedBy: "",
	decidedAt: null,
	...over,
});

const card = (over: Partial<ApprovalInfo> = {}): NeedsYouItem => ({
	kind: "approval",
	at: 1_000,
	approval: approval(over),
});

const job: NeedsYouItem = {
	kind: "job",
	at: 2_000,
	job: { bot: "beta", id: "j1", title: "Nightly tidy", createdAt: 1_500, startedAt: 2_000 },
};

test("itemKey tells an approval card and a job row apart, stably", () => {
	assert.equal(itemKey(card()), "approval:alpha:7:a1");
	assert.equal(itemKey(job), "job:beta:j1");
	assert.notEqual(
		itemKey(card()),
		itemKey(card({ id: "a2" })),
		"a different card is a different row",
	);
});

test("liveInboxKeys keeps decisions for pending and snoozed requests, excluding resolved requests", () => {
	const snoozed = card({ id: "a2" });
	assert.deepEqual(
		liveInboxKeys({
			items: [card(), job],
			snoozed: [{ item: snoozed, until: null }],
			resolved: [{ at: 3_000, approval: approval({ id: "a3", status: "denied" }) }],
		}),
		new Set([itemKey(card()), itemKey(job), itemKey(snoozed)]),
	);
});

test("originWords names where the ask came from in plain words", () => {
	assert.equal(originWords(card()), "Chat");
	assert.equal(
		originWords({ kind: "approval", at: 1_000, room: true, approval: approval() }),
		"Group chat",
	);
	assert.equal(originWords(card({ origin: "routine" })), "Routine");
	assert.equal(originWords(card({ origin: "bot" })), "Another bot");
	assert.equal(originWords(job), "Background job");
});

test("itemTitle and itemPlain reuse the card's own words; a job row says what it is", () => {
	const a = approval({ kind: "login", host: "accounts.example.com" });
	assert.equal(
		itemTitle(card({ kind: "login", host: "accounts.example.com" }), "Alpha"),
		"Allow Alpha to sign in to accounts.example.com with your saved login?",
	);
	assert.equal(itemPlain(card(a)), approvalPlain(a));
	assert.equal(itemTitle(job, "Beta"), "Nightly tidy");
	assert.match(itemPlain(job), /paused/);
	assert.equal(rowApproval(job), undefined);
	assert.equal(rowApproval(card())?.id, "a1");
});

test("decisionWords: deny is Deny; allow is Allow once, except a login which has no once", () => {
	assert.equal(decisionWords("deny", approval()), "Deny");
	assert.equal(decisionWords("allow", approval()), "Allow once");
	assert.equal(decisionWords("allow", approval({ kind: "login" })), "Allow");
});

test("itemMeta: when it was raised, where it came from, and the job it belongs to", () => {
	const now = Date.UTC(2026, 10, 22, 12, 0);
	assert.match(itemMeta(card({ jobTitle: "Nightly tidy" }), now), /job “Nightly tidy”/);
	assert.match(itemMeta(card(), now), /Chat/);
	assert.match(itemMeta(job, now), /Background job/);
});

test("undoLeft counts down to zero at the window's end", () => {
	const decision = { key: "k", decision: "allow" as const, approval: approval(), at: 10_000 };
	assert.equal(undoLeft(decision, 10_000), UNDO_WINDOW_MS);
	assert.equal(undoLeft(decision, 10_000 + UNDO_WINDOW_MS - 1), 1);
	assert.equal(undoLeft(decision, 10_000 + UNDO_WINDOW_MS), 0);
});

test("itemUrl and itemRule put the card's address and rule on the row; canDecide hides Allow on skill cards", () => {
	// The blocker fix: a web card's FULL address (query included) is on the row itself, never only in a collapsed place.
	const web = card({
		kind: "web",
		method: "GET",
		host: "example.com",
		pathPreview: "https://example.com/a?b=1",
	});
	assert.equal(itemUrl(web), "https://example.com/a?b=1");
	assert.equal(itemUrl(card()), undefined, "not a web card: no address line");
	assert.equal(itemRule(card()), undefined, "no rule consulted: no rule line");
	assert.equal(
		itemRule(card({ rule: { kind: "matched", text: "example.com" } })),
		'Matches your rule: "example.com"',
	);
	assert.equal(
		itemRule(card({ rule: { kind: "failed" } })),
		"Couldn't check your rules, so this asks first.",
	);
	assert.equal(canDecide(web), true);
	assert.equal(canDecide(card({ kind: "skill", method: "review", body: "long body" })), false);
	assert.equal(canDecide(job), false, "a job row has no card to decide here");
	// A web card with no address says so on the row, exactly like the card does.
	assert.equal(
		itemUrl(card({ kind: "web", method: "GET", host: "", pathPreview: "" })),
		"(no address)",
	);
});

test("canDecide is an allowlist: the row shows the ask flattened to one line, so only kinds whose one line IS the whole ask can be allowed here", () => {
	for (const kind of ["egress", "tool", "web", "login"] as const)
		assert.equal(canDecide(card({ kind })), true, `${kind}: Allow on the row`);
	for (const kind of ["computer", "skill"] as const)
		assert.equal(
			canDecide(card({ kind })),
			false,
			`${kind}: decided on the card, the row only opens it`,
		);
	assert.equal(canDecide(job), false, "a job row has no card to decide here");
});

test("sentLabel: Sent when the server recorded the asked decision; the card's own words when another tab decided first", () => {
	const tool = { kind: "tool" as const, method: "POST", host: "site.test", pathPreview: "/x" };
	assert.equal(sentLabel(approval({ ...tool, status: "allowed" }), "allow"), "Sent");
	assert.equal(sentLabel(approval({ ...tool, status: "denied" }), "deny"), "Sent");
	// Allow was clicked, but the card had already been denied elsewhere: the row says what the server holds.
	const denied = approval({ ...tool, status: "denied" });
	assert.notEqual(sentLabel(denied, "allow"), "Sent");
	assert.match(sentLabel(denied, "allow"), /^Denied/);
	const allowed = approval({ ...tool, status: "allowed" });
	assert.match(sentLabel(allowed, "deny"), /^Allowed once/);
});

test("cancelledNotice: words only when waiting decisions were actually cancelled", () => {
	assert.equal(cancelledNotice(0), undefined, "nothing waiting: no notice");
	assert.equal(cancelledNotice(1), "1 waiting decision was cancelled — nothing was sent.");
	assert.equal(cancelledNotice(2), "2 waiting decisions were cancelled — nothing was sent.");
});

test("announceText: silent when empty, one thing / many things otherwise", () => {
	assert.equal(announceText(0), "");
	assert.equal(announceText(1), "1 thing needs you");
	assert.equal(announceText(3), "3 things need you");
});

test("announceRise: the sidebar's live region speaks only for a rise after the first read, never on the inbox page", () => {
	// The first read is not news, whatever it holds.
	assert.equal(announceRise(undefined, 3, false), "", "the first load announces nothing");
	assert.equal(announceRise(undefined, 0, false), "");
	// A rise: the new count, in words. A fall, no change: silence (the region is cleared, so the same words can recur).
	assert.equal(announceRise(1, 2, false), "2 things need you");
	assert.equal(announceRise(0, 1, false), "1 thing needs you");
	assert.equal(announceRise(2, 1, false), "", "a fall announces nothing");
	assert.equal(announceRise(2, 0, false), "");
	assert.equal(announceRise(2, 2, false), "");
	// While the inbox page is open its own region speaks: the sidebar says nothing.
	assert.equal(announceRise(1, 4, true), "", "quiet on the inbox page");
	// No read yet (signed out): nothing to say.
	assert.equal(announceRise(1, undefined, false), "");
	// The same words twice in a row still reach a screen reader: the silence in between emptied the region.
	assert.equal(announceRise(1, 2, false), "2 things need you");
	assert.equal(announceRise(2, 1, false), "");
	assert.equal(announceRise(1, 2, false), "2 things need you");
});

test("createUndoQueue: the decision is sent only when the window ends; undo means it is never sent", async () => {
	const sent: string[] = [];
	const queue = createUndoQueue((d) => sent.push(d.key), 20);
	const decision = { key: "k1", decision: "deny" as const, approval: approval(), at: 0 };
	assert.equal(queue.start(decision), true);
	assert.equal(queue.start(decision), false, "one window per row");
	assert.equal(queue.pending().length, 1);
	queue.undo("k1");
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.deepEqual(sent, [], "undone: nothing was ever sent");
	assert.equal(queue.pending().length, 0);

	queue.start({ ...decision, key: "k2" });
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.deepEqual(sent, ["k2"], "the window ended: sent once");
	assert.equal(queue.pending().length, 0, "a sent decision has no Undo left");
});

test("snoozeOptions: 1 hour or tomorrow 9:00 local — every choice has a return time (no indefinite snooze) and none decides the card", () => {
	const now = new Date(2026, 10, 22, 15, 30).getTime();
	const options = snoozeOptions(now);
	assert.deepEqual(
		options.map((option) => option.words),
		["1 hour", "Tomorrow 9:00"],
		'the "Until I unsnooze" choice is gone',
	);
	assert.equal(options[0].until, now + 3_600_000);
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	assert.equal(options[1].until, tomorrow.getTime(), "tomorrow 9:00 local, always in the future");
	assert.ok(
		options.every((option) => option.until > now),
		"every choice has a return time in the future: none snoozes until unsnoozed",
	);
});

test("snoozeWords: a time says when it comes back; null (a snooze saved with no end, before that choice was removed) still reads", () => {
	const now = new Date(2026, 10, 22, 15, 30).getTime();
	assert.equal(snoozeWords(null, now), "Snoozed until you unsnooze");
	assert.match(snoozeWords(now + 3_600_000, now), /^Snoozed until /);
});

test("sameDay and resolvedMeta: resolved-today grouping and the who/where line", () => {
	const now = new Date(2026, 10, 22, 15, 30).getTime();
	assert.equal(sameDay(now - 60_000, now), true);
	assert.equal(sameDay(now - 86_400_000, now), false, "yesterday is not today");
	const resolved = approval({ status: "allowed", decidedBy: "user", decidedAt: now - 1_000 });
	const meta = resolvedMeta(resolved, now - 1_000, now, "Pi");
	assert.match(meta, /you/);
	assert.match(meta, /Pi/, "the bot's name is in the meta line");
	assert.match(resolvedMeta(approval({ origin: "routine" }), now, now, "Pi"), /Routine/);
	assert.match(resolvedMeta(approval({ decidedBy: "system" }), now, now, "Pi"), /Safety checks/);
});

test("resolvedOutcome: the resolved row's outcome words come from the slim DTO", () => {
	assert.equal(resolvedOutcome(approval({ status: "allowed" })), "Allowed once");
	assert.equal(resolvedOutcome(approval({ status: "allowed", kind: "login" })), "Signed in");
	assert.equal(resolvedOutcome(approval({ status: "denied" })), "Denied");
	assert.equal(resolvedOutcome(approval({ status: "allowed", kind: "bot" })), "Made");
	assert.equal(resolvedOutcome(approval({ status: "denied", kind: "bot" })), "Not now");
	assert.equal(resolvedOutcome(approval({ status: "expired" })), "Expired");
	assert.equal(resolvedOutcome(approval({ status: "cancelled" })), "Cancelled");
});

test("resolvedOutcome: a bot card reads as the chat card does in every state — Made, Not now, Withdrawn (never Cancelled; Devin QA 2026-11-23)", () => {
	// The bot took its proposal back: the chat card collapses to "Withdrawn: the bot was not made" (approvals.ts), and the
	// "Done today" row says the same word.
	assert.equal(resolvedOutcome(approval({ status: "cancelled", kind: "bot" })), "Withdrawn");
	assert.equal(resolvedOutcome(approval({ status: "expired", kind: "bot" })), "Expired");
	for (const kind of ["web", "egress", "tool", "skill", "computer", "login"] as const)
		assert.equal(resolvedOutcome(approval({ status: "cancelled", kind })), "Cancelled", kind);
	const withdrawn = approval({ status: "cancelled", kind: "bot" });
	assert.match(approvalLine(withdrawn), /^Withdrawn: /, "the chat card's own words agree");
});

test("needsYouKey: j/k and arrows move, modifiers and typing do not, arrows yield to previews and menus", () => {
	const plain = { tagName: "DIV", isContentEditable: false, inPre: false, inMenu: false };
	const typing = { tagName: "TEXTAREA", isContentEditable: false, inPre: false, inMenu: false };
	const pre = { tagName: "PRE", isContentEditable: false, inPre: true, inMenu: false };
	const menu = { tagName: "BUTTON", isContentEditable: false, inPre: false, inMenu: true };
	const noMods = { ctrl: false, meta: false, alt: false };
	assert.equal(needsYouKey("j", noMods, plain), "next");
	assert.equal(needsYouKey("k", noMods, plain), "prev");
	assert.equal(needsYouKey("ArrowDown", noMods, plain), "next");
	assert.equal(needsYouKey("ArrowUp", noMods, plain), "prev");
	assert.equal(needsYouKey("j", { ...noMods, meta: true }, plain), undefined, "⌘J is not ours");
	assert.equal(needsYouKey("k", { ...noMods, ctrl: true }, plain), undefined);
	assert.equal(needsYouKey("ArrowDown", { ...noMods, alt: true }, plain), undefined);
	assert.equal(needsYouKey("j", noMods, typing), undefined, "typing keeps every key");
	assert.equal(
		needsYouKey("ArrowDown", noMods, pre),
		undefined,
		"a scrollable preview keeps the arrows",
	);
	assert.equal(needsYouKey("ArrowUp", noMods, menu), undefined, "an open menu keeps the arrows");
	assert.equal(needsYouKey("j", noMods, pre), "next", "j/k still work over a preview");
	assert.equal(needsYouKey("k", noMods, menu), "prev", "j/k still work over a menu");
	assert.equal(needsYouKey("x", noMods, plain), undefined);
});

test("replyCancelledNotice: silent when nothing was cancelled, plain count otherwise", () => {
	assert.equal(replyCancelledNotice(0), undefined);
	assert.equal(replyCancelledNotice(1), "Sent — 1 waiting request in this chat was cancelled.");
	assert.equal(replyCancelledNotice(3), "Sent — 3 waiting requests in this chat were cancelled.");
});

test("snoozeOptions with the owner's timezone: tomorrow 9:00 is the owner's morning, across DST and a month boundary", () => {
	const zone = "America/New_York";
	const at = (iso: string) => new Date(iso).getTime();
	// Spring forward (2026-03-08): the day after is 9:00 EDT (UTC-4), not UTC-5.
	const beforeDst = at("2026-03-07T12:00:00-05:00");
	const spring = snoozeOptions(beforeDst, zone).find((o) => o.id === "tomorrow");
	assert.equal(new Date(spring?.until ?? 0).toISOString(), "2026-03-08T13:00:00.000Z", "9:00 EDT");
	// Fall back (2026-11-01): 9:00 EST (UTC-5).
	const fall = snoozeOptions(at("2026-10-31T12:00:00-04:00"), zone).find(
		(o) => o.id === "tomorrow",
	);
	assert.equal(new Date(fall?.until ?? 0).toISOString(), "2026-11-01T14:00:00.000Z", "9:00 EST");
	// Month boundary: Jan 31 → Feb 1 9:00.
	const month = snoozeOptions(at("2026-01-31T12:00:00-05:00"), zone).find(
		(o) => o.id === "tomorrow",
	);
	assert.equal(new Date(month?.until ?? 0).toISOString(), "2026-02-01T14:00:00.000Z");
	// The browser's zone is ignored when the owner's is given: same instant, Tokyo owner.
	const tokyo = snoozeOptions(beforeDst, "Asia/Tokyo").find((o) => o.id === "tomorrow");
	assert.equal(
		new Date(tokyo?.until ?? 0).toISOString(),
		"2026-03-09T00:00:00.000Z",
		"9:00 JST — it is already Mar 8 in Tokyo",
	);
});

test("snoozeWakeDelay: the poll comes back at the earliest snooze end, capped by the usual cadence", () => {
	const now = 1_000_000;
	const snoozed = [
		{
			item: {
				kind: "job",
				at: now,
				job: { bot: "pi", id: "j1", title: "t", createdAt: 1, startedAt: 1 },
			},
			until: now + 5_000,
		},
		{
			item: {
				kind: "job",
				at: now,
				job: { bot: "pi", id: "j2", title: "t", createdAt: 1, startedAt: 1 },
			},
			until: now + 20_000,
		},
	] as const;
	assert.equal(snoozeWakeDelay(snoozed, now, 30_000), 5_250, "the earliest end plus a beat");
	assert.equal(snoozeWakeDelay(snoozed, now + 5_000, 30_000), 1_000, "at the boundary");
	assert.equal(snoozeWakeDelay(snoozed, now + 5_001, 30_000), 1_000, "just elapsed");
	assert.equal(snoozeWakeDelay(snoozed.slice(1), now + 10_000, 30_000), 10_250);
	assert.equal(
		snoozeWakeDelay([{ ...snoozed[0], until: null }], now, 30_000),
		30_000,
		"until-unsnoozed never wakes",
	);
	assert.equal(snoozeWakeDelay([], now, 30_000), 30_000);
});

test("inboxWakeDelay: tracks snooze and positive approval expiresAt, ignores 0/null, clamps >24.8d, and returns undefined when idle", () => {
	const now = 1_000_000;
	const makeApproval = (expiresAt: number | null) => ({
		kind: "approval" as const,
		at: now,
		approval: {
			id: "a1",
			bot: "pi",
			conversation: 1,
			origin: "chat" as const,
			kind: "web" as const,
			method: "GET",
			host: "example.test",
			pathPreview: "/",
			status: "pending" as const,
			decidedBy: "",
			decidedAt: null,
			createdAt: now,
			expiresAt,
		},
	});
	assert.equal(inboxWakeDelay(undefined, now), undefined);
	assert.equal(inboxWakeDelay({ items: [], snoozed: [], resolved: [] }, now), undefined);
	assert.equal(inboxWakeDelay({ items: [], snoozed: [], resolved: [] }, now, 30_000), 30_000);
	assert.equal(
		inboxWakeDelay(
			{ items: [makeApproval(null), makeApproval(0)], snoozed: [], resolved: [] },
			now,
		),
		undefined,
		"null and zero expiresAt never schedule timers",
	);
	assert.equal(
		inboxWakeDelay({ items: [makeApproval(now + 12_000)], snoozed: [], resolved: [] }, now),
		12_250,
	);
	assert.equal(
		inboxWakeDelay(
			{
				items: [makeApproval(now + 40_000)],
				snoozed: [{ item: makeApproval(now + 8_000), until: now + 50_000 }],
				resolved: [],
			},
			now,
		),
		8_250,
		"picks soonest expiry across active items and snoozed approvals",
	);
	assert.equal(
		inboxWakeDelay({ items: [makeApproval(now + 3_000_000_000)], snoozed: [], resolved: [] }, now),
		2_147_483_647,
		"clamps >24.8 days to max signed 32-bit setTimeout delay",
	);
});
