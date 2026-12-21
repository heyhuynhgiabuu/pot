// Focus return after a dialog closes (web/src/focus.ts, dialog.ts): an opener inside the closed narrow drawer is
// `visibility: hidden`, and `checkVisibility()` without `visibilityProperty` calls it visible, so restoreFocus() sent the
// focus to it, the browser dropped it, and it stayed on <body> (375px: Escape from search, Close on an app's page).
// Tested without a browser: the fake answers like Chrome does, hidden only when the caller asks about `visibility`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { focusTarget, shown } from "../../web/src/focus.ts";

const element = (hidden: boolean) => ({
	checkVisibility: (options?: { visibilityProperty?: boolean }) =>
		options?.visibilityProperty === true ? !hidden : true,
});

test("an opener hidden with `visibility: hidden` is not shown, so the focus goes to the sidebar toggle", () => {
	assert.equal(shown(element(true)), false);
	assert.equal(shown(element(false)), true);
	assert.equal(focusTarget(shown(element(true)), true), "nav-toggle");
	assert.equal(focusTarget(shown(element(false)), true), "opener");
});

test("an engine without checkVisibility keeps the old answer (shown)", () => {
	assert.equal(shown({}), true);
});

test("restoreFocus asks `shown`, not a bare checkVisibility()", () => {
	const source = readFileSync("web/src/dialog.ts", "utf8");
	assert.match(source, /return shown\(element\)/);
	assert.doesNotMatch(source, /checkVisibility\(\)/);
});

test("restoreFocus ignores document.body and falls back to .nav-toggle or .chat-head h1", async () => {
	// Loaded via variable specifier so `tsc -p test` (no DOM lib) does not pull `web/src/dialog.ts` into its graph.
	const dialogPath = "../../web/src/dialog.ts";
	const { restoreFocus } = (await import(dialogPath)) as {
		restoreFocus: (opener: unknown) => void;
	};
	const previous = (globalThis as { document?: unknown }).document;
	try {
		const focused: string[] = [];
		const body = {
			isConnected: true,
			checkVisibility: () => true,
			focus: () => focused.push("body"),
		};
		let toggleVisible = true;
		const toggle = {
			isConnected: true,
			checkVisibility: (options?: { visibilityProperty?: boolean }) =>
				options?.visibilityProperty === true ? toggleVisible : true,
			focus: () => focused.push("nav-toggle"),
		};
		const heading = {
			isConnected: true,
			checkVisibility: () => true,
			focus: () => focused.push("heading"),
		};
		(globalThis as { document?: unknown }).document = {
			body,
			querySelector: (selector: string) => {
				if (selector === ".nav-toggle") return toggle;
				if (selector === ".chat-head h1") return heading;
				return null;
			},
		};
		restoreFocus(body);
		toggleVisible = false;
		restoreFocus(body);
		assert.deepEqual(focused, ["nav-toggle", "heading"]);
	} finally {
		if (previous === undefined) delete (globalThis as { document?: unknown }).document;
		else (globalThis as { document?: unknown }).document = previous;
	}
});

test("focusChatHeadingIfLost focuses .chat-head h1 only when activeElement is null, body, or documentElement", async () => {
	const dialogPath = "../../web/src/dialog.ts";
	const { focusChatHeadingIfLost } = (await import(dialogPath)) as {
		focusChatHeadingIfLost: () => void;
	};
	const previous = (globalThis as { document?: unknown }).document;
	try {
		const body = {};
		const documentElement = {};
		const control = {};
		let focused = 0;
		const heading = { focus: () => focused++ };
		const doc = {
			activeElement: null as unknown,
			body,
			documentElement,
			querySelector: (selector: string) => (selector === ".chat-head h1" ? heading : null),
		};
		(globalThis as { document?: unknown }).document = doc;
		focusChatHeadingIfLost();
		doc.activeElement = body;
		focusChatHeadingIfLost();
		doc.activeElement = documentElement;
		focusChatHeadingIfLost();
		doc.activeElement = control;
		focusChatHeadingIfLost();
		assert.equal(focused, 3);
	} finally {
		if (previous === undefined) delete (globalThis as { document?: unknown }).document;
		else (globalThis as { document?: unknown }).document = previous;
	}
});
