// Media query hook for whether the viewport is wide enough to dock the info pane beside the chat.
import { useEffect, useState } from "react";
import { INFO_WIDE_QUERY } from "./info-pane.ts";

/** Is the screen wide enough for the pane to sit beside the chat (a server render and a browser without matchMedia say yes)? */
export function useWide(): boolean {
	const [wide, setWide] = useState(
		() =>
			typeof window === "undefined" ||
			typeof window.matchMedia !== "function" ||
			window.matchMedia(INFO_WIDE_QUERY).matches,
	);
	useEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const list = window.matchMedia(INFO_WIDE_QUERY);
		const update = (): void => setWide(list.matches);
		update();
		list.addEventListener("change", update);
		return () => list.removeEventListener("change", update);
	}, []);
	return wide;
}
