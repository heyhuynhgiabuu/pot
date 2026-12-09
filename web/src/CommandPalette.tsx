// The ⌘K palette (docs/design.md §3, docs/grok-parity-plan.md §4 decision 5, §5 P1c; Grok Bot S7/S38): a centred modal over
// the dimmed app with a search field — "Search Bots, Chats, Settings…" — and two groups of rows, Bots (every bot, hidden ones
// marked) and Actions (New bot, Settings and each Settings page). A combobox over a listbox (the filter, the groups and the
// keys are in palette.ts): the field keeps the focus, the active row is named by aria-activedescendant, the group labels are
// not rows, and no row is a Tab stop. Esc and a choice give the focus back to what opened it.
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { BotInfo } from "./api.ts";
import { restoreFocus } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { type PaletteItem, paletteGroups, paletteKey, paletteOptions } from "./palette.ts";
import { StackedAvatar } from "./RoomStack.tsx";
import { type RoomInfo, roleOf } from "./rooms.ts";
import type { SettingsPlace } from "./settings.ts";

/** The id of the row at `at` (the combobox's aria-activedescendant). */
function optionId(at: number): string {
	return `palette-option-${at}`;
}

export function CommandPalette(props: {
	/** Every bot, hidden ones included. Undefined while the first list is loading. */
	bots: readonly BotInfo[] | undefined;
	busyOf: (bot: BotInfo) => boolean;
	/** What opened it (the Search button, or whatever had the focus when ⌘K was pressed): the focus goes back there. */
	opener: HTMLElement | undefined;
	/** Esc or a click elsewhere closed it. */
	onClose: () => void;
	/** A bot row was chosen: open its chat. */
	onSelectBot: (slug: string) => void;
	/** "New bot" was chosen: open the New bot dialog. */
	onNewBot: () => void;
	/** "Keyboard shortcuts" was chosen (P2): open that dialog. */
	onShortcuts?: () => void;
	/** A Settings row was chosen: go to that page. */
	onOpenSettings: (place: SettingsPlace) => void;
	/** Group chats (G1): their rows sit under Bots, with "New group chat" and, in one, "Members" under Actions. Absent = none. */
	rooms?: readonly RoomInfo[];
	/** The open group chat's id (its Members action shows only then). */
	roomOpen?: string;
	onSelectRoom?: (id: string) => void;
	onNewRoom?: () => void;
	onRoomMembers?: () => void;
}) {
	const { bots, busyOf, onClose, onSelectBot, onNewBot, onOpenSettings } = props;
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const field = useRef<HTMLInputElement>(null);
	const groups = paletteGroups(bots ?? [], query, busyOf);
	// With group chats the Bots group gains their rows and Actions its two (the bots-only groups stay as they were).
	const shown = props.rooms
		? paletteGroups(bots ?? [], query, busyOf, { rooms: props.rooms, open: props.roomOpen })
		: groups;
	const options = paletteOptions(shown);
	const here = Math.min(active, Math.max(options.length - 1, 0));
	const opener = props.opener;

	// The field takes the focus when the palette opens; it goes back to the opener when the palette closes (a choice closes
	// it first, so the New bot dialog remembers the same opener).
	useEffect(() => {
		field.current?.focus();
		return () => restoreFocus(opener);
	}, [opener]);
	// The active row stays in sight (the list scrolls): Enter never runs a row the user cannot see.
	useEffect(() => {
		document.getElementById(optionId(here))?.scrollIntoView?.({ block: "nearest" });
	}, [here]);

	// A new search starts again at the first row (the first row is active when the palette opens).
	const updateQuery = (next: string): void => {
		setQuery(next);
		setActive(0);
	};

	const run = (item: PaletteItem | undefined): void => {
		if (!item) return;
		onClose();
		if (item.kind === "bot") onSelectBot(item.slug);
		else if (item.kind === "room") props.onSelectRoom?.(item.id);
		else if (item.action.kind === "new-bot") onNewBot();
		else if (item.action.kind === "new-room") props.onNewRoom?.();
		else if (item.action.kind === "room-members") props.onRoomMembers?.();
		else if (item.action.kind === "shortcuts") props.onShortcuts?.();
		else onOpenSettings(item.action.place);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
		// The Enter that commits an IME composition (Vietnamese, CJK) is the input method's, not a choice.
		// Safari ends the composition before its Enter arrives: that Enter says keyCode 229 (as in Composer.tsx).
		if (event.nativeEvent.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onClose();
			return;
		}
		const action = paletteKey(event.key, active, options.length);
		if (!action) return;
		event.preventDefault();
		if (action.kind === "move") setActive(action.active);
		else if (action.kind === "close") onClose();
		else run(options[here]);
	};

	return (
		<Modal
			label={tr("Search")}
			className="modal palette"
			onClose={onClose}
			dismissOnBackdrop
			tabIndex={-1}
			onKeyDown={onKeyDown}
		>
			<input
				ref={field}
				className="palette-field"
				role="combobox"
				aria-expanded="true"
				aria-controls="palette-listbox"
				aria-activedescendant={options.length > 0 ? optionId(here) : undefined}
				aria-autocomplete="list"
				aria-label={tr("Search Bots, Chats, Settings")}
				placeholder={tr("Search Bots, Chats, Settings…")}
				value={query}
				onChange={(event) => updateQuery(event.target.value)}
				autoComplete="off"
				autoCapitalize="none"
				autoCorrect="off"
				spellCheck={false}
			/>
			<div
				className="palette-list"
				id="palette-listbox"
				role="listbox"
				aria-label={tr("Search results")}
			>
				{shown.map((group) => (
					// biome-ignore lint/a11y/useSemanticElements: a listbox's group is not a form fieldset; its label is the heading below
					<div
						className="palette-group"
						role="group"
						aria-labelledby={`palette-${group.id}-label`}
						key={group.id}
					>
						<div className="palette-label" id={`palette-${group.id}-label`}>
							{group.label}
						</div>
						{group.items.map((item) => {
							const at = options.indexOf(item);
							return (
								// A button, like a menu's items: the list is walked with the arrow keys, so no row is a Tab stop.
								<button
									key={
										item.kind === "bot"
											? item.slug
											: item.kind === "room"
												? `room:${item.id}`
												: item.label
									}
									type="button"
									id={optionId(at)}
									role="option"
									tabIndex={-1}
									aria-selected={at === here}
									className={at === here ? "palette-option active" : "palette-option"}
									onClick={() => run(item)}
									onMouseMove={() => {
										// Move, not enter: a still pointer must not take the row back while the keys scroll the list.
										if (at !== here) setActive(at);
									}}
								>
									{item.kind === "bot" ? (
										<Avatar slug={item.slug} name={item.name} role={item.role} size={20} />
									) : item.kind === "room" ? (
										<StackedAvatar members={item.members} roleOf={(slug) => roleOf(bots, slug)} />
									) : (
										<Icon name={item.icon} size={14} />
									)}
									<span className="palette-text">
										<span className="palette-name">
											{item.kind === "bot"
												? item.name
												: item.kind === "room"
													? item.title
													: item.label}
											{item.kind === "bot" && item.hidden ? (
												<span className="palette-tag">{tr("Hidden")}</span>
											) : null}
											{item.kind === "action" && item.tag ? (
												<span className="palette-tag">{item.tag}</span>
											) : null}
										</span>
										{item.kind === "bot" ? (
											<span className="palette-sentence">{item.sentence}</span>
										) : item.kind === "room" ? (
											<span className="palette-sentence">{item.line}</span>
										) : null}
									</span>
								</button>
							);
						})}
					</div>
				))}
				{options.length === 0 ? <p className="palette-empty">{tr("No results")}</p> : null}
			</div>
		</Modal>
	);
}
