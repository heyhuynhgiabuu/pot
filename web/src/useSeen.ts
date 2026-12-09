// Report the open chat as seen while the page is visible (M7b1): POST /api/seen with the newest loaded entry id.
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { type SeenReport, type SeenState, seenToReport, settleSeenReport } from "./seen-report.ts";
import { dismissNotifications } from "./sw-bridge.ts";

function pageVisible(): boolean {
	return typeof document === "undefined" || document.visibilityState === "visible";
}

/** Tell the server the chat `target` is seen up to `newest`, whenever it grows or the page becomes visible. */
export function useSeen(
	target: string | undefined,
	newest: number,
	onAcknowledged?: () => void,
): void {
	const [visible, setVisible] = useState(pageVisible);
	const reported = useRef<SeenReport>({ target, id: 0 });
	const acknowledged = useRef(onAcknowledged);
	acknowledged.current = onAcknowledged;
	useEffect(() => {
		const onChange = (): void => setVisible(pageVisible());
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	useEffect(() => {
		if (reported.current.target !== target) reported.current = { target, id: 0 };
		const state: SeenState = { target, newest, visible, reported: reported.current.id };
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
	}, [target, newest, visible]);
}
