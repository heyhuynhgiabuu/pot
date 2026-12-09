// Polled bot computer status while the info pane is open.
import { useEffect, useRef, useState } from "react";
import { api } from "./api.ts";
import { type ComputerStatus, watchComputer } from "./computer.ts";

/** The bot's computer state while the pane is open: asked at once, then every 10 s while the tab is visible; undefined = not known (yet). */
export function useComputer(slug: string, onUnauthorized: () => void): ComputerStatus | undefined {
	const [status, setStatus] = useState<ComputerStatus | undefined>();
	const unauthorized = useRef(onUnauthorized);
	unauthorized.current = onUnauthorized;
	useEffect(
		() =>
			watchComputer({
				fetchStatus: () => api.computer(slug),
				onStatus: setStatus,
				onUnauthorized: () => unauthorized.current(),
				visible: () => document.visibilityState === "visible",
				onVisibility: (listener) => {
					document.addEventListener("visibilitychange", listener);
					return () => document.removeEventListener("visibilitychange", listener);
				},
				every: (tick, ms) => {
					const id = window.setInterval(tick, ms);
					return () => window.clearInterval(id);
				},
			}),
		[slug],
	);
	return status;
}
