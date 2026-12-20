// Report the open chat as seen while the page is visible (M7b1): POST /api/seen with the newest loaded entry id.
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { type SeenReport, type SeenState, seenToReport, settleSeenReport } from "./seen-report.ts";
import { dismissNotifications } from "./sw-bridge.ts";

function pageVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState === "visible";
}

function pageFocused(): boolean {
	return (
		typeof document === "undefined" ||
		typeof document.hasFocus !== "function" ||
		document.hasFocus()
	);
}

/** Tell the server the chat `target` is seen up to `newest`, whenever it grows or the page becomes visible and focused. */
export function useSeen(
	target: string | undefined,
	newest: number,
	onAcknowledged?: () => void,
): void {
	const [visible, setVisible] = useState(pageVisible);
	const [focused, setFocused] = useState(pageFocused);
	const focusedRef = useRef(focused);
	focusedRef.current = focused;
	const reported = useRef<SeenReport>({ target, id: 0 });
	const acknowledged = useRef(onAcknowledged);
	acknowledged.current = onAcknowledged;
	useEffect(() => {
		const sync = (): void => {
			setVisible(pageVisible());
			setFocused(pageFocused());
		};
		const onBlur = (): void => {
			// document.hasFocus() can still report true synchronously inside blur.
			setFocused(false);
		};
		const onInteract = (): void => {
			// Rescue iOS standalone PWA / WKWebView if visibility flipped before focus fired.
			if (!focusedRef.current && pageFocused()) setFocused(true);
		};
		document.addEventListener("visibilitychange", sync);
		if (typeof window !== "undefined") {
			window.addEventListener("pageshow", sync);
			window.addEventListener("focus", sync);
			window.addEventListener("blur", onBlur);
			window.addEventListener("pointerdown", onInteract, { capture: true, passive: true });
			window.addEventListener("keydown", onInteract, { capture: true, passive: true });
		}
		return () => {
			document.removeEventListener("visibilitychange", sync);
			if (typeof window !== "undefined") {
				window.removeEventListener("pageshow", sync);
				window.removeEventListener("focus", sync);
				window.removeEventListener("blur", onBlur);
				window.removeEventListener("pointerdown", onInteract, { capture: true });
				window.removeEventListener("keydown", onInteract, { capture: true });
			}
		};
	}, []);
	useEffect(() => {
		if (reported.current.target !== target) reported.current = { target, id: 0 };
		const state: SeenState = { target, newest, visible, focused, reported: reported.current.id };
		const id = seenToReport(state);
		if (id === undefined || target === undefined) return;
		reported.current.id = id;
		// A lost report is harmless: the next entry or the next time the chat is visible sends a newer one.
		const settle = (ok: boolean): void => {
			const next = settleSeenReport(reported.current, { target, id }, ok);
			reported.current = next.reported;
			if (next.acknowledge) {
				dismissNotifications(target);
				acknowledged.current?.();
			}
		};
		api.seen(target, id).then(
			() => settle(true),
			() => settle(false),
		);
	}, [target, newest, visible, focused]);
}
