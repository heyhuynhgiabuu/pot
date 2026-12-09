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
