// The reader's place (web/src/prepend-anchor.ts, the own-message rule in web/src/stick-on-resize.ts;
// docs/design.md §6 "The reader's place"): older entries landing above keep what the reader looks at where it is, and
// the owner's own new message is followed wherever the reader was. Devin's QA of PR #121 (2026-11-27) saw a message
// move from 487 px to 3720 px down the page on "Load older messages", and a message sent from higher up never come
// into view; both were the same on `main`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	afterGrowthBelow,
	anchorHere,
	anchorStep,
	firstUniqueShown,
	lineMovedTo,
	linesOf,
	nearestShown,
	type PrependAnchor,
	placeAfterPrepend,
	shiftToShow,
} from "../../web/src/prepend-anchor.ts";
import { nextSeenThrough } from "../../web/src/stick-on-resize.ts";

const root = path.join(import.meta.dirname, "../..");
const source = (file: string): string => readFileSync(path.join(root, "web/src", file), "utf8");

test("a pending anchor is placed once an older page is in, kept while the load runs, dropped when it ended with nothing", () => {
	const anchor: PrependAnchor = { height: 5000, top: 1200, first: 71 };
	assert.equal(anchorStep(anchor, 21, false), "place", "another entry comes first: the page is in");
	assert.equal(
		anchorStep(anchor, 21, true),
		"place",
		"also while the load still runs (more pages may come)",
	);
	assert.equal(
		anchorStep(anchor, 71, true),
		"keep",
		"the load still runs (a live entry landed meanwhile)",
	);
	assert.equal(
		anchorStep(anchor, 71, false),
		"drop",
		"the load ended without prepending anything: a failed load",
	);
});

test("the position after a prepend shows the same content: taller by the page, shorter by anything that left", () => {
	const anchor: PrependAnchor = { height: 5000, top: 1200, first: 71 };
	assert.equal(
		placeAfterPrepend({ scrollHeight: 7720 }, anchor),
		3920,
		"a 2720 px page above moves the scroll position down by 2720 px",
	);
	assert.equal(
		placeAfterPrepend({ scrollHeight: 7688 }, anchor),
		3888,
		"and up again by the 32 px the Load older button took with it",
	);
});

test("a new anchor starts where the box is: at a click, and again once one page of a load is in", () => {
	assert.deepEqual(anchorHere({ scrollHeight: 5000, scrollTop: 1200 }, 71), {
		height: 5000,
		top: 1200,
		first: 71,
	});
});

test("output that lands below while the page loads is not taken for the page: the place is kept, the height is the box's now", () => {
	const anchor: PrependAnchor = { height: 5000, top: 1200, first: 71 };
	const grown = afterGrowthBelow(anchor, { scrollHeight: 5600 });
	assert.deepEqual(grown, { height: 5600, top: 1200, first: 71 });
	assert.equal(
		placeAfterPrepend({ scrollHeight: 8320 }, grown),
		3920,
		"a 2720 px page above moves the reader by 2720 px, not by 3320",
	);
});

test("the line the reader looks at is the first one shown in the window, past the Load older button, and one whose words occur once", () => {
	const edge = 100;
	const ceiling = 700;
	const texts = ["Load older messages", "ANSWER 60", "Tail 1", "Tail 1", "Tail 2", "Seed 11"];
	const tops = [110, 160, 230, 270, 330, 390];
	const bottoms = [130, 190, 260, 300, 360, 420];
	assert.equal(
		firstUniqueShown(texts, tops, bottoms, edge, ceiling, 1),
		1,
		"at the top: the first line after the button, occurring once",
	);
	assert.equal(
		firstUniqueShown(
			["Load older messages", "Tail 1", "Tail 1", "Tail 2"],
			[110, 160, 200, 260],
			[130, 190, 230, 300],
			edge,
			ceiling,
			1,
		),
		3,
		"a line whose words occur twice is passed over for the next one that occurs once",
	);
	assert.equal(
		firstUniqueShown(
			["Load older messages", "ANSWER 60", "Tail 2"],
			[50, 60, 290],
			[70, 90, 330],
			edge,
			ceiling,
			1,
		),
		2,
		"scrolled past the first lines: the next one shown",
	);
	assert.equal(
		firstUniqueShown(["Load older messages", "Tail 1"], [110, 60], [130, 90], edge, ceiling, 1),
		undefined,
		"nothing shown below the edge",
	);
	assert.equal(
		firstUniqueShown(
			["Load older messages", "Tail 1", "Tail 1", "Seed 11"],
			[110, 160, 200, 900],
			[130, 190, 230, 960],
			edge,
			ceiling,
			1,
		),
		undefined,
		"every line in the window occurs twice: none is taken, also not the unique one below the window",
	);
});

test("a paragraph with line breaks is one line; an inline mark with words is a line itself and the paragraph around it is not; an element with a line inside is not one itself", () => {
	// Fake elements: the rule reads only an element's children and its text (a line break is an element without words).
	type Fake = { id: string; text: string; children: Fake[] };
	const line = (id: string, text: string, children: Fake[] = []): Fake => ({ id, text, children });
	const column = line("column", "", [
		line("button", "Load older messages"),
		line("p", "line 1line 2", [line("br", "")]),
		line("p2", "word rest", [line("em", "word")]),
		line("li", "inner", [line("ul", "inner", [line("inner", "inner")])]),
		line("turn", "", [line("span", ""), line("last", "last")]),
	]);
	const shown = linesOf(
		column,
		(item) => item.text,
		(item) => item.children,
	);
	assert.deepEqual(
		shown.map((item) => item.id),
		["button", "p", "em", "inner", "last"],
		"a paragraph with a break is one line; next to an inline mark only the mark is a line; a list item with a list inside is not a line",
	);
});

test("when several lines carry the remembered text once the page is in, the one nearest the place by height is meant", () => {
	assert.equal(
		nearestShown([208, 2900, 5200], 2865 + 208),
		2900,
		"the copy the page brought above and the one far below are not it",
	);
	assert.equal(nearestShown([208], 3073), 208, "one line: itself");
	assert.equal(nearestShown([], 0), undefined, "no line: nothing");
});

test("useShownPlace remembers a line in the window past the button, follows every scroll by its distance, and does not take its own scroll for the reader's", () => {
	const hook = source("useShownPlace.ts");
	assert.match(
		hook,
		/findLastIndex\(\(line\) => button\.contains\(line\)\)/,
		"everything in the button is passed over",
	);
	assert.match(
		hook,
		/edge,\s*edge \+ el\.clientHeight,\s*lastInButton \+ 1,/,
		"only lines inside the window count",
	);
	assert.match(
		hook,
		/el\.scrollTop \+= shiftToShow\(line\.top, top\);\s*\/\/[^\n]*\n\s*line\.scrollTop = el\.scrollTop;/,
		"the scroll of the restore itself is recorded, so it is not taken for the reader's",
	);
	assert.match(
		hook,
		/const expected = lineMovedTo\(line\.top, el\.scrollHeight - height, el\.scrollTop - line\.scrollTop\);/,
		"among copies: where the line was, moved by what was added and by every scroll since (the browser's own anchoring included)",
	);
	const followBody = hook.match(/follow = \(\): void => \{([^}]*)\}/)?.[1] ?? "";
	assert.match(
		followBody,
		/line\.top -= el\.scrollTop - line\.scrollTop;/,
		"the line moves up by the scroll distance",
	);
	assert.ok(
		followBody.includes("line.scrollTop = el.scrollTop"),
		"the follow goes by the scroll distance",
	);
	assert.doesNotMatch(
		followBody,
		/getBoundingClientRect|transcriptLines|querySelector/,
		"the follow reads no element: no scan of the transcript on a scroll",
	);
	assert.match(
		hook,
		/line\.scrollTop = el\.scrollTop;\s*line\.top = top - \(el\.scrollTop - before\);/,
		"after the restore the line's place is where the scroll left it, clamped or not",
	);
	assert.match(
		hook,
		/if \(withText\.length === 0\) \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*shown\.current = undefined;\s*return false;\s*\}/,
		"when the words are gone the line is forgotten, so a next page of the same load keeps the place by the height alone",
	);
});

test("the reader's line, once the page is in, sits where it was moved by what the transcript gained and by every scroll since", () => {
	const top = 64;
	assert.equal(
		lineMovedTo(top, 11550, 0),
		11614,
		"nothing scrolled yet: 11,550 px lower, off the window",
	);
	assert.equal(
		lineMovedTo(top, 11550, 11550),
		top,
		"the browser's own scroll anchoring moved the transcript with the layout: still where it was",
	);
	const scrolledTo = top - 120;
	assert.equal(
		lineMovedTo(scrolledTo, 11550, 0),
		scrolledTo + 11550,
		"the reader scrolled 120 px meanwhile (the line's place followed): that place, 11,550 px lower",
	);
	assert.equal(
		lineMovedTo(scrolledTo, 11550, 11550),
		scrolledTo,
		"... and where they scrolled it to once the browser anchored",
	);
	assert.equal(
		lineMovedTo(top, 11850, 11550),
		364,
		"300 px landed below and are not in the kept height: 300 px lower",
	);
});

test("the transcript scrolls by how far the shown text moved in the window", () => {
	assert.equal(shiftToShow(208, 407), 199, "it moved 199 px down: scroll 199 px further");
	assert.equal(shiftToShow(208, 208), 0, "it did not move");
});

test("the first loaded page counts as seen, whichever entries it holds; after that only a newer own message is followed", () => {
	assert.deepEqual(
		nextSeenThrough(undefined, false, 0, undefined),
		{ seen: undefined, follow: false },
		"nothing loaded yet (the chat mounts empty)",
	);
	assert.deepEqual(
		nextSeenThrough(undefined, true, 169, undefined),
		{ seen: 169, follow: false },
		"a newest page without an own message is seen through its newest entry",
	);
	assert.deepEqual(
		nextSeenThrough(169, true, 169, 45),
		{ seen: 169, follow: false },
		"an older page then brings an old own message: not new",
	);
	assert.deepEqual(
		nextSeenThrough(169, true, 169, 173),
		{ seen: 173, follow: true },
		"the owner sent a message: followed",
	);
	assert.deepEqual(
		nextSeenThrough(173, true, 175, 173),
		{ seen: 173, follow: false },
		"the same own message, an answer after it: nothing to do",
	);
	assert.deepEqual(
		nextSeenThrough(undefined, true, 0, undefined),
		{ seen: 0, follow: false },
		"an empty chat at load",
	);
	assert.deepEqual(
		nextSeenThrough(0, true, 1, 1),
		{ seen: 1, follow: true },
		"then the first message",
	);
});

test("both chats keep the reader's place through the load: by the line they look at, by the transcript's height only without it", () => {
	for (const file of ["useChatScroll.ts", "RoomChat.tsx"]) {
		const chat = source(file);
		const older =
			/const older = async \(\): Promise<void> => \{[\s\S]*?\n\t\};/.exec(chat)?.[0] ?? "";
		assert.ok(older !== "", `${file}: the load function is there`);
		assert.match(
			older,
			/if \(!el \|\| paging\.current\) return;\s*anchor\.current = anchorHere\(el, firstKey\);\s*shownPlace\.remember\(\);\s*paging\.current = true;/,
			`${file}: one load at a time; a click records what the reader looks at and where, and marks the load`,
		);
		assert.match(
			older,
			/finally \{\s*paging\.current = false;\s*\}/,
			`${file}: the load mark ends with the load`,
		);
		assert.doesNotMatch(
			older,
			/anchor\.current = undefined/,
			`${file}: the anchor lives until a transcript change places or drops it (React commits the page after the click's continuation)`,
		);
		assert.match(
			chat,
			/const shownPlace = useShownPlace\(scroller\);/,
			`${file}: bound to its own scroller`,
		);
		assert.equal(
			[...chat.matchAll(/anchorStep\(pending, firstKey, paging\.current\)/g)].length,
			1,
			`${file}: each transcript change decides keep, place or drop`,
		);
		assert.equal(
			[
				...chat.matchAll(
					/if \(!shownPlace\.restore\(pending\.height\)\) el\.scrollTop = placeAfterPrepend\(el, pending\);/g,
				),
			].length,
			1,
			`${file}: the older page puts the reader back by the line they look at (with the height the caller kept for its copies), by the height alone when the line is gone`,
		);
		assert.match(
			chat,
			/if \(!paging\.current\) shownPlace\.forget\(\);/,
			`${file}: a load's last page ends the watch`,
		);
		assert.match(
			chat,
			/anchor\.current = paging\.current \? anchorHere\(el, firstKey\) : undefined;/,
			`${file}: a load that brings several pages arms the anchor again for the next one`,
		);
		assert.match(
			chat,
			/anchor\.current = afterGrowthBelow\(pending, el\);/,
			`${file}: output landing below during the load (an entry change) does not move the reader when the page comes`,
		);
		assert.match(
			chat,
			/if \(el && anchor\.current\) anchor\.current = afterGrowthBelow\(anchor\.current, el\);/,
			`${file}: and the same for a growth below that is no entry change, heard by the resize watcher`,
		);
		assert.match(
			chat,
			/if \(step === "drop"\) \{\s*anchor\.current = undefined;\s*shownPlace\.forget\(\);\s*\}/,
			`${file}: a load that ends with nothing prepended drops both`,
		);
		assert.match(
			chat,
			/if \(anchor\.current\) anchor\.current\.top = el\.scrollTop;\s*shownPlace\.follow\(\);/,
			`${file}: a reader who moves while the page loads still lands on what they look at then`,
		);
	}
	const chat = source("useChatScroll.ts");
	assert.match(
		chat,
		/\}, \[entriesLength, firstKey, newestEntryId, lastOwnEntry, liveSig, loadingOlder, loaded\]\);/,
		"a load that ends with nothing prepended still reaches the decision (its flag is a dependency)",
	);
	const room = source("RoomChat.tsx");
	assert.match(
		room,
		/\}, \[\s*log\.entries\.length,\s*firstKey,\s*newestEntryId,\s*lastOwnEntry,\s*room\.busy,\s*loadingOlder,\s*log\.loaded,?\s*\]\);/,
		"in the group chat too",
	);
});

test("a jump from Needs you into an older page drops a pending anchor and watch: the jump places the card itself", () => {
	const chat = source("useChatScroll.ts");
	assert.equal(
		[
			...chat.matchAll(
				/anchor\.current = undefined;\s*(?:shownPlace\.forget\(\);|forgetShown\.current\(\);)\s*void loadOlder\(\);/g,
			),
		].length,
		2,
		"before the task jump's load and before the approval card jump's load",
	);
});

test("both chats follow the owner's new message wherever the reader was, and it wins over an older page asked for before", () => {
	for (const file of ["useChatScroll.ts", "RoomChat.tsx"]) {
		const chat = source(file);
		const loaded = file === "RoomChat.tsx" ? "log\\.loaded" : "loaded";
		assert.match(
			chat,
			/const seenThrough = useRef<number \| undefined>\(undefined\);/,
			`${file}: nothing is seen before the first page`,
		);
		assert.equal(
			[
				...chat.matchAll(
					new RegExp(
						`const sight = nextSeenThrough\\(seenThrough\\.current, ${loaded}, newestEntryId, lastOwnEntry\\);\\s*seenThrough\\.current = sight\\.seen;\\s*if \\(sight\\.follow\\) \\{[\\s\\S]*?stick\\.current = true;\\s*(?:\\/\\/[^\\n]*\\n\\s*)?anchor\\.current = undefined;\\s*shownPlace\\.forget\\(\\);\\s*\\}`,
						"g",
					),
				),
			].length,
			1,
			`${file}: an own message newer than everything seen turns the following on and drops a pending anchor`,
		);
	}
	const chat = source("Chat.tsx");
	assert.match(chat, /const newestEntryId = chat\.entries\.at\(-1\)\?\.id \?\? 0;/);
	assert.match(
		chat,
		/const lastOwnEntry = chat\.entries\.findLast\(\(entry\) => entry\.kind === "user"\)\?\.id;/,
		"the newest own message, also when its answer landed in the same update",
	);
	assert.equal(
		[...chat.matchAll(/^\t\tnewestEntryId,$/gm)].length,
		1,
		"and both are given to the scroll hook",
	);
	assert.equal([...chat.matchAll(/^\t\tlastOwnEntry,$/gm)].length, 1);
	const room = source("RoomChat.tsx");
	assert.match(room, /const newestEntryId = log\.entries\.at\(-1\)\?\.id \?\? 0;/);
	assert.match(
		room,
		/const lastOwnEntry = log\.entries\.findLast\(\(entry\) => entry\.kind === "user"\)\?\.id;/,
	);
});
