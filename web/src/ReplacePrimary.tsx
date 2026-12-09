// "Replace with a different bot" (the main bot's menu, docs/design.md §3): the "Choose a primary Bot" dialog. A search field
// over the other bots (hidden ones too), ↑/↓ move the highlighted row, a click or Enter picks it, Confirm (or Enter on the
// picked row) sends `POST /api/primary` once and asks the app for the fresh list. The open chat does not change. A refusal
// (409 while either bot works) stays in the dialog in the server's own words. A real dialog (Modal): Esc and Cancel close
// with no request, and the focus goes back to the menu's opener.
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { paletteKey } from "./palette.ts";
import { swapCandidates, swapEnter } from "./primary-swap.ts";

export function ReplacePrimaryDialog(props: {
	bots: readonly BotInfo[];
	/** The menu's opener (the row's "⋯" button or the row): it gets the focus back. */
	opener?: HTMLElement;
	onClose: () => void;
	/** The swap went through: resolves once the app has the refetched list. */
	onSwapped: () => Promise<void>;
	onUnauthorized: () => void;
}) {
	const { bots, opener, onClose, onSwapped, onUnauthorized } = props;
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const [picked, setPicked] = useState<string | undefined>();
	const [problem, setProblem] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const sending = useRef(false);
	const field = useRef<HTMLInputElement>(null);
	const rows = swapCandidates(bots, query);
	const here = Math.min(active, Math.max(rows.length - 1, 0));

	useEffect(() => {
		field.current?.focus();
	}, []);
	// The highlighted row stays in sight.
	useEffect(() => {
		document.getElementById(`swap-option-${here}`)?.scrollIntoView?.({ block: "nearest" });
	}, [here]);

	const confirm = async (): Promise<void> => {
		// A second click or Enter before the first answer is not a second request.
		if (picked === undefined || sending.current) return;
		sending.current = true;
		setBusy(true);
		setProblem(undefined);
		try {
			await api.setPrimary(picked);
			await onSwapped();
			onClose();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setProblem(cause instanceof Error ? cause.message : String(cause));
			sending.current = false;
			setBusy(false);
		}
	};

	// Keys in the search field only: the buttons keep their own Enter.
	const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
		if (event.target !== field.current) return;
		if (event.nativeEvent.isComposing || event.keyCode === 229) return; // an IME's Enter is not a choice
		const action = paletteKey(event.key, here, rows.length);
		if (!action || action.kind === "close") return; // Esc is Modal's
		event.preventDefault();
		if (busy) return;
		if (action.kind === "move") {
			setActive(action.active);
			return;
		}
		const next = swapEnter(picked, rows[here]?.slug);
		if (next === "pick") setPicked(rows[here]?.slug);
		else if (next === "confirm") void confirm();
	};

	return (
		<Modal
			labelledBy="replace-primary-title"
			onClose={onClose}
			canClose={!busy}
			opener={opener}
			onKeyDown={onKeyDown}
		>
			<div className="modal-head">
				<h2 id="replace-primary-title">{tr("Choose a primary Bot")}</h2>
				<button type="button" className="ghost icon-btn" onClick={onClose} disabled={busy}>
					<Icon name="x" />
					<span className="sr-only">{tr("Close")}</span>
				</button>
			</div>
			<div className="field">
				<label htmlFor="replace-primary-search">{tr("Search")}</label>
				<input
					id="replace-primary-search"
					ref={field}
					type="search"
					role="combobox"
					aria-expanded="true"
					aria-controls="replace-primary-list"
					aria-activedescendant={rows.length > 0 ? `swap-option-${here}` : undefined}
					aria-autocomplete="list"
					placeholder={tr("Search bots…")}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setActive(0);
					}}
					autoComplete="off"
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
				/>
			</div>
			<div className="swap-list" id="replace-primary-list" role="listbox" aria-label={tr("Bots")}>
				{rows.map((bot, at) => (
					// A button like the palette's rows: the list is walked with the arrow keys, so no row is a Tab stop.
					<button
						key={bot.slug}
						type="button"
						id={`swap-option-${at}`}
						role="option"
						tabIndex={-1}
						aria-selected={bot.slug === picked}
						className={[
							"palette-option",
							at === here ? "active" : "",
							bot.slug === picked ? "picked" : "",
						]
							.filter(Boolean)
							.join(" ")}
						onClick={() => {
							if (busy) return;
							setActive(at);
							setPicked(bot.slug);
						}}
					>
						<Avatar slug={bot.slug} name={displayName(bot)} role={bot.role} size={20} />
						<span className="palette-text">
							<span className="palette-name">
								{displayName(bot)}
								{bot.hidden ? <span className="palette-tag">{tr("Hidden")}</span> : null}
							</span>
						</span>
						{bot.slug === picked ? <Icon name="check" size={14} /> : null}
					</button>
				))}
				{rows.length === 0 ? <p className="palette-empty">{tr("No bots found")}</p> : null}
			</div>
			{problem ? <Alert message={problem} live /> : null}
			<div className="modal-actions">
				<button type="button" className="ghost" onClick={onClose} disabled={busy}>
					{tr("Cancel")}
				</button>
				<button
					type="button"
					className="primary"
					disabled={busy || picked === undefined}
					onClick={() => void confirm()}
				>
					{tr("Confirm")}
				</button>
			</div>
		</Modal>
	);
}
