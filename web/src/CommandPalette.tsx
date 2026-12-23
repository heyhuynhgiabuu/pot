// The ⌘K palette (docs/design.md §3, docs/grok-parity-plan.md §4 decision 5, §5 P1c; Grok Bot S7/S38): a centred modal over
// the dimmed app with a search field — "Search bots, messages, settings…" — and groups of rows: Bots/Rooms, Actions, and
// matching Messages from `GET /api/search`. A combobox over a listbox (the filter, the groups and the keys are in palette.ts):
// the field keeps the focus, the active row is named by aria-activedescendant, the group labels are not rows, and no row is
// a Tab stop. Esc and non-message choices give the focus back to what opened it; choosing a message leaves focus on the jump target.
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, type BotInfo, type SearchMessageHit, UnauthorizedError } from "./api.ts";
import { restoreFocus } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import {
	type MessageSearchState,
	nextMessageSearchState,
	type PaletteGroup,
	type PaletteItem,
	paletteGroups,
	paletteKey,
	paletteOptions,
} from "./palette.ts";
import { StackedAvatar } from "./RoomStack.tsx";
import { type RoomInfo, roleOf } from "./rooms.ts";
import type { SettingsPlace } from "./settings.ts";
import { relativeTime } from "./sidebar.ts";

const MESSAGE_SEARCH_DEBOUNCE_MS = 180;
const MESSAGE_SEARCH_LIMIT = 12;

/** The id of the row at `at` (the combobox's aria-activedescendant). */
function optionId(at: number): string {
	return `palette-option-${at}`;
}

function messageItemKey(hit: SearchMessageHit): string {
	return `msg:${hit.kind}:${hit.target}:${hit.entryId}`;
}

function messageAuthorLabel(hit: SearchMessageHit): string {
	if (hit.authorKind === "user") return tr("You");
	return hit.authorName || hit.targetName;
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
	/** A message hit was chosen: open its bot or group chat and focus that message. */
	onSelectMessage?: (hit: SearchMessageHit) => void;
	/** Session expired while searching messages. */
	onUnauthorized?: () => void;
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
	const [messageSearch, setMessageSearch] = useState<MessageSearchState>({ status: "idle" });
	const field = useRef<HTMLInputElement>(null);
	const skipRestoreFocus = useRef(false);
	const lastQuery = useRef("");
	const onUnauthorized = useRef(props.onUnauthorized);
	onUnauthorized.current = props.onUnauthorized;
	const hasMessageSearch = props.onSelectMessage !== undefined;
	const trimmedQuery = query.trim();
	const groups = paletteGroups(bots ?? [], query, busyOf);
	// With group chats the Bots group gains their rows and Actions its two (the bots-only groups stay as they were).
	const baseShown = props.rooms
		? paletteGroups(bots ?? [], query, busyOf, { rooms: props.rooms, open: props.roomOpen })
		: groups;
	const matchingMessages =
		trimmedQuery.length >= 2 &&
		messageSearch.status === "done" &&
		messageSearch.query === trimmedQuery
			? messageSearch.results
			: [];
	const shown: PaletteGroup[] =
		matchingMessages.length > 0
			? [
					...baseShown,
					{
						id: "messages",
						label: tr("Messages"),
						items: matchingMessages.map((hit) => ({ kind: "message" as const, hit })),
					},
				]
			: baseShown;
	const options = paletteOptions(shown);
	const here = Math.min(active, Math.max(options.length - 1, 0));
	const opener = props.opener;
	const searchingMessages =
		trimmedQuery.length >= 2 &&
		messageSearch.status === "loading" &&
		messageSearch.query === trimmedQuery;
	const searchFailed =
		trimmedQuery.length >= 2 &&
		messageSearch.status === "error" &&
		messageSearch.query === trimmedQuery;

	// The field takes the focus when the palette opens; it goes back to the opener when the palette closes,
	// unless a message jump closed it so focus stays on the jumped-to entry.
	useEffect(() => {
		field.current?.focus();
		return () => {
			if (!skipRestoreFocus.current) restoreFocus(opener);
		};
	}, [opener]);
	// The active row stays in sight (the list scrolls): Enter never runs a row the user cannot see.
	useEffect(() => {
		document.getElementById(optionId(here))?.scrollIntoView?.({ block: "nearest" });
	}, [here]);

	useEffect(() => {
		if (!hasMessageSearch || trimmedQuery.length < 2) return;
		const controller = new AbortController();
		const timer = setTimeout(() => {
			void api
				.searchMessages(trimmedQuery, { limit: MESSAGE_SEARCH_LIMIT, signal: controller.signal })
				.then((response) => {
					if (controller.signal.aborted) return;
					setMessageSearch({ status: "done", query: trimmedQuery, results: response.results });
				})
				.catch((cause: unknown) => {
					if (controller.signal.aborted) return;
					if (cause instanceof DOMException && cause.name === "AbortError") return;
					if (cause instanceof UnauthorizedError) {
						onUnauthorized.current?.();
						return;
					}
					setMessageSearch({ status: "error", query: trimmedQuery });
				});
		}, MESSAGE_SEARCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [trimmedQuery, hasMessageSearch]);

	// A new search starts again at the first row (the first row is active when the palette opens).
	const updateQuery = (next: string): void => {
		setQuery(next);
		setActive(0);
		const prev = lastQuery.current;
		lastQuery.current = next;
		setMessageSearch((current) => nextMessageSearchState(current, prev, next, hasMessageSearch));
	};

	const run = (item: PaletteItem | undefined): void => {
		if (!item) return;
		if (item.kind === "message") {
			skipRestoreFocus.current = true;
			onClose();
			props.onSelectMessage?.(item.hit);
			return;
		}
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

	const now = Date.now();

	return (
		<Modal
			label={tr("Search")}
			className="modal palette"
			onClose={onClose}
			opener={opener}
			skipRestoreFocus={skipRestoreFocus}
			dismissOnBackdrop
			tabIndex={-1}
			onKeyDown={onKeyDown}
		>
			<div className="palette-head">
				<input
					ref={field}
					className="palette-field"
					role="combobox"
					aria-expanded="true"
					aria-controls="palette-listbox"
					aria-activedescendant={options.length > 0 ? optionId(here) : undefined}
					aria-autocomplete="list"
					aria-label={tr("Search bots, messages, settings")}
					placeholder={tr("Search bots, messages, settings…")}
					value={query}
					onChange={(event) => updateQuery(event.target.value)}
					autoComplete="off"
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
				/>
				<button type="button" className="ghost palette-cancel" onClick={onClose}>
					{tr("Cancel")}
				</button>
			</div>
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
												: item.kind === "message"
													? messageItemKey(item.hit)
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
									) : item.kind === "message" ? (
										<Icon name="search" size={14} />
									) : (
										<Icon name={item.icon} size={14} />
									)}
									<span className="palette-text">
										{item.kind === "message" ? (
											<>
												<span className="palette-msg-meta">
													<span className="palette-msg-target">{item.hit.targetName}</span>
													{item.hit.kind === "bot" && item.hit.authorKind === "bot" ? null : (
														<span className="palette-tag">{messageAuthorLabel(item.hit)}</span>
													)}
													{item.hit.at !== undefined ? (
														<span className="palette-msg-time tnum">
															{relativeTime(item.hit.at, now)}
														</span>
													) : null}
												</span>
												<span className="palette-msg-snippet">{item.hit.snippet}</span>
											</>
										) : (
											<>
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
											</>
										)}
									</span>
								</button>
							);
						})}
					</div>
				))}
				{searchingMessages ? (
					<p className="palette-status" role="status">
						{tr("Searching messages…")}
					</p>
				) : searchFailed ? (
					<p className="palette-status" role="status">
						{tr("Couldn't search messages.")}
					</p>
				) : null}
				{options.length === 0 && !searchingMessages && !searchFailed ? (
					<p className="palette-empty">{tr("No results")}</p>
				) : null}
			</div>
		</Modal>
	);
}
