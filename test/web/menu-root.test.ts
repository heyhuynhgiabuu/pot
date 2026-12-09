// Where a floating panel portals (web/src/menu-root.ts): into the last open `<dialog>` so it sits in the top layer, or
// into the page's body when no dialog is open (two stacked dialogs included).
import assert from "node:assert/strict";
import test from "node:test";
import { menuRoot } from "../../web/src/menu-root.ts";

/** A stand-in for a Document: only the one query the helper makes. */
function doc(open: Element[]): { querySelectorAll: (s: string) => Element[]; body: Element } {
	return { querySelectorAll: () => open, body: { tagName: "BODY" } as unknown as Element };
}

test("menu-root: a floating panel portals into the open dialog, else into the page's body", () => {
	const page = doc([]);
	assert.equal(menuRoot(page), page.body, "nothing open: the page");
	const dialog = { tagName: "DIALOG" } as unknown as Element;
	assert.equal(menuRoot(doc([dialog])), dialog, "a dialog is open: inside it, above its top layer");
	// Two open modals: the one shown last sits in the top layer above the other; document order stands for the order they were shown (Delete bot over Settings).
	const first = { tagName: "DIALOG" } as unknown as Element;
	const second = { tagName: "DIALOG" } as unknown as Element;
	assert.equal(menuRoot(doc([first, second])), second);
});
