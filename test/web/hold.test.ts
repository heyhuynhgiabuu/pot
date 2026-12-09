// "Hold while hovered" (web/src/hold.ts, useHeldWhileHovered.ts; docs/design.md "Needs you v2" › Sidebar section): the
// sidebar's Needs you entry appears or leaves only while the pointer is outside the sidebar and the focus is not on the
// entry itself. The decision is pure and tested here; the listening is checked on the source (the project's way for DOM
// wiring).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { heldShown } from "../../web/src/hold.ts";

const source = (name: string): string =>
	readFileSync(new URL(`../../web/src/${name}`, import.meta.url), "utf8");

test("heldShown: outside the sidebar the fact lands at once; inside (the pointer over it, or the focus on the entry) what is on screen stays", () => {
	// Outside: a new ask shows the entry, the last one leaving hides it.
	assert.equal(heldShown(true, false, false), true, "appear");
	assert.equal(heldShown(false, false, true), false, "vanish");
	assert.equal(heldShown(true, false, true), true);
	assert.equal(heldShown(false, false, false), false);
	// Inside: neither a show nor a hide — the entry must not appear or vanish under the pointer, nor take the focus with it.
	assert.equal(heldShown(true, true, false), false, "a new ask waits");
	assert.equal(heldShown(false, true, true), true, "the last ask leaving waits");
	assert.equal(heldShown(false, true, false), false, "nothing changes its mind");
	assert.equal(heldShown(true, true, true), true);
});

test("heldShown: a change that came while the user was inside lands when the pointer leaves (the same sequence the hook runs)", () => {
	let shown = false;
	shown = heldShown(true, false, shown);
	assert.equal(shown, true, "something waits: the entry is there");
	// The pointer is over the sidebar when the last ask is resolved elsewhere…
	shown = heldShown(false, true, shown);
	assert.equal(shown, true, "…and stays under the pointer");
	// …until the pointer leaves (or the focus does): only then it goes.
	shown = heldShown(false, false, shown);
	assert.equal(shown, false);
	// The other way round: an ask arrives while the pointer is over the bot list, and shows once it leaves.
	shown = heldShown(true, true, shown);
	assert.equal(shown, false, "nothing appears under the pointer");
	shown = heldShown(true, false, shown);
	assert.equal(shown, true);
});

test("heldShown: the focus on a bot row of the sidebar holds nothing — an empty heading goes once the pointer has left (Devin QA 2026-11-23)", () => {
	// The repro: the last ask is resolved while the pointer is over the sidebar, then a bot is clicked (its row keeps the
	// focus) and the pointer moves into the chat. `inside` is the pointer over the sidebar OR the focus on the Needs you
	// entry; a clicked bot row is neither.
	let shown = heldShown(true, false, false);
	assert.equal(shown, true, "an ask waits: the heading is there");
	shown = heldShown(false, true, shown); // resolved elsewhere, the pointer over the sidebar
	assert.equal(shown, true, "held under the pointer");
	shown = heldShown(false, false, shown); // the pointer left; the focus is on the clicked bot row, not on the entry
	assert.equal(shown, false, "the empty heading goes");
	// The focus on the entry itself (a row being operated) still holds until it leaves.
	assert.equal(heldShown(false, true, true), true);
});

test("useHeldWhileHovered (source): the sidebar's pointerleave and focusout apply the held change; the focus asked is the entry's, never the sidebar's; the entry's gate is the hook", () => {
	const hook = source("useHeldWhileHovered.ts");
	assert.match(hook, /sidebar\.addEventListener\("pointerenter", pointerEnter\)/);
	assert.match(hook, /sidebar\.addEventListener\("pointerleave", pointerLeave\)/);
	assert.match(hook, /sidebar\.addEventListener\("focusout", focusOut\)/);
	// The focus is asked of the ENTRY (`:focus-within` on the element that would appear or leave), at the event and when a
	// fact lands. Asking the sidebar is the bug (Devin QA 2026-11-23): a clicked bot row kept the hold forever.
	assert.doesNotMatch(hook, /focusInside\(sidebar\)/, "the sidebar's focus-within holds nothing");
	assert.match(
		hook,
		/function focusInside\(entry: HTMLElement \| null\): boolean \{\s*return entry\?\.matches\(":focus-within"\) === true;/,
	);
	assert.match(
		hook,
		/const pointerLeave = \(\): void => \{\s*latest\.current\.pointer = false;[\s\S]*?apply\(focusInside\(entryRef\.current\)\);/,
		"pointerleave asks again with the entry's focus (read at the event: the bell mounts with the hold)",
	);
	assert.match(hook, /latest\.current\.want = want;\s*apply\(focusInside\(entryRef\.current\)\);/);
	assert.match(
		hook,
		/const focusOut = \(event: FocusEvent\): void => \{[\s\S]*?const entry = entryRef\.current;\s*if \(entry && event\.relatedTarget instanceof Node && entry\.contains\(event\.relatedTarget\)\)\s*return;\s*apply\(false\);/,
		"only focus moving to something else IN the entry keeps holding; the sidebar's other controls are leaving",
	);
	assert.match(
		hook,
		/heldShown\(latest\.current\.want, latest\.current\.pointer \|\| focused, onScreen\)/,
		"the pure decision reads the fact and the pointer mark it holds, plus the focus",
	);
	// The first render follows the fact (nothing is held yet).
	assert.match(hook, /useState\(want\)/);
	// The listeners go with the element.
	for (const name of ["pointerenter", "pointerleave", "focusout"])
		assert.match(hook, new RegExp(`sidebar\\.removeEventListener\\("${name}", \\w+\\)`));
	// The rail's bell is held on "something waits or the inbox page is open"; the wide section has its own hold on the
	// pending count only, so leaving an open inbox page never leaves an empty "Needs you" heading under the pointer. Each
	// hold names its own entry: the bell button, the section element.
	const sidebar = source("Sidebar.tsx");
	assert.match(sidebar, /const wantsNeedsYou = needsYou > 0 \|\| props\.inboxOpen === true;/);
	assert.match(sidebar, /const inboxButton = useRef<HTMLButtonElement>\(null\);/);
	assert.match(sidebar, /useHeldWhileHovered\(wantsNeedsYou, aside, inboxButton\)/);
	assert.match(
		sidebar,
		/ref=\{inboxButton\}\s*className=\{props\.inboxOpen \? "ghost side-btn inbox-btn open"/,
	);
	assert.match(sidebar, /onOpenInbox && needsYouShown && \(rail \|\|/);
	assert.match(sidebar, /const sectionWanted = needsYou > 0;/);
	assert.match(sidebar, /const needsYouSection = useRef<HTMLElement>\(null\);/);
	assert.match(sidebar, /useHeldWhileHovered\(sectionWanted, aside, needsYouSection\)/);
	assert.match(sidebar, /<NeedsYouSection\s*sectionRef=\{needsYouSection\}/);
	assert.match(
		source("NeedsYouSection.tsx"),
		/<section className="needs-you-section" aria-label=(?:"Needs you"|\{tr\("Needs you"\)\}) ref=\{props\.sectionRef\}>/,
	);
	assert.match(sidebar, /sectionShown &&\s*props\.onOpenNeedsYouItem !== undefined/);
	assert.doesNotMatch(
		sidebar,
		/needsYouShown &&\s*props\.onOpenNeedsYouItem/,
		"the section never follows the bell's hold",
	);
	// A section kept only by the hold knows it (its last ask left): the heading stays, the rows are live.
	assert.match(sidebar, /held=\{!sectionWanted\}/);
});
