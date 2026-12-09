// Pointer drag of a sidebar row or pinned tile (docs/grok-parity-plan.md §8 item 5): Pointer Events with capture (not native HTML
// drag and drop), mouse and pen only (touch keeps the menu's Move rows), a 4px threshold before it is a drag, a drop line
// (the element itself does not move: it is only dimmed), Esc cancels, the list scrolls near its top and bottom edge, and the click
// that ends a drag is swallowed. The maths is drop.ts; this file measures the DOM and keeps the gesture's state.
import {
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { BotInfo } from "./api.ts";
import {
	type DropGeometry,
	type DropTarget,
	dropMove,
	indicatorOf,
	pastThreshold,
	type Rect,
	scrollStep,
} from "./drop.ts";
import type { Layout } from "./sidebar.ts";

/** What a row or tile spreads on its main button. */
export type DragHandlers = {
	onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
	onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
	onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
	onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
	onDragStart: (event: { preventDefault: () => void }) => void;
};

type Session = {
	slug: string;
	pointer: number;
	startX: number;
	startY: number;
	x: number;
	y: number;
	started: boolean;
	cancelled: boolean;
	raf: number | undefined;
};

/**
 * The drag state of the sidebar's scroll area. `nav` holds the zones (`[data-drop="pinned" | "list"]`, whose children carry
 * `data-slug`); `line` is the aria-hidden drop line inside it. Returns the dragged slug (for a class), `handlers` for a bot, and
 * `swallowClick` for the button's onClick: true once, right after a drag ended.
 */
export function useBotDrag(options: {
	nav: RefObject<HTMLElement | null>;
	line: RefObject<HTMLElement | null>;
	shape: Layout | undefined;
	enabled: boolean;
	onDrop: (bot: BotInfo, to: DropTarget) => void;
	/** A drag began: close hover cards and the like. */
	onStart: () => void;
}): {
	dragging: string | undefined;
	handlers: (bot: BotInfo) => DragHandlers;
	swallowClick: () => boolean;
} {
	const [dragging, setDragging] = useState<string | undefined>();
	const session = useRef<Session | undefined>(undefined);
	const swallow = useRef(false);
	const latest = useRef(options);
	latest.current = options;

	const measure = useCallback((): { geometry: DropGeometry; area: Rect } | undefined => {
		const nav = latest.current.nav.current;
		if (!nav) return undefined;
		const area = nav.getBoundingClientRect();
		const boxes = new Map<string, Rect>();
		const zone = (name: string): HTMLElement | null =>
			nav.querySelector<HTMLElement>(`[data-drop="${name}"]`);
		for (const item of nav.querySelectorAll<HTMLElement>("[data-drop] > [data-slug]"))
			boxes.set(item.dataset.slug ?? "", item.getBoundingClientRect());
		const pinned = zone("pinned")?.getBoundingClientRect();
		const rows = zone("list")?.getBoundingClientRect();
		// Below the last row is still the list ("the end"), down to the Hidden group or the bottom of the scroll area.
		const hidden = nav.querySelector<HTMLElement>(".hidden-group")?.getBoundingClientRect();
		const list = rows
			? {
					left: rows.left, // (a DOMRect's fields are getters: a spread would copy none of them)
					top: rows.top,
					right: rows.right,
					bottom: Math.max(rows.bottom, hidden ? hidden.top : area.bottom),
				}
			: undefined;
		return { geometry: { pinned, list, boxes }, area };
	}, []);

	// The drop under the pointer (undefined: nowhere, or the bot's own spot), only while the pointer is over the list area itself.
	const moveAt = useCallback(
		(x: number, y: number) => {
			const { shape } = latest.current;
			const current = session.current;
			const measured = measure();
			if (!shape || !current || !measured) return { move: undefined, measured };
			const { area, geometry } = measured;
			if (x < area.left || x > area.right || y < area.top || y > area.bottom)
				return { move: undefined, measured };
			return { move: dropMove(shape, current.slug, x, y, geometry), measured };
		},
		[measure],
	);

	const hideLine = useCallback((): void => {
		latest.current.line.current?.removeAttribute("data-on");
	}, []);

	const refreshRef = useRef<() => void>(() => {});
	// A wheel scroll mid-drag moves the rows under a still pointer: the line would lie until the next move (review
	// 2026-11-19). The wheel scrolls the list itself (pointer capture keeps the events here), then the line follows.
	const wheelListener = useRef((event: WheelEvent) => {
		if (!event.cancelable) return;
		event.preventDefault();
		latest.current.nav.current?.scrollBy({ top: event.deltaY });
		refreshRef.current();
	}).current;

	const refresh = useCallback((): void => {
		const current = session.current;
		const line = latest.current.line.current;
		const nav = latest.current.nav.current;
		const shape = latest.current.shape;
		if (!current || !line || !nav || !shape) return;
		// Dropping on its own spot shows no line: nothing would change.
		const { move, measured } = moveAt(current.x, current.y);
		const mark =
			move && measured
				? indicatorOf(
						shape,
						current.slug,
						move,
						measured.geometry.boxes,
						move.pinned ? measured.geometry.pinned : measured.geometry.list,
					)
				: undefined;
		if (!mark || !measured) {
			hideLine();
			return;
		}
		line.dataset.axis = mark.axis;
		line.style.setProperty("--drop-x", `${mark.left - measured.area.left + nav.scrollLeft}px`);
		line.style.setProperty("--drop-y", `${mark.top - measured.area.top + nav.scrollTop}px`);
		line.style.setProperty("--drop-len", `${mark.length}px`);
		line.setAttribute("data-on", "");
	}, [moveAt, hideLine]);
	refreshRef.current = refresh;

	// Edge auto-scroll: a frame loop while the drag is up; it stops by itself at the ends (scrollTop clamps) and with the drag.
	const loop = useCallback((): void => {
		const current = session.current;
		const nav = latest.current.nav.current;
		if (!current?.started || current.cancelled || !nav) return;
		const area = nav.getBoundingClientRect();
		const step = scrollStep(current.y, area.top, area.bottom);
		if (step !== 0 && current.x >= area.left && current.x <= area.right) {
			const before = nav.scrollTop;
			nav.scrollTop += step;
			if (nav.scrollTop !== before) refresh();
		}
		current.raf = requestAnimationFrame(loop);
	}, [refresh]);

	// Esc: the pointer is still down, so the gesture stays (its pointerup is swallowed) but it is no drag any more and sends nothing.
	const cancelRef = useRef<(event: KeyboardEvent) => void>(() => {});
	const keyListener = useRef((event: KeyboardEvent) => cancelRef.current(event)).current;
	// A pointerup the element never sees (the poll re-sorted the list and its row unmounted mid-drag, review 2026-11-19)
	// would leave the session stuck: drag dead, selection off, ⋯ inert, until a remount. The document-level listener defers
	// one task: when the element's own handler ran, the session is already gone and this does nothing.
	const lostListener = useRef((event: PointerEvent) => {
		const current = session.current;
		if (!current || event.pointerId !== current.pointer) return;
		setTimeout(() => {
			if (session.current !== current) return; // the element's handler ended it
			if (current.started) swallow.current = true;
			endRef.current();
		}, 0);
	}).current;
	const endRef = useRef<() => void>(() => {});
	cancelRef.current = (event) => {
		const current = session.current;
		if (event.key !== "Escape" || !current?.started || current.cancelled) return;
		event.preventDefault();
		event.stopPropagation();
		current.cancelled = true;
		if (current.raf !== undefined) cancelAnimationFrame(current.raf);
		current.raf = undefined;
		hideLine();
		setDragging(undefined);
	};

	const end = useCallback((): void => {
		const current = session.current;
		if (current?.raf !== undefined) cancelAnimationFrame(current.raf);
		session.current = undefined;
		document.removeEventListener("keydown", keyListener, true);
		document.removeEventListener("pointerup", lostListener, true);
		document.removeEventListener("pointercancel", lostListener, true);
		latest.current.nav.current?.removeEventListener("wheel", wheelListener);
		hideLine();
		setDragging(undefined);
	}, [hideLine, keyListener, wheelListener, lostListener]);
	endRef.current = end;

	// A drag in progress when the sidebar goes away (rail, drawer, sign-out) is dropped.
	// biome-ignore lint/correctness/useExhaustiveDependencies: unmount only
	useEffect(
		() => () => {
			const current = session.current;
			if (current?.raf !== undefined) cancelAnimationFrame(current.raf);
			session.current = undefined;
			document.removeEventListener("keydown", keyListener, true);
			document.removeEventListener("pointerup", lostListener, true);
			document.removeEventListener("pointercancel", lostListener, true);
			latest.current.nav.current?.removeEventListener("wheel", wheelListener);
		},
		[],
	);

	const handlers = (bot: BotInfo): DragHandlers => ({
		onPointerDown: (event) => {
			// Mouse and pen only in v1 (a finger scrolls; touch users have the menu's Move rows); the main button only.
			if (!latest.current.enabled || event.pointerType === "touch" || event.button !== 0) return;
			if (session.current) return;
			event.currentTarget.setPointerCapture(event.pointerId);
			session.current = {
				slug: bot.slug,
				pointer: event.pointerId,
				startX: event.clientX,
				startY: event.clientY,
				x: event.clientX,
				y: event.clientY,
				started: false,
				cancelled: false,
				raf: undefined,
			};
		},
		onPointerMove: (event) => {
			const current = session.current;
			if (!current || current.pointer !== event.pointerId) return;
			current.x = event.clientX;
			current.y = event.clientY;
			if (!current.started) {
				if (!pastThreshold(current.x - current.startX, current.y - current.startY)) return;
				current.started = true;
				swallow.current = false;
				document.addEventListener("keydown", keyListener, true);
				document.addEventListener("pointerup", lostListener, true);
				document.addEventListener("pointercancel", lostListener, true);
				latest.current.nav.current?.addEventListener("wheel", wheelListener, { passive: false });
				latest.current.onStart();
				setDragging(current.slug);
				current.raf = requestAnimationFrame(loop);
			}
			if (!current.cancelled) refresh();
		},
		onPointerUp: (event) => {
			const current = session.current;
			if (!current || current.pointer !== event.pointerId) return;
			if (current.started) {
				// A real drag (even a cancelled one) never opens the chat: the click that follows is swallowed.
				swallow.current = true;
				setTimeout(() => {
					swallow.current = false;
				}, 0);
				if (!current.cancelled) {
					current.x = event.clientX;
					current.y = event.clientY;
					const { move } = moveAt(event.clientX, event.clientY);
					if (move) latest.current.onDrop(bot, move);
				}
			}
			end();
		},
		onPointerCancel: (event) => {
			const current = session.current;
			if (!current || current.pointer !== event.pointerId) return;
			if (current.started) swallow.current = true;
			end();
			setTimeout(() => {
				swallow.current = false;
			}, 0);
		},
		// An avatar image is draggable by default: its native drag would cancel the pointer events.
		onDragStart: (event) => event.preventDefault(),
	});

	const swallowClick = (): boolean => {
		const was = swallow.current;
		swallow.current = false;
		return was;
	};
	return { dragging, handlers, swallowClick };
}
