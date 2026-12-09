// Modal info pane focus management and document Escape key listener on narrow viewports.
import { type RefObject, useEffect, useRef } from "react";
import { INFO_OVERLAY_SELECTOR, infoPaneEscape, infoPaneTakesFocus } from "./info-pane.ts";

/** Is a menu or another dialog on top (it takes Esc first, and the pane leaves the focus alone)? */
export function overlayOpen(): boolean {
	return document.querySelector(INFO_OVERLAY_SELECTOR) !== null;
}

/** Focus the modal pane when entering narrow mode and listen on the document for Escape while modal. */
export function useInfoPaneModal(options: {
	wide: boolean;
	onClose: () => void;
}): RefObject<HTMLElement | null> {
	const { wide, onClose } = options;
	const pane = useRef<HTMLElement>(null);
	const closing = useRef(onClose);
	closing.current = onClose;

	// A modal pane (narrow screen) must work whatever has the focus: it may have been restored open, or a resize may have made
	// it modal, with the focus still in the chat. It takes the focus (so its Tab trap applies), and Esc is heard on the document.
	useEffect(() => {
		if (wide) return;
		const inside = pane.current?.contains(document.activeElement) ?? false;
		if (infoPaneTakesFocus({ wide, focusInside: inside, overlayOpen: overlayOpen() }))
			document.getElementById("info-pane-title")?.focus();
		const onKey = (event: globalThis.KeyboardEvent): void => {
			if (!infoPaneEscape(event, { overlayOpen: overlayOpen() })) return;
			event.preventDefault();
			closing.current();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [wide]);

	return pane;
}
