// Esc closes the phone drawer and the focus goes back to the button that opened it (docs/design.md "Phone drawer").
import { useEffect } from "react";
import { shown } from "./focus.ts";

/** Close the sidebar drawer: hide it and put the focus back on the menu button that opened it. */
export function closeDrawer(close: () => void): void {
	close();
	document.querySelector<HTMLElement>(".nav-toggle")?.focus();
}

/** While `open`, Esc closes the drawer unless a menu or dialog is open (it takes Esc first) or something already used the key. */
export function useDrawerEscape(open: boolean, close: () => void): void {
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent): void => {
			if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
			// Left open by a window widened past the phone layout: the menu button is hidden, so the drawer is not on screen.
			const toggle = document.querySelector<HTMLElement>(".nav-toggle");
			if (toggle === null || !shown(toggle)) return;
			if (
				document.querySelector(
					'[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]',
				) !== null
			)
				return;
			event.preventDefault();
			closeDrawer(close);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open, close]);
}
