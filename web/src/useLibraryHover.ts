// Delayed hover preview card state, timer cleanup, and scroll dismissal for Library rows.
import { useEffect, useRef, useState } from "react";
import { LIBRARY_HOVER_MS, type LibraryFile } from "./library.ts";

/** Manage the delayed hover float card for Library rows and dismiss it on scroll or unmount. */
export function useLibraryHover(): {
	hover: { file: LibraryFile; row: HTMLElement } | undefined;
	showCard: (file: LibraryFile, row: HTMLElement) => void;
	hideCard: () => void;
} {
	const [hover, setHover] = useState<{ file: LibraryFile; row: HTMLElement } | undefined>();
	const pause = useRef<number | undefined>(undefined);
	const stopPause = (): void => {
		if (pause.current !== undefined) window.clearTimeout(pause.current);
		pause.current = undefined;
	};
	const hideCard = (): void => {
		stopPause();
		setHover(undefined);
	};
	// The pending pause is cleared when the panel unmounts (a tab switch or another bot).
	useEffect(
		() => () => {
			if (pause.current !== undefined) window.clearTimeout(pause.current);
		},
		[],
	);
	// A scroll (the pane's own list, or the page) takes the card away; a tab switch unmounts it.
	const showing = hover !== undefined;
	useEffect(() => {
		if (!showing) return;
		const away = (): void => setHover(undefined);
		document.addEventListener("scroll", away, true);
		return () => document.removeEventListener("scroll", away, true);
	}, [showing]);
	const showCard = (file: LibraryFile, row: HTMLElement): void => {
		stopPause();
		pause.current = window.setTimeout(() => {
			pause.current = undefined;
			setHover({ file, row });
		}, LIBRARY_HOVER_MS);
	};
	return { hover, showCard, hideCard };
}
