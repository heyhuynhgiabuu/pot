// The two floating panels of a message's hover group (P3a; docs/grok-parity-plan.md row "P3a"; Grok Bot screens 39–40):
// the "⋯" menu (Copy, Copy message ID) and the reaction picker (the five fixed emoji). Both follow the bot menu's pattern
// (web/src/BotMenu.tsx): drawn in a portal on <body> (or inside the open dialog, menu-root.ts) so the scrolling transcript never clips them, placed through two CSS
// custom properties set from a ref (never an inline style), the first item focused on open, arrow keys / Home / End move,
// Esc and Tab close and give the focus back to the opener, a click elsewhere closes without moving the focus.
//
// Copy uses the clipboard approach of web/src/Code.tsx (`navigator.clipboard.writeText`, a failure leaves the text
// selectable; no fallback path). The menu says "Copy message ID", not Grok's "Copy request ID": the number is the
// transcript entry id (the DTO's `id`), not a submission request id, so "request ID" would name the wrong thing.
import { Fragment, type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { menuRoot } from "./menu-root.ts";
import { REACTIONS, type ReactionDto } from "./message-actions.ts";

const GAP = 8;

/** Copy `text` to the clipboard; false when the browser refused (an insecure context, no permission). */
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Place a floating panel before paint: `x`/`y` is the wanted top-left corner in viewport pixels (`above`: `y` is its
 * bottom edge), moved back inside the window when it would stick out. The position travels in `--menu-x`/`--menu-y`.
 */
function usePlaced(
	panel: React.RefObject<HTMLDivElement | null>,
	x: number,
	y: number,
	above: boolean,
): void {
	useLayoutEffect(() => {
		const element = panel.current;
		if (!element) return;
		const box = element.getBoundingClientRect();
		const left = Math.max(GAP, Math.min(x, window.innerWidth - box.width - GAP));
		const wanted = above ? y - box.height : y;
		const top = Math.max(GAP, Math.min(wanted, window.innerHeight - box.height - GAP));
		element.style.setProperty("--menu-x", `${left}px`);
		element.style.setProperty("--menu-y", `${top}px`);
	}, [panel, x, y, above]);
}

/** Focus the first item on open; a click outside, a resize or a window blur closes the panel without moving the focus. */
function useDismissal(
	panel: React.RefObject<HTMLDivElement | null>,
	onClose: (restoreFocus: boolean) => void,
): void {
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		panel.current?.querySelector<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')?.focus();
		const inside = (event: Event): boolean =>
			event.target instanceof Node && panel.current?.contains(event.target) === true;
		const outside = (event: Event): void => {
			// A second click on the opener toggles its own panel; leaving that click alone keeps the toggle predictable.
			if (inside(event) || (event.target instanceof Element && event.target.closest(".msg-action")))
				return;
			close.current(false);
		};
		const away = (): void => close.current(false);
		document.addEventListener("pointerdown", outside, true);
		window.addEventListener("resize", away);
		window.addEventListener("blur", away);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("resize", away);
			window.removeEventListener("blur", away);
		};
	}, [panel]);
}

/** Arrow keys, Home/End and the closing keys of a panel whose items are `role="menuitem"`. */
function onPanelKey(
	event: KeyboardEvent<HTMLDivElement>,
	panel: HTMLDivElement | null,
	onClose: (restoreFocus: boolean) => void,
): void {
	if (event.key === "Escape" || event.key === "Tab") {
		event.preventDefault();
		event.stopPropagation();
		onClose(true);
		return;
	}
	const nodes = Array.from(panel?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []);
	if (nodes.length === 0) return;
	const at = nodes.indexOf(document.activeElement as HTMLElement);
	const go = (index: number): void => {
		event.preventDefault();
		nodes[(index + nodes.length) % nodes.length]?.focus();
	};
	if (event.key === "ArrowDown") go(at + 1);
	else if (event.key === "ArrowUp") go(at < 0 ? nodes.length - 1 : at - 1);
	else if (event.key === "Home") go(0);
	else if (event.key === "End") go(nodes.length - 1);
}

/** What the "⋯" menu offers. */
export type MessageAction = "copy" | "copy-id" | "retry";

const MENU: readonly { action: MessageAction; label: string }[] = [
	{ action: "copy", label: "Copy" },
	{ action: "copy-id", label: "Copy message ID" },
];

/** Retry (P3): only the bot's last answer offers it; it is the first item then. */
const RETRY: { action: MessageAction; label: string } = { action: "retry", label: "Retry" };

/** `MessageMenu` on <body>: the chat's own layout never clips it. */
export function MessageMenuPortal(props: {
	/** Accessible name, e.g. "Actions for this message". */
	label: string;
	x: number;
	y: number;
	above?: boolean;
	/** Add "Retry" (the bot's last answer only). */
	retry?: boolean;
	onClose: (restoreFocus: boolean) => void;
	onChoose: (action: MessageAction) => void;
}) {
	const { label, x, y, above = false, onClose, onChoose } = props;
	const items = props.retry ? [RETRY, ...MENU] : MENU;
	const panel = useRef<HTMLDivElement>(null);
	usePlaced(panel, x, y, above);
	useDismissal(panel, onClose);
	return createPortal(
		<div
			className="menu"
			role="menu"
			aria-label={label}
			ref={panel}
			onKeyDown={(event) => onPanelKey(event, panel.current, onClose)}
		>
			{items.map((item) => (
				<Fragment key={item.action}>
					<button
						type="button"
						role="menuitem"
						tabIndex={-1}
						className="menu-item"
						onClick={() => onChoose(item.action)}
					>
						<Icon name={item.action === "retry" ? "refresh" : "copy"} />
						<span>{tr(item.label)}</span>
					</button>
				</Fragment>
			))}
		</div>,
		menuRoot(document),
	);
}

/**
 * The reaction picker on <body>: the five fixed emoji as `role="menuitemradio"` (the ones already on this message are
 * `aria-checked`, and choosing one again takes it off), no custom-emoji picker (deferred: it needs a searchable
 * emoji library; docs/grok-parity-plan.md row "P3a").
 */
export function ReactionPickerPortal(props: {
	label: string;
	x: number;
	y: number;
	above?: boolean;
	/** The reactions the message has now (one owner: an emoji appears at most once). */
	current: readonly ReactionDto[];
	onClose: (restoreFocus: boolean) => void;
	onPick: (emoji: string) => void;
}) {
	const { label, x, y, above = false, current, onClose, onPick } = props;
	const panel = useRef<HTMLDivElement>(null);
	usePlaced(panel, x, y, above);
	useDismissal(panel, onClose);
	return createPortal(
		<div
			className="menu picker"
			role="menu"
			aria-label={label}
			ref={panel}
			onKeyDown={(event) => onPanelKey(event, panel.current, onClose)}
		>
			{REACTIONS.map((reaction) => {
				const on = current.some((item) => item.emoji === reaction.emoji);
				return (
					<button
						key={reaction.emoji}
						type="button"
						role="menuitemradio"
						aria-checked={on}
						aria-label={tr(reaction.label)}
						title={tr(reaction.label)}
						tabIndex={-1}
						className="picker-emoji"
						onClick={() => onPick(reaction.emoji)}
					>
						<span aria-hidden="true">{reaction.emoji}</span>
					</button>
				);
			})}
		</div>,
		menuRoot(document),
	);
}
