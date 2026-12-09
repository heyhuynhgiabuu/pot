// The end stays in sight (web/src/stick-on-resize.ts, useStickOnResize.ts; docs/design.md §7): a transcript that is at
// its end follows its end again when its box or its content changes size, and only then; and the chat's own jump to
// its end, arriving late after the chat grew, is not taken for the reader scrolling up. Devin's QA of the Stop slice
// and of this fix (2026-11-27) saw the Stop line take the last chat line's height, and a job card that grew in the
// frame of its entry turn the following off.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	followEndOnResize,
	isReaderScroll,
	isStaleOwnMove,
	moveToOwnEnd,
	type OwnEnd,
	type WatchResize,
} from "../../web/src/stick-on-resize.ts";

const root = path.join(import.meta.dirname, "../..");
const source = (file: string): string => readFileSync(path.join(root, "web/src", file), "utf8");

/** A watched box, 100 px from its end (900 of 1000): `resized` holds what the watcher was given, `stops` counts stops. */
function staged(stuck: () => boolean = () => true): {
	box: { scrollTop: number; scrollHeight: number };
	own: { current: OwnEnd | undefined };
	resized: (() => void)[];
	stops: () => number;
	stop: () => void;
} {
	const box = { scrollTop: 900, scrollHeight: 1000 };
	const own: { current: OwnEnd | undefined } = { current: undefined };
	const resized: (() => void)[] = [];
	let stops = 0;
	const watch: WatchResize = (callback) => {
		resized.push(callback);
		return () => {
			stops++;
		};
	};
	const stop = followEndOnResize(box, stuck, watch, own);
	return { box, own, resized, stops: () => stops, stop };
}

test("a transcript at its end follows its end when its box or its content is resized", () => {
	const { box, resized, own } = staged();
	assert.equal(resized.length, 1, "one resize report");
	box.scrollHeight = 1240;
	resized[0]();
	assert.equal(box.scrollTop, 1240, "the box is at its end again, as after a taller composer");
	assert.deepEqual(own.current, { top: 1240, content: 1240 }, "and the move is the chat's own");
});

test("a reader who scrolled up keeps their place when the box is resized", () => {
	const box = { scrollTop: 300, scrollHeight: 1000 };
	let stuck = false;
	const resized: (() => void)[] = [];
	const own: { current: OwnEnd | undefined } = { current: undefined };
	followEndOnResize(
		box,
		() => stuck,
		(callback) => {
			resized.push(callback);
			return () => {};
		},
		own,
	);
	resized[0]();
	assert.equal(box.scrollTop, 300, "nothing moved for a reader away from the end");
	assert.equal(own.current, undefined, "and nothing was recorded as the chat's move");
	stuck = true;
	resized[0]();
	assert.equal(box.scrollTop, 1000, "the same report moves a reader back at the end");
});

test("stopping the follower stops the watching", () => {
	const { stop, stops } = staged();
	assert.equal(stops(), 0);
	stop();
	assert.equal(stops(), 1, "the watcher's stop ran once");
});

test("each resize is heard first, whether or not the reader is at the end", () => {
	const box = { scrollTop: 900, scrollHeight: 1000 };
	const heard: number[] = [];
	const resized: (() => void)[] = [];
	let stuck = true;
	followEndOnResize(
		box,
		() => stuck,
		(callback) => {
			resized.push(callback);
			return () => {};
		},
		{ current: undefined },
		() => {
			heard.push(box.scrollTop);
		},
	);
	resized[0]();
	assert.deepEqual(heard, [900], "heard before the follow moved the box");
	assert.equal(box.scrollTop, 1000, "at the end: followed");
	stuck = false;
	box.scrollTop = 300;
	resized[0]();
	assert.deepEqual(heard, [900, 300], "away from the end: heard again");
	assert.equal(box.scrollTop, 300, "and not moved");
});

test("a scroll event at the chat's own move, after the chat grew, is stale: the reader did not scroll up", () => {
	const box = { scrollTop: 460, scrollHeight: 1000 };
	const own: { current: OwnEnd | undefined } = { current: undefined };
	moveToOwnEnd(box, own);
	box.scrollHeight = 1068;
	assert.equal(
		isStaleOwnMove(box, own.current),
		true,
		"a job card grew in the frame of the entry: 68 px short is not the reader",
	);
});

test("a reader's scroll, or the chat's move with the chat unchanged, is not stale", () => {
	const box = { scrollTop: 460, scrollHeight: 1000 };
	const own: { current: OwnEnd | undefined } = { current: undefined };
	moveToOwnEnd(box, own);
	assert.equal(
		isStaleOwnMove(box, own.current),
		false,
		"the same move, the chat as it was: the distance rule decides",
	);
	box.scrollTop = 300;
	assert.equal(
		isStaleOwnMove(box, own.current),
		false,
		"the reader scrolled: the distance rule decides",
	);
	box.scrollHeight = 1068;
	box.scrollTop = 300;
	assert.equal(
		isStaleOwnMove(box, own.current),
		false,
		"the reader scrolled after the chat grew too",
	);
	box.scrollTop = 1000;
	box.scrollHeight = 980;
	assert.equal(
		isStaleOwnMove(box, own.current),
		false,
		"the chat's position, but the chat got shorter: not a late jump",
	);
	assert.equal(isStaleOwnMove(box, undefined), false, "nothing recorded: never stale");
});

test("the chat's own late jump is not the reader's: the distance rule stays off and the record stays for the follow", () => {
	const box = { scrollTop: 460, scrollHeight: 1000 };
	const own: { current: OwnEnd | undefined } = { current: undefined };
	moveToOwnEnd(box, own);
	box.scrollHeight = 1068;
	assert.equal(isReaderScroll(box, own), false);
	assert.deepEqual(own.current, { top: 1000, content: 1000 }, "the record is kept");
});

test("a reader's scroll clears the record: back at that exact position after a small growth, distance decides", () => {
	const box = { scrollTop: 460, scrollHeight: 1000 };
	const own: { current: OwnEnd | undefined } = { current: undefined };
	moveToOwnEnd(box, own);
	box.scrollTop = 300;
	assert.equal(isReaderScroll(box, own), true, "the reader scrolled up: judged");
	assert.equal(own.current, undefined, "and the chat's record is gone");
	box.scrollHeight = 1020;
	box.scrollTop = 1000;
	assert.equal(
		isReaderScroll(box, own),
		true,
		"20 px from the end is the reader back near the end, judged by distance",
	);
});

test("useStickOnResize watches the scroller and its content with a ResizeObserver, reads the caller's stick flag, and records moves in the caller's own", () => {
	const hook = source("useStickOnResize.ts");
	assert.match(hook, /new ResizeObserver\(resized\)/);
	assert.match(hook, /observer\.observe\(el\)/);
	assert.match(
		hook,
		/const content = el\.firstElementChild;[\s\S]*if \(content\) observer\.observe\(content, \{ box: "border-box" \}\);/,
		"the content is watched too: a card that grows in height moves the end with no new entry",
	);
	assert.match(hook, /return \(\) => observer\.disconnect\(\)/);
	assert.match(hook, /\(\) => stick\.current/, "stuck is the caller's flag, read at each resize");
	assert.match(
		hook,
		/\n\t+own,\n\t+resized,\n\t\t\);/,
		"a move of this follower is recorded in the caller's own moves, and each resize is heard first",
	);
});

test("a bot's chat and a group chat both bind the follower, scroll to their end as their own move, and judge scroll events against it", () => {
	for (const file of ["useChatScroll.ts", "RoomChat.tsx"]) {
		const chat = source(file);
		assert.match(
			chat,
			/import \{ useStickOnResize \} from "\.\/useStickOnResize\.ts";/,
			`${file} imports the hook`,
		);
		assert.equal(
			[...chat.matchAll(/useStickOnResize\(scroller, stick, own, resizeHears\);/g)].length,
			1,
			`${file} binds it once, to its own scroller, stick flag, own moves and resize ear`,
		);
		assert.equal(
			[...chat.matchAll(/moveToOwnEnd\(el, own\);/g)].length,
			1,
			`${file} follows a new entry as its own move`,
		);
		assert.match(
			chat,
			/if \(isReaderScroll\(el, own\)\) \{[\s\S]*?stick\.current = el\.scrollHeight - el\.scrollTop - el\.clientHeight < 40;/,
			`${file} lets the distance rule run for the reader's scroll only`,
		);
	}
});
