// What every dialog in the app shares (docs/design.md §3, §5, §12, §12b; docs/grok-parity-plan.md §6): the Tab wrap, and
// where the focus goes when a dialog closes — back to its opener, or, when the opener is hidden (the narrow drawer closed
// under it), to the sidebar toggle or the chat's heading. The rules themselves are pure and live in focus.ts.
import { FOCUSABLE, focusTarget, shown, tabTarget } from "./focus.ts";

/**
 * Keep Tab inside `container`: the first and last focusable items wrap around. Call it from the dialog's own key handler;
 * anything that is not Tab is left alone.
 */
export function trapTab(
	event: { key: string; shiftKey: boolean; preventDefault: () => void },
	container: HTMLElement | null,
): void {
	if (event.key !== "Tab" || !container) return;
	const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
	const active = items.indexOf(document.activeElement as HTMLElement);
	const target = tabTarget(items.length, active, event.shiftKey);
	if (target === undefined) return;
	event.preventDefault();
	items[target]?.focus();
}

/** Is `element` on screen (not `display: none`, not `visibility: hidden` like a control in the closed drawer)? */
function visible(element: HTMLElement): boolean {
	return shown(element);
}

/** Give the focus back after a dialog closes, with the fallbacks of `focusTarget`. */
export function restoreFocus(opener: HTMLElement | undefined): void {
	const toggle = document.querySelector<HTMLElement>(".nav-toggle");
	const openerUsable =
		opener !== undefined && opener !== document.body && opener.isConnected && visible(opener);
	const target = focusTarget(openerUsable, toggle !== null && visible(toggle));
	if (target === "opener") opener?.focus();
	else if (target === "nav-toggle") toggle?.focus();
	else document.querySelector<HTMLElement>(".chat-head h1")?.focus();
}

/** Move focus to the chat heading when a failed jump left focus on `null`, `body`, or `documentElement`. */
export function focusChatHeadingIfLost(): void {
	const active = document.activeElement;
	if (active === null || active === document.body || active === document.documentElement) {
		document.querySelector<HTMLElement>(".chat-head h1")?.focus();
	}
}
