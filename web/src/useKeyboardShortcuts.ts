// Global keyboard shortcuts for Settings, command palette, bot switching, info pane, and rail.
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import type { BotInfo } from "./api.ts";
import { INFO_OVERLAY_SELECTOR, infoPaneShortcut, isMacPlatform } from "./info-pane.ts";
import { paletteShortcut } from "./palette.ts";
import { railShortcut } from "./rail.ts";
import { settingsShortcut } from "./settings.ts";
import { browserPaneShortcut, SHORTCUT_OVERLAY_SELECTOR, shortcutAction } from "./shortcuts.ts";

/** The browser's platform name ("MacIntel", "macOS", "Win32", "Linux x86_64"), or "" where there is no window. */
export function platformName(): string {
	if (typeof navigator === "undefined") return "";
	const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
	return nav.userAgentData?.platform || nav.platform || "";
}

export interface KeyboardShortcutsState {
	palette: { opener: HTMLElement | undefined } | undefined;
	setPalette: Dispatch<SetStateAction<{ opener: HTMLElement | undefined } | undefined>>;
	shortcuts: { opener: HTMLElement | undefined } | undefined;
	setShortcuts: Dispatch<SetStateAction<{ opener: HTMLElement | undefined } | undefined>>;
	digitKeys: RefObject<{ order: BotInfo[]; open: (slug: string) => void }>;
}

/** Register global window keyboard shortcuts and hold opener focus state for the palette and shortcuts modal. */
export function useKeyboardShortcuts(options: {
	settingsOpen: boolean;
	openSettings: (slug?: string) => void;
	leaveSettings: () => void;
	newRoom: boolean;
	infoOpen: boolean;
	changeInfo: (open: boolean, moveFocus?: boolean) => void;
	workspaceShown: boolean;
	botWorkspaceShown?: boolean;
	onToggleBrowser?: () => void;
	rail: boolean;
	narrow: boolean;
	changeRail: (next: boolean) => void;
}): KeyboardShortcutsState {
	const {
		settingsOpen,
		openSettings,
		leaveSettings,
		newRoom,
		infoOpen,
		changeInfo,
		workspaceShown,
		botWorkspaceShown,
		onToggleBrowser,
		rail,
		narrow,
		changeRail,
	} = options;

	/** P1c: the ⌘K palette, and what had the focus when it opened (it goes back there when it closes). */
	const [palette, setPalette] = useState<{ opener: HTMLElement | undefined } | undefined>();
	/** P2: the Keyboard shortcuts dialog (⌘/ or the palette), and what had the focus when it opened. */
	const [shortcuts, setShortcuts] = useState<{ opener: HTMLElement | undefined } | undefined>();
	/** The latest bot order and bot opener for the ⌘1–9 handler below (set on every render, after `busyOf` exists). */
	const digitKeys = useRef<{ order: BotInfo[]; open: (slug: string) => void }>({
		order: [],
		open: () => {},
	});

	// ⌘, (Ctrl+, elsewhere) opens Settings; Esc closes the dialog. A menu or another dialog (New bot, Connect apps) takes
	// Esc first; the time zone popover stops it itself, and a field keeps its own Esc.
	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			const overlayOpen =
				document.querySelector(
					'[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]:not(#settings-dialog)',
				) !== null;
			const action = settingsShortcut(event, { inSettings: settingsOpen, overlayOpen });
			if (!action) return;
			event.preventDefault();
			if (action === "open") openSettings();
			else leaveSettings();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [settingsOpen, openSettings, leaveSettings]);

	// ⌘K (Ctrl+K elsewhere) opens the palette from anywhere, the composer included (⌘K is not a character anyone types there).
	// It never opens over a menu or another dialog: the palette is an overlay itself, so ⌘B and ⌘, stay out of its way.
	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			if (!paletteShortcut(event, { overlayOpen: false })) return;
			// Always ours, even over a dialog (else the browser takes it: Chrome's address bar, Firefox's search box).
			event.preventDefault();
			const overlayOpen =
				document.querySelector(
					'[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]',
				) !== null;
			if (overlayOpen) return;
			setPalette({
				opener: document.activeElement instanceof HTMLElement ? document.activeElement : undefined,
			});
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	// ⌘1–9 (Ctrl elsewhere) opens the n-th bot in the sidebar's order; ⌘/ opens the Keyboard shortcuts dialog (shortcuts.ts is the one
	// table behind both and the dialog's list). Like ⌘K they work from the composer; never during an IME composition, over a
	// menu or a dialog, or in the New group chat form (it picks bots with ⌘1–6). ⌘N is not offered: browsers keep it.
	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			const overlayOpen = document.querySelector(SHORTCUT_OVERLAY_SELECTOR) !== null;
			const action = shortcutAction(event, { overlayOpen, blocked: newRoom });
			if (!action) return;
			if (action.kind === "help") {
				event.preventDefault();
				setShortcuts({
					opener:
						document.activeElement instanceof HTMLElement ? document.activeElement : undefined,
				});
				return;
			}
			const bot = digitKeys.current.order[action.index];
			if (!bot) return; // fewer bots than that: the key stays the browser's (tab switching)
			event.preventDefault();
			digitKeys.current.open(bot.slug);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [newRoom]);

	// ⌘⇧I (Ctrl+Alt+I off a Mac; Ctrl+Shift+I would open DevTools) toggles the info pane. Settings, the palette and every dialog
	// but the pane itself (a dialog on a narrow screen: the shortcut must still close it) or a menu leave it alone; so do the
	// empty state and the New group chat form, which have no pane to show.
	useEffect(() => {
		const mac = isMacPlatform(platformName());
		const onKey = (event: KeyboardEvent): void => {
			const overlayOpen = document.querySelector(INFO_OVERLAY_SELECTOR) !== null;
			if (!infoPaneShortcut(event, { overlayOpen, workspace: workspaceShown, mac })) return;
			event.preventDefault();
			changeInfo(!infoOpen);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [infoOpen, changeInfo, workspaceShown]);

	// ⌘⌥B (Ctrl+Alt+B elsewhere) toggles the Live Browser Side Pane in a 1:1 bot chat.
	useEffect(() => {
		if (!onToggleBrowser) return;
		const mac = isMacPlatform(platformName());
		const onKey = (event: KeyboardEvent): void => {
			const overlayOpen = document.querySelector(INFO_OVERLAY_SELECTOR) !== null;
			if (
				!browserPaneShortcut(event, { overlayOpen, workspace: Boolean(botWorkspaceShown), mac })
			) {
				return;
			}
			event.preventDefault();
			onToggleBrowser();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [botWorkspaceShown, onToggleBrowser]);

	// ⌘B (Ctrl+B elsewhere) switches the sidebar to the compact rail and back. It is ignored while typing (⌘B is bold in most
	// editors, and the composer keeps its own keys) and while a menu or a dialog is open (the sidebar is inert behind it).
	useEffect(() => {
		const onKey = (event: KeyboardEvent): void => {
			const overlayOpen =
				document.querySelector(
					'[role="menu"], [role="dialog"], [role="alertdialog"], dialog[open]',
				) !== null;
			// Below 768px the drawer always shows the full list: the shortcut would change nothing on screen.
			if (narrow || !railShortcut(event, { overlayOpen })) return;
			event.preventDefault();
			changeRail(!rail);
			// The focused row or tile may be gone in the other layout: the sidebar's edge (the separator, present in both
			// layouts) keeps the focus, and in the rail → or End is the way back out.
			requestAnimationFrame(() => document.querySelector<HTMLElement>(".sidebar-resize")?.focus());
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [rail, narrow, changeRail]);

	return { palette, setPalette, shortcuts, setShortcuts, digitKeys };
}
