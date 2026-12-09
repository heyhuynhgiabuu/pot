// Grok-style menu-button picker: shows the current option + chevron and opens an accessible menuitemradio popover.
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { Icon } from "./icons.tsx";

export function OptionMenu<T extends string>(props: {
	label: string;
	labelledBy: string;
	describedBy?: string;
	options: ReadonlyArray<{ value: T; label: string }>;
	value: T | undefined;
	placeholder?: string;
	disabled?: boolean;
	busy?: boolean;
	align?: "left" | "right";
	variant?: "default" | "quiet";
	defaultOpen?: boolean;
	onSelect: (value: T) => void;
}) {
	const {
		label,
		labelledBy,
		describedBy,
		options,
		value,
		placeholder = "Loading…",
		disabled = false,
		busy = false,
		align = "right",
		variant = "default",
		onSelect,
	} = props;
	const id = useId();
	const valueId = `${id}-value`;
	const [open, setOpen] = useState(props.defaultOpen === true);
	const shown = open && !disabled && !busy;
	const viaPointer = useRef(false);
	const openedByKeyboard = useRef(false);
	const button = useRef<HTMLButtonElement>(null);
	const menu = useRef<HTMLDivElement>(null);
	const currentLabel = options.find((choice) => choice.value === value)?.label ?? placeholder;

	useEffect(() => {
		if (!shown) return;
		if (openedByKeyboard.current) {
			const checked = menu.current?.querySelector<HTMLButtonElement>(
				'[role="menuitemradio"][aria-checked="true"]',
			);
			const first = menu.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
			(checked ?? first)?.focus();
		} else {
			// Pointer open: focus the menu container (which suppresses its own focus outline) so Escape and arrow keys
			// still work immediately without drawing a `:focus-visible` ring on the selected option.
			menu.current?.focus();
		}
		const away = (event: Event): void => {
			const target = event.target as Node;
			if (!menu.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
		};
		document.addEventListener("pointerdown", away);
		document.addEventListener("focusin", away);
		return () => {
			document.removeEventListener("pointerdown", away);
			document.removeEventListener("focusin", away);
		};
	}, [shown]);

	const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
		const items = Array.from(
			menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
		);
		const at = items.indexOf(document.activeElement as HTMLButtonElement);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			button.current?.focus();
		} else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const step = event.key === "ArrowDown" ? 1 : -1;
			const next =
				at < 0
					? event.key === "ArrowDown"
						? 0
						: items.length - 1
					: (at + step + items.length) % items.length;
			items[next]?.focus();
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			items[event.key === "Home" ? 0 : items.length - 1]?.focus();
		} else if (event.key === "Tab") {
			if (event.shiftKey) {
				event.preventDefault();
				setOpen(false);
				button.current?.focus();
			} else {
				setOpen(false);
			}
		}
	};

	return (
		<div className="perm-mode-wrap">
			<button
				ref={button}
				type="button"
				id={id}
				className={variant === "quiet" ? "perm-mode-btn quiet" : "perm-mode-btn"}
				aria-haspopup="menu"
				aria-expanded={shown}
				aria-labelledby={`${labelledBy} ${valueId}`}
				aria-describedby={describedBy}
				disabled={disabled}
				aria-busy={busy}
				onPointerDown={() => {
					viaPointer.current = true;
				}}
				onPointerCancel={() => {
					viaPointer.current = false;
				}}
				onBlur={() => {
					viaPointer.current = false;
				}}
				onClick={(event) => {
					if (disabled || busy) return;
					const byPointer = viaPointer.current || event.detail > 0;
					viaPointer.current = false;
					openedByKeyboard.current = !byPointer;
					setOpen((was) => !was);
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter" || event.key === " ") {
						viaPointer.current = false;
					} else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !disabled && !busy) {
						event.preventDefault();
						viaPointer.current = false;
						openedByKeyboard.current = true;
						setOpen(true);
					} else if (event.key === "Escape" && shown) {
						event.preventDefault();
						event.stopPropagation();
						setOpen(false);
					}
				}}
			>
				<span id={valueId}>{currentLabel}</span>
				<Icon name="chevron-down" size={14} />
			</button>
			{shown ? (
				<div
					ref={menu}
					tabIndex={-1}
					className={align === "left" ? "perm-mode-menu align-left" : "perm-mode-menu"}
					role="menu"
					aria-label={label}
					onKeyDown={onMenuKeyDown}
				>
					{options.map((choice) => {
						const checked = value === choice.value;
						return (
							<button
								key={choice.value}
								type="button"
								role="menuitemradio"
								aria-checked={checked}
								tabIndex={-1}
								className="perm-mode-option"
								onClick={() => {
									setOpen(false);
									button.current?.focus();
									onSelect(choice.value);
								}}
							>
								<span>{choice.label}</span>
								{checked ? <Icon name="check" size={14} /> : null}
							</button>
						);
					})}
				</div>
			) : null}
		</div>
	);
}
