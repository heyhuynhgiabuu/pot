// Popover clock tick, focus management, active-row scrolling, and keyboard navigation for TimeZonePicker.
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import { pickerKey } from "./timezone.ts";

/** The value of the "Auto-detect" row: the zone this computer is in, never a stored choice. */
const AUTO = "";

/** Manage open state, minute clock updates, focus restoration, scrolling, and keyboard/focusout listeners for TimeZonePicker. */
export function useTimeZonePicker(options: {
	defaultOpen: boolean;
	fixedNow: number | undefined;
	active: number;
	query: string;
	saving: boolean;
	rows: readonly string[];
	onActive: (next: number) => void;
	onChoose: (value: string) => Promise<void>;
}): {
	open: boolean;
	setOpen: Dispatch<SetStateAction<boolean>>;
	now: number;
	button: RefObject<HTMLButtonElement | null>;
	field: RefObject<HTMLInputElement | null>;
	list: RefObject<HTMLDivElement | null>;
	popover: RefObject<HTMLDivElement | null>;
	root: RefObject<HTMLDivElement | null>;
	close: () => void;
} {
	const {
		defaultOpen,
		fixedNow,
		active,
		query,
		saving,
		rows: listRows,
		onActive,
		onChoose,
	} = options;
	const [open, setOpen] = useState(defaultOpen);
	const [now, setNow] = useState(() => fixedNow ?? Date.now());
	const button = useRef<HTMLButtonElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const popover = useRef<HTMLDivElement>(null);
	const root = useRef<HTMLDivElement>(null);

	// The times follow the clock: looked at again every minute while the popover is open.
	useEffect(() => {
		if (!open) return;
		const tick = (): void => setNow(fixedNow ?? Date.now());
		tick();
		const timer = setInterval(tick, 60_000);
		return () => clearInterval(timer);
	}, [open, fixedNow]);

	// The field takes the focus when the popover opens.
	useEffect(() => {
		if (open) field.current?.focus();
	}, [open]);

	// Keep the active row in sight (the list is long): the roving row is scrolled to, not focused.
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when the active row, the list or the popover changes
	useEffect(() => {
		if (!open) return;
		list.current
			?.querySelector<HTMLElement>('[data-active="true"]')
			?.scrollIntoView?.({ block: "nearest" });
	}, [open, active, query]);

	const close = (): void => {
		setOpen(false);
		button.current?.focus();
	};

	// The rows as they are now: the listener below is set up once per popover, and it must see the list the user sees.
	const rowsNow = useRef<readonly string[]>([]);
	rowsNow.current = listRows;
	const activeNow = useRef(onActive);
	activeNow.current = onActive;
	const chooseNow = useRef(onChoose);
	chooseNow.current = onChoose;

	// The keys of the open popover, listened for on the popover itself (a listener, not a handler on a plain div): the
	// field, the clear button and the rows are all inside it.
	const onKey = (event: KeyboardEvent): void => {
		// Esc closes the popover only: the dialog behind it stays (the event stops here).
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
			return;
		}
		if (saving) return;
		const rows = rowsNow.current;
		const action = pickerKey(event.key, active, rows.length);
		if (!action) return;
		// Enter belongs to the field; on the clear button it is that button's own click.
		if (action.kind === "choose" && event.target !== field.current) return;
		event.preventDefault();
		if (action.kind === "move") activeNow.current(action.active);
		else if (action.kind === "close") close();
		else void chooseNow.current(rows[active] ?? AUTO);
	};

	// Focus moved to something else in Settings: the popover closes, like a menu. Only when focus lands somewhere: a
	// click on a row in Safari (buttons there take no focus) blurs with no target, and closing then would lose the click.
	useEffect(() => {
		const node = root.current;
		if (!open || !node) return;
		const leave = (event: FocusEvent): void => {
			const next = event.relatedTarget as Node | null;
			if (next && !node.contains(next)) setOpen(false);
		};
		node.addEventListener("focusout", leave);
		return () => node.removeEventListener("focusout", leave);
	}, [open]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the listener reads the rows as they are now
	useEffect(() => {
		const node = popover.current;
		if (!open || !node) return;
		node.addEventListener("keydown", onKey);
		return () => node.removeEventListener("keydown", onKey);
	}, [open, active, saving]);

	return { open, setOpen, now, button, field, list, popover, root, close };
}
