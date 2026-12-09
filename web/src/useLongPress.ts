// Touch-only long-press detection to open a bot menu without triggering click navigation.
import {
	type MouseEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
} from "react";

/** How long a finger rests on a tile or rail avatar before it acts as a right-click, and how far it may drift. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/**
 * Touch has no right-click and iOS Safari fires no `contextmenu` on a long press, so a finger held on the bot opens
 * its menu at the finger (user 2026-11-19). Touch only: the mouse and pen keep their right-click, and a drag
 * starts from them alone. The click that ends the hold is swallowed so it does not open the chat as well.
 */
export function useLongPress(
	main: RefObject<HTMLButtonElement | null>,
	onMenu: (at: { x: number; y: number }, opener: HTMLElement | undefined, toggle: boolean) => void,
) {
	const timer = useRef<number | undefined>(undefined);
	const origin = useRef({ x: 0, y: 0 });
	const fired = useRef(false);
	// Stable (it only touches refs), so the unmount cleanup below can name it without re-running.
	const cancel = useCallback((): void => {
		window.clearTimeout(timer.current);
		timer.current = undefined;
	}, []);
	useEffect(() => cancel, [cancel]);
	return {
		onPointerDown: (event: ReactPointerEvent): void => {
			if (event.pointerType !== "touch") return;
			fired.current = false;
			origin.current = { x: event.clientX, y: event.clientY };
			cancel();
			timer.current = window.setTimeout(() => {
				timer.current = undefined;
				fired.current = true;
				onMenu(origin.current, main.current ?? undefined, false);
			}, LONG_PRESS_MS);
		},
		onPointerMove: (event: ReactPointerEvent): void => {
			if (timer.current === undefined) return;
			if (
				Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) >
				LONG_PRESS_SLOP_PX
			) {
				cancel();
			}
		},
		onPointerUp: cancel,
		onPointerCancel: cancel,
		onClickCapture: (event: MouseEvent): void => {
			if (!fired.current) return;
			fired.current = false;
			event.preventDefault();
			event.stopPropagation();
		},
	};
}
