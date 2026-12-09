// The menu of a sidebar bot (docs/design.md §3) and of the account button (docs/settings-design.md): an accessible menu
// (`role="menu"`, `menuitem`s) opened by right-click, the "⋯" button, the account button or the keyboard (ContextMenu
// key / Shift+F10) on a row. Arrow keys move, Home/End jump, Esc closes and gives the focus back to what opened it, a
// click elsewhere closes. It is drawn in a portal on <body> (the sidebar
// scrolls and, on narrow screens, is transformed, which would clip or shift it) and placed through two CSS custom
// properties set from a ref — never an inline style prop. Over a native `<dialog>` the portal targets that dialog instead
// (menu-root.ts): the page under a modal is inert and behind its top layer, so a menu drawn there would be unusable.
import { Fragment, type KeyboardEvent, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons.tsx";
import { menuRoot } from "./menu-root.ts";
import { type MenuAction, type MenuItem, scrollClosesMenu } from "./sidebar.ts";

const GAP = 8;

/** The menu itself (the opener decides where). `x`/`y` = the wanted top-left corner in viewport pixels. */
export function BotMenu(props: {
	/** Accessible name, e.g. "Options for Scout". */
	label: string;
	items: readonly MenuItem[];
	x: number;
	y: number;
	/** `y` is the menu's bottom edge, not its top (the account button sits at the bottom of the window). */
	above?: boolean;
	/** What opened it: only a scroll of something that holds it (or of the page) closes the menu. */
	opener?: HTMLElement;
	/** `restoreFocus`: Esc, Tab or a choice give the focus back to the opener; a click elsewhere does not. */
	onClose: (restoreFocus: boolean) => void;
	onChoose: (action: MenuAction) => void;
}) {
	const { label, items, x, y, above, opener, onClose, onChoose } = props;
	const menu = useRef<HTMLDivElement>(null);
	const close = useRef(onClose);
	const from = useRef(opener);
	from.current = opener;
	close.current = onClose; // the listeners below are set up once: they must not re-run (and re-focus) on every render

	// Place it before paint: where asked, moved back inside the window when it would stick out.
	useLayoutEffect(() => {
		const element = menu.current;
		if (!element) return;
		const box = element.getBoundingClientRect();
		const left = Math.max(GAP, Math.min(x, window.innerWidth - box.width - GAP));
		const wanted = above ? y - box.height : y;
		const top = Math.max(GAP, Math.min(wanted, window.innerHeight - box.height - GAP));
		element.style.setProperty("--menu-x", `${left}px`);
		element.style.setProperty("--menu-y", `${top}px`);
	}, [x, y, above]);

	// Focus the first item; a click outside, a resize or a scroll closes it.
	useEffect(() => {
		menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
		const outside = (event: Event): void => {
			const target = event.target;
			if (!(target instanceof Node) || menu.current?.contains(target)) return;
			// The "⋯" buttons (a sidebar row's, a library row's), the account button, the composer's "+" and the chat header's
			// Share toggle their own menu (a second click on the open one closes it).
			if (
				target instanceof Element &&
				target.closest(
					".row-more, .dock-more, .library-more, .account-button, .composer-plus, .share-btn",
				)
			)
				return;
			close.current(false);
		};
		const away = (): void => close.current(false);
		// The chat scrolling by itself (a streaming answer) is not a reason to close: only the list holding the opener is.
		const scrolled = (event: Event): void => {
			if (scrollClosesMenu(event.target as Node | null, from.current)) close.current(false);
		};
		document.addEventListener("pointerdown", outside, true);
		window.addEventListener("resize", away);
		window.addEventListener("blur", away);
		document.addEventListener("scroll", scrolled, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("resize", away);
			window.removeEventListener("blur", away);
			document.removeEventListener("scroll", scrolled, true);
		};
	}, []);

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		const nodes = Array.from(
			menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
		);
		const at = nodes.indexOf(document.activeElement as HTMLElement);
		const go = (index: number): void => {
			event.preventDefault();
			nodes[(index + nodes.length) % nodes.length]?.focus();
		};
		if (event.key === "ArrowDown") go(at + 1);
		else if (event.key === "ArrowUp") go(at < 0 ? nodes.length - 1 : at - 1);
		else if (event.key === "Home") go(0);
		else if (event.key === "End") go(nodes.length - 1);
		else if (event.key === "Escape" || event.key === "Tab") {
			event.preventDefault();
			event.stopPropagation();
			onClose(true);
		}
	};

	return (
		<div className="menu" role="menu" aria-label={label} ref={menu} onKeyDown={onKeyDown}>
			{items.map((item) => (
				<Fragment key={item.action}>
					{item.separated ? <hr className="menu-sep" /> : null}
					<button
						type="button"
						role="menuitem"
						tabIndex={-1}
						className={item.danger ? "menu-item danger-item" : "menu-item"}
						aria-disabled={item.disabled ? "true" : undefined}
						title={item.disabled ? item.reason : undefined}
						onClick={() => {
							if (!item.disabled) onChoose(item.action);
						}}
					>
						{item.icon ? <Icon name={item.icon} /> : null}
						{item.hint === undefined ? (
							// The plain items read exactly as before: the label as the button's own text.
							item.icon ? (
								<span>{item.label}</span>
							) : (
								item.label
							)
						) : (
							// A menu item with a second line (the Share menu, docs/share-plan.md slice S6): both are text children.
							<span className="menu-text">
								<span className="menu-label">{item.label}</span>
								<span className="menu-hint">{item.hint}</span>
							</span>
						)}
					</button>
				</Fragment>
			))}
		</div>
	);
}

/** `BotMenu` in the top-most open dialog, else on <body>: the page's own layout never clips it, and a menu opened over a
 *  modal stays clickable (menu-root.ts). */
export function BotMenuPortal(props: Parameters<typeof BotMenu>[0]) {
	return createPortal(<BotMenu {...props} />, menuRoot(document));
}
