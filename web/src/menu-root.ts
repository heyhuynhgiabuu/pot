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

/** Viewport rectangle used to keep floating menus inside the visible area. */
export type MenuViewport = {
	width: number;
	height: number;
	offsetLeft?: number;
	offsetTop?: number;
};

/** Viewport bounds for floating menus: uses `visualViewport` when not pinch-zoomed so soft keyboards never hide menus. */
export function menuViewport(win: {
	innerWidth: number;
	innerHeight: number;
	visualViewport?: {
		width: number;
		height: number;
		offsetLeft: number;
		offsetTop: number;
		scale: number;
	} | null;
}): MenuViewport {
	const vv = win.visualViewport;
	if (vv && vv.scale <= 1.01) {
		return {
			width: vv.width,
			height: vv.height,
			offsetLeft: Math.max(0, vv.offsetLeft),
			offsetTop: Math.max(0, vv.offsetTop),
		};
	}
	return { width: win.innerWidth, height: win.innerHeight, offsetLeft: 0, offsetTop: 0 };
}

/** Clamp a floating menu's `{ left, top }` inside `viewport` with `gap` margin on every edge. */
export function clampMenuPosition(input: {
	x: number;
	y: number;
	width: number;
	height: number;
	viewport: MenuViewport;
	above?: boolean;
	gap?: number;
}): { left: number; top: number } {
	const gap = input.gap ?? 8;
	const ox = Math.max(0, input.viewport.offsetLeft ?? 0);
	const oy = Math.max(0, input.viewport.offsetTop ?? 0);
	const left = Math.max(ox + gap, Math.min(input.x, ox + input.viewport.width - input.width - gap));
	const wanted = input.above ? input.y - input.height : input.y;
	const top = Math.max(oy + gap, Math.min(wanted, oy + input.viewport.height - input.height - gap));
	return { left, top };
}
