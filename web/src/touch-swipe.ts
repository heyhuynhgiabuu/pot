// Pure horizontal touch-swipe classification and interactive/scroll-container exclusion rules.

/** Minimum horizontal drag distance (px) required to trigger a swipe action. */
export const SWIPE_MIN_PX = 56;

/** Horizontal movement must exceed vertical movement by this factor. */
export const SWIPE_AXIS_RATIO = 1.5;

const IGNORED_TAGS = new Set(["PRE", "CODE", "INPUT", "TEXTAREA", "BUTTON", "SELECT", "A"]);
const NON_BUTTON_IGNORED_TAGS = new Set(["PRE", "CODE", "INPUT", "TEXTAREA", "SELECT"]);

/** Structural element subset so this helper compiles under both DOM and Node tsconfig libs. */
export interface SwipeElement {
	tagName: string;
	isContentEditable?: boolean;
	getAttribute(name: string): string | null;
	scrollWidth: number;
	clientWidth: number;
	parentElement: SwipeElement | null;
}

/** Classify a completed touch delta as a dominant left/right swipe, or null. */
export function classifyHorizontalSwipe(dx: number, dy: number): "left" | "right" | null {
	const absX = Math.abs(dx);
	const absY = Math.abs(dy);
	if (absX < SWIPE_MIN_PX) return null;
	if (absX < absY * SWIPE_AXIS_RATIO) return null;
	return dx < 0 ? "left" : "right";
}

/** True when a touch started on an interactive control, code block, or horizontally scrollable container inside `boundary`. */
export function isSwipeIgnoredElement(
	target: unknown,
	boundary?: unknown,
	overflowXOf?: (el: SwipeElement) => string,
	options?: { allowButtons?: boolean },
): boolean {
	if (typeof target !== "object" || target === null) return false;
	const ignoredTags = options?.allowButtons ? NON_BUTTON_IGNORED_TAGS : IGNORED_TAGS;
	let node: SwipeElement | null =
		"tagName" in target
			? (target as SwipeElement)
			: "parentElement" in target
				? ((target as { parentElement: SwipeElement | null }).parentElement ?? null)
				: null;
	const getOverflowX =
		overflowXOf ??
		((el: SwipeElement) => {
			const g = globalThis as unknown as {
				getComputedStyle?: (node: SwipeElement) => { overflowX: string };
			};
			return typeof g.getComputedStyle === "function" ? g.getComputedStyle(el).overflowX : "";
		});
	while (node) {
		if (ignoredTags.has(node.tagName)) return true;
		if (node.isContentEditable) return true;
		if (node.getAttribute("contenteditable") === "true") return true;
		if (node !== boundary && node.scrollWidth > node.clientWidth + 1) {
			const overflowX = getOverflowX(node);
			if (overflowX === "auto" || overflowX === "scroll") return true;
		}
		if (node === boundary) break;
		node = node.parentElement;
	}
	return false;
}
