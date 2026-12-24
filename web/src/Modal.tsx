// The one modal in the app (web/app.css section 9 "modal"): a native `<dialog>` opened with `showModal()`, which is what
// gives the inert page, the focus containment, the top layer, `::backdrop`, Esc and the focus return — so a migrated dialog
// carries no `role="dialog"`, no `aria-modal` and no Tab trap of its own (AGENTS.md "Browser support (web UI)"; the
// modern-web-guidance `dialog` guide, rule 1). `<dialog closedby>` is limited availability and is not used: Esc is the
// native `cancel` event, and the light dismiss below is the guide's own pointer-position fallback.
//
// What stays the app's: the accessible name (a heading's id), the initial focus (each dialog focuses its own control, once
// this has opened it), the `restoreFocus` fallback for an opener that is gone (the narrow drawer closed under it), and —
// only where the dialog always had it — a press on the backdrop that closes.
import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	type TouchEvent,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";
import { restoreFocus } from "./dialog.ts";

// showModal() must run before the first paint (no frame of the dialog outside the top layer), and it is client-only: on the
// server the layout effect is never called, and React would warn about it.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function Modal(props: {
	/** The id of the heading that names the dialog (failing that, `label`). */
	labelledBy?: string;
	/** The name when the dialog has no visible heading. */
	label?: string;
	/** The ids of the sentences that explain the dialog. */
	describedBy?: string;
	/** The dialog's own id, for the app's "something is on top" queries (the Settings dialog). */
	id?: string;
	/** The dialog's own classes (`.modal`, plus `.palette` or `.template-dialog`; `.settings-modal`). Default `.modal`. */
	className?: string;
	/** Esc, and a press on the backdrop where the dialog has one: the dialog's own close. */
	onClose: () => void;
	/** False where the app closes the dialog from its own Esc rules (Settings): the native request is swallowed. Default: yes. */
	escapeCloses?: boolean;
	/** A press on the backdrop closes it (the palette; the other dialogs never closed that way). Default: no. */
	dismissOnBackdrop?: boolean;
	/** False while a request is in flight: Esc and the backdrop leave the dialog open (its buttons wait). */
	canClose?: boolean;
	/** The dialog element itself, for a caller that scrolls it or reads a field from it. */
	dialogRef?: RefObject<HTMLDialogElement | null>;
	/** Keys pressed inside the dialog (the palette's arrows and its own Esc). */
	onKeyDown?: (event: KeyboardEvent<HTMLDialogElement>) => void;
	/** Optional touch handlers for horizontal sheet swipes. */
	onTouchStart?: (event: TouchEvent<HTMLDialogElement>) => void;
	onTouchEnd?: (event: TouchEvent<HTMLDialogElement>) => void;
	onTouchCancel?: () => void;
	/** The element that gets the focus back; wins over whatever had the focus when this mounted (a hand-over from another dialog). */
	opener?: HTMLElement;
	/** Ref checked on unmount: when true, leaves focus management to the caller (e.g. jump-to-message). */
	skipRestoreFocus?: RefObject<boolean>;
	/** -1 makes a click on the dialog's own box focus it (so Esc and Tab keep working there). */
	tabIndex?: number;
	children: ReactNode;
}) {
	const {
		id,
		labelledBy,
		label,
		describedBy,
		className = "modal",
		onClose,
		escapeCloses = true,
		dismissOnBackdrop,
		canClose = true,
		dialogRef,
		onKeyDown,
		onTouchStart,
		onTouchEnd,
		onTouchCancel,
		tabIndex,
		opener: given,
		skipRestoreFocus,
		children,
	} = props;
	const dialog = useRef<HTMLDialogElement | null>(null);
	const skipRestore = useRef(skipRestoreFocus);
	skipRestore.current = skipRestoreFocus;
	// Read by the listeners below, which are set up once: they must not re-run (and re-open) on every render.
	const closing = useRef(onClose);
	closing.current = onClose;
	const allowed = useRef(canClose && escapeCloses);
	allowed.current = canClose && escapeCloses;
	// What had the focus when this opened: the app's own rule gives it back.
	const opener = useRef<HTMLElement | undefined>(undefined);
	// The press on the backdrop started outside too, so a text-selection drag that ends there does not dismiss.
	const pressedOutside = useRef(false);

	const attach = (node: HTMLDialogElement | null): void => {
		dialog.current = node;
		if (dialogRef) dialogRef.current = node;
	};

	useIsomorphicLayoutEffect(() => {
		const element = dialog.current;
		if (!element) return;
		// <body> is no opener: it is what has the focus while another dialog hands over (or has just unmounted).
		const had = document.activeElement;
		opener.current =
			given ??
			(had instanceof HTMLElement && had !== document.body && had !== document.documentElement
				? had
				: undefined);
		// An Esc that ends an IME composition belongs to the input method (the keydown says so; `cancel` follows it).
		let composing = false;
		const onKey = (event: globalThis.KeyboardEvent): void => {
			if (event.key === "Escape") composing = event.isComposing || event.keyCode === 229;
		};
		// The key is up: a `cancel` still to come is not that composition's, so a later Esc is never swallowed.
		const onKeyUp = (event: globalThis.KeyboardEvent): void => {
			if (event.key === "Escape") setTimeout(() => (composing = false), 0);
		};
		element.addEventListener("keydown", onKey, true);
		element.addEventListener("keyup", onKeyUp, true);
		// The close path ran once for this native close (`cancel`, the `close` event and the timer may all reach it).
		let handedOver = false;
		// Esc (and the back gesture) come in as `cancel`. The dialog must not close itself: the app decides (Esc during a
		// request in flight leaves it open), and a dialog the browser closed would stay `open` in React's tree.
		const onCancel = (event: Event): void => {
			// A file input's native picker also fires cancel, but it only dismisses the picker.
			if (event.target !== element) return;
			event.preventDefault();
			// Not cancelable: the browser closes it regardless, and does not always say so with a `close` event.
			if (!event.cancelable) setTimeout(onNativeClose, 0);
			if (composing) {
				composing = false;
				return;
			}
			if (!allowed.current || handedOver) return;
			// The timer above will look too: only one of the two closes it through the app. A cancelable Esc leaves the flag
			// alone, so an `onClose` that keeps the dialog open does not block the next Esc.
			if (!event.cancelable) handedOver = true;
			closing.current();
		};
		// Chrome makes a second Esc without a user gesture in between non-cancelable: the dialog then closes natively while
		// React still has it mounted. This listener is removed on unmount, so a `close` heard here was not the app's: close
		// it through the app when that is allowed, else open it again.
		let focused: Element | null = null;
		const onFocusIn = (event: FocusEvent): void => {
			focused = event.target as Element | null;
		};
		const onNativeClose = (): void => {
			if (!element.isConnected || element.open) return;
			if (allowed.current) {
				if (handedOver) return;
				handedOver = true;
				closing.current();
			} else {
				const was = focused;
				element.showModal();
				// Re-opening moved the focus to the dialog's first control: put it back where the person was typing.
				if (was instanceof HTMLElement && element.contains(was)) was.focus();
			}
		};
		element.addEventListener("focusin", onFocusIn);
		element.addEventListener("cancel", onCancel);
		element.addEventListener("close", onNativeClose);
		if (!element.open) element.showModal();
		return () => {
			element.removeEventListener("cancel", onCancel);
			element.removeEventListener("close", onNativeClose);
			element.removeEventListener("focusin", onFocusIn);
			element.removeEventListener("keydown", onKey, true);
			element.removeEventListener("keyup", onKeyUp, true);
		};
	}, []);

	// The focus goes back to the opener, or — when it is gone (the narrow drawer closed under the dialog) — to the sidebar
	// toggle or the chat's heading (dialog.ts). The browser's own focus return covers the first case only.
	useEffect(() => {
		return () => {
			if (!skipRestore.current?.current) restoreFocus(opener.current);
		};
	}, []);

	// A click on the dimmed page reaches the dialog (the backdrop is retargeted to it), so the pointer's POSITION decides,
	// not the event target: the dialog is also the target for its own padding and the gaps between its children.
	const outside = (event: PointerEvent<HTMLDialogElement>): boolean => {
		const box = event.currentTarget.getBoundingClientRect();
		return (
			event.clientX < box.left ||
			event.clientX > box.right ||
			event.clientY < box.top ||
			event.clientY > box.bottom
		);
	};
	const lightDismiss = dismissOnBackdrop === true && canClose;
	const onPointerDown = lightDismiss
		? (event: PointerEvent<HTMLDialogElement>): void => {
				pressedOutside.current = outside(event);
			}
		: undefined;
	const onPointerUp = lightDismiss
		? (event: PointerEvent<HTMLDialogElement>): void => {
				if (pressedOutside.current && outside(event)) onClose();
				pressedOutside.current = false;
			}
		: undefined;

	return (
		<dialog
			ref={attach}
			id={id}
			className={className}
			aria-labelledby={labelledBy}
			aria-label={label}
			aria-describedby={describedBy}
			tabIndex={tabIndex}
			onKeyDown={onKeyDown}
			onTouchStart={onTouchStart}
			onTouchEnd={onTouchEnd}
			onTouchCancel={onTouchCancel}
			onPointerDown={onPointerDown}
			onPointerUp={onPointerUp}
		>
			{children}
		</dialog>
	);
}
