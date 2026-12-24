// Track iOS/mobile visualViewport height so CSS shrinks `.app` cleanly when the virtual keyboard opens.
import { useEffect } from "react";

const KEYBOARD_THRESHOLD_PX = 100;

/** Mirror `window.visualViewport` into `--vvh` and `data-kb-open="true"` on `<html>` while the soft keyboard is up. */
export function useVisualViewport(): void {
	useEffect(() => {
		if (typeof window === "undefined") return;
		const vv = window.visualViewport;
		if (!vv) return;
		const root = document.documentElement;
		const sync = (): void => {
			// Ignore pinch-zoomed viewports (scale > 1.01) so zooming never triggers keyboard layout mode.
			const kbOpen = vv.scale <= 1.01 && window.innerHeight - vv.height > KEYBOARD_THRESHOLD_PX;
			if (kbOpen) {
				root.dataset.kbOpen = "true";
				root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
			} else {
				delete root.dataset.kbOpen;
				root.style.removeProperty("--vvh");
			}
		};
		sync();
		vv.addEventListener("resize", sync);
		vv.addEventListener("scroll", sync);
		window.addEventListener("resize", sync);
		return () => {
			vv.removeEventListener("resize", sync);
			vv.removeEventListener("scroll", sync);
			window.removeEventListener("resize", sync);
			delete root.dataset.kbOpen;
			root.style.removeProperty("--vvh");
		};
	}, []);
}
