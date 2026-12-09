// The "new group chat" view, Grok's flow (user's screenshot, 2026-11-18): clicking New group does not open a dialog —
// the main chat area becomes a To: bar over an empty chat ("To: Start a chat with…", a dropdown of bots with
// ⌘-number hints) and the composer at the bottom. Sending the first message creates the room (2–6 bots, named after
// them) and posts the message into it. Esc or × goes back to the chat that was open.
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { api, type BotInfo } from "./api.ts";
import { displayName } from "./avatar.ts";
import { Composer } from "./Composer.tsx";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { pickMatches } from "./palette.ts";
import { ROOM_MEMBERS_MAX, type RoomInfo } from "./rooms.ts";

export function NewRoom(props: {
	/** Every bot, hidden ones included (a hidden bot can still be in a group chat). */
	bots: readonly BotInfo[];
	onCancel: () => void;
	onCreated: (room: RoomInfo) => void;
	onUnauthorized: () => void;
}) {
	const { bots, onCancel, onCreated, onUnauthorized } = props;
	const [picked, setPicked] = useState<readonly string[]>([]);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [text, setText] = useState("");
	const to = useRef<HTMLInputElement>(null);
	const first = useRef<HTMLTextAreaElement | null>(null);

	// Focus the To: field on open.
	useEffect(() => {
		to.current?.focus();
	}, []);

	const bySlug = new Map(bots.map((bot) => [bot.slug, bot]));
	const options = bots.filter((bot) => !picked.includes(bot.slug) && pickMatches(bot, query));
	const full = picked.length >= ROOM_MEMBERS_MAX;

	const pick = (slug: string): void =>
		setPicked((current) =>
			current.includes(slug) || current.length >= ROOM_MEMBERS_MAX ? current : [...current, slug],
		);
	const unpick = (slug: string): void =>
		setPicked((current) => current.filter((other) => other !== slug));

	const onKeyDown = (event: KeyboardEvent): void => {
		if (event.key === "Escape") {
			// Esc clears what was typed in the To: field first; again (or from anywhere else) it leaves the view.
			if (document.activeElement === to.current && query) {
				event.stopPropagation();
				setQuery("");
				setActive(0);
				return;
			}
			event.stopPropagation();
			onCancel();
			return;
		}
		if ((event.metaKey || event.ctrlKey) && /^Digit[1-9]$/.test(event.code)) {
			const option = options[Number(event.code.slice(5)) - 1];
			if (option) {
				event.preventDefault();
				pick(option.slug);
			}
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			if (options.length === 0) return;
			event.preventDefault();
			setActive(
				(current) =>
					(current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length,
			);
		}
	};

	// The first message creates the room and posts into it; Composer shows the error when the create is refused
	// (the 20-room cap, a bot that just left). Fewer than two bots is the view's own guard.
	const send = async (body: string, requestId: string): Promise<void> => {
		if (picked.length < 2) throw new Error(tr("Pick at least 2 bots for the chat."));
		const { room } = await api.createRoom([...picked], "");
		await api.sendRoom(room.id, body, requestId);
		onCreated(room);
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: keys work from both fields; nothing here is clickable itself
		<div className="workspace compose-room" onKeyDown={onKeyDown}>
			<div className="to-bar">
				<label className="to-label" htmlFor="to-field">
					{tr("To:")}
				</label>
				{picked.map((slug) => {
					const bot = bySlug.get(slug);
					if (!bot) return null;
					return (
						<span className="to-chip" key={slug}>
							<Avatar slug={bot.slug} name={displayName(bot)} role={bot.role} size={20} />
							{displayName(bot)}
							<button
								type="button"
								className="ghost icon-btn to-unpick"
								onClick={() => unpick(slug)}
							>
								<Icon name="x" />
								<span className="sr-only">{tr("Remove {name}", { name: displayName(bot) })}</span>
							</button>
						</span>
					);
				})}
				<input
					id="to-field"
					ref={to}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					placeholder={picked.length === 0 ? tr("Start a chat with...") : tr("Add another bot")}
					autoComplete="off"
				/>
				<button type="button" className="ghost icon-btn" onClick={onCancel}>
					<Icon name="x" />
					<span className="sr-only">{tr("Cancel the new group chat")}</span>
				</button>
				{!full && options.length > 0 ? (
					<ul className="to-options" aria-label={tr("Bots to add")}>
						{options.map((bot, index) => (
							<li key={bot.slug}>
								<button
									type="button"
									className={index === active ? "to-option active" : "to-option"}
									onClick={() => pick(bot.slug)}
								>
									<Avatar slug={bot.slug} name={displayName(bot)} role={bot.role} size={20} />
									<span className="to-name">{displayName(bot)}</span>
									<kbd>{`\u2318${index + 1}`}</kbd>
								</button>
							</li>
						))}
					</ul>
				) : null}
			</div>
			<div className="compose-middle" />
			<div className="dock">
				<Composer
					botName={tr("the group")}
					busy={false}
					text={text}
					onText={setText}
					inputRef={first}
					onUnauthorized={onUnauthorized}
					onOpenSites={() => {}}
					onQuote={() => {}}
					placeholder={tr("Message the group")}
					label={tr("First message to the group")}
					send={send}
					abort={async () => {}}
				/>
			</div>
		</div>
	);
}
