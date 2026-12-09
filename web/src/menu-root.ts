// Where a floating panel (a menu, a reaction picker) is portalled (web/src/BotMenu.tsx, web/src/MessageMenu.tsx): into the
// open `<dialog>`, or on the page when no dialog is open.
//
// Why: a modal `<dialog>` lives in the browser's top layer, which is painted above every ordinary element whatever its
// z-index, and the page under it is inert. A panel drawn on <body> while a dialog is open would therefore appear BEHIND the
// dialog and could not even be clicked. Portalling into the dialog's own box puts the panel inside that top-layer element,
// above everything the dialog draws. Dialogs do stack, and one is even rendered inside another's DOM (Delete bot sits in the
// Settings dialog); either way the one shown last is the top-most, and it comes last in document order (a descendant follows
// its ancestor), so the last open `<dialog>` is the target.
/** What a portal target needs of a document (a node test passes a stand-in). */
type Page = {
	querySelectorAll(selectors: "dialog[open]"): ArrayLike<Element>;
	body: Element;
};

/** The element a floating panel portals into now: the last open `<dialog>`, else the page's body. */
export function menuRoot(page: Page): Element {
	const open = page.querySelectorAll("dialog[open]");
	return open[open.length - 1] ?? page.body;
}
