// Choice cards inside the bot's answer (docs/cards-design.md §2, §5; docs/design.md §6 "Choices"): a raised sub-card under
// the text with the bot's question and its options, or — when the bot proposes what it should do — the old and the new
// text side by side with Apply and Discard. The user's words for it: "Something else", "Done", "Apply", "Discard".
// Everything in a card is model output and is rendered as a React text child (escaped). What is answered, chosen or
// applied is derived from the transcript (cards.ts), so a reload shows the same thing.
import { useState } from "react";
import {
	appLabel,
	type Card,
	type ChoiceCard,
	type ConnectCard,
	chosenOptions,
	isConnectCard,
	isRoleCard,
	isSomethingElse,
	joinChoices,
	optionLetter,
	type RoleCard,
	roleApplied,
	SOMETHING_ELSE,
} from "./cards.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";

/** What a card can do; each is absent where the chat cannot do it (the card is then only shown). */
export type CardHandlers = {
	/** The bot's current "what it does" text: the old side of a proposal, and how a reload knows it was applied. */
	botRole?: string;
	/** The role each applied card replaced, by card id (the server keeps it: a reload shows the same "before"). */
	roleBefore?: Readonly<Record<string, string>>;
	/** The id of the newest proposal in this chat: an older one is shown but cannot be applied any more. */
	roleCardId?: number;
	/** Send the picked text as the user's message, naming the card's entry; resolves to whether it was sent. */
	onAnswer?: (cardId: number, text: string) => Promise<boolean>;
	/** "Something else": open the composer for the user's own words, answering this card. */
	onOther?: (cardId: number, question: string) => void;
	/** Change what the bot does (rejects with the reason). */
	onApply?: (role: string, cardId: number) => Promise<unknown>;
	/** Open Connect apps at `server`. */
	onConnect?: (server: string) => void;
	/** The chat's bot (display name): the connect card says whom the app is for. */
	botName?: string;
};

function Choices(props: {
	id: number;
	card: ChoiceCard;
	answeredWith: string | undefined;
	handlers: CardHandlers;
}) {
	const { id, card, answeredWith, handlers } = props;
	const [picked, setPicked] = useState<number[]>([]);
	const [sending, setSending] = useState(false);
	const answered = answeredWith !== undefined;
	const chosen = answered ? chosenOptions(card, answeredWith) : [];
	const locked = answered || sending || handlers.onAnswer === undefined;
	// The free-text row is always there for an open card, as in Grok Bot, even when the bot forgot to list it.
	const rows =
		answered || card.options.some(isSomethingElse)
			? card.options
			: [...card.options, SOMETHING_ELSE];

	const send = async (text: string): Promise<void> => {
		setSending(true);
		if (!(await handlers.onAnswer?.(id, text))) setSending(false);
	};
	const press = (option: string, index: number): void => {
		if (isSomethingElse(option)) handlers.onOther?.(id, card.question);
		else if (card.multi)
			setPicked((now) =>
				now.includes(index) ? now.filter((at) => at !== index) : [...now, index],
			);
		else void send(option);
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset's legend and border rules fight the card's layout
		<div
			className={answered ? "choices answered" : "choices"}
			role="group"
			aria-label={card.question}
		>
			<p className="choices-question">{card.question}</p>
			<ul className="choices-list">
				{rows.map((option, index) => {
					const on = answered ? chosen.includes(index) : picked.includes(index);
					const other = isSomethingElse(option);
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: options may repeat; the list never reorders
						<li key={index}>
							<button
								type="button"
								className={on ? "choice on" : "choice"}
								disabled={other ? answered || handlers.onOther === undefined : locked}
								aria-pressed={card.multi || answered ? on : undefined}
								onClick={() => press(option, index)}
							>
								<span className="choice-letter" aria-hidden="true">
									{on ? <Icon name="check" size={14} /> : optionLetter(index)}
								</span>
								<span className="choice-text">{other ? tr("Something else") : option}</span>
							</button>
						</li>
					);
				})}
			</ul>
			{card.multi && !answered ? (
				<div className="choices-foot">
					<button
						type="button"
						className="primary choices-done"
						disabled={locked || picked.length === 0}
						onClick={() => void send(joinChoices(card, picked))}
					>
						{tr("Done")}
					</button>
				</div>
			) : null}
		</div>
	);
}

function Proposal(props: { id: number; card: RoleCard; handlers: CardHandlers }) {
	const { id, card, handlers } = props;
	const [state, setState] = useState<"idle" | "working" | "applied" | "discarded">("idle");
	const [problem, setProblem] = useState<string | undefined>();
	// Applied = it is what the bot does now: derived from the bot, so a reload agrees with the click.
	const applied = state === "applied" || roleApplied(card, handlers.botRole);
	// Not applied: what it does now is the old side. Applied: what the server kept when this card was applied.
	const oldRole = applied ? handlers.roleBefore?.[String(id)] : handlers.botRole;
	const open =
		!applied &&
		state !== "discarded" &&
		handlers.onApply !== undefined &&
		handlers.roleCardId === id;
	const apply = async (): Promise<void> => {
		setState("working");
		setProblem(undefined);
		try {
			await handlers.onApply?.(card.applyRole, id);
			setState("applied");
		} catch (cause) {
			setProblem(cause instanceof Error ? cause.message : String(cause));
			setState("idle");
		}
	};
	return (
		// biome-ignore lint/a11y/useSemanticElements: as above
		<div
			className={applied ? "choices proposal applied" : "choices proposal"}
			role="group"
			aria-label={tr("Change what it does")}
		>
			{applied ? (
				<p className="choices-question">
					<Icon name="check" size={14} /> <span>{tr("Done — this is what it does now")}</span>
				</p>
			) : (
				<p className="choices-question">{tr("Change what it does?")}</p>
			)}
			{oldRole && oldRole.trim() !== card.applyRole.trim() ? (
				<div className="proposal-block old">
					<div className="proposal-label">
						{applied ? tr("What it did before") : tr("What it does now")}
					</div>
					<p className="proposal-text">{oldRole}</p>
				</div>
			) : null}
			<div className="proposal-block new">
				<div className="proposal-label">
					{applied ? tr("What it does") : tr("What it would do")}
				</div>
				<p className="proposal-text">{card.applyRole}</p>
			</div>
			{problem ? (
				<p className="choices-problem" role="alert">
					{tr("Couldn't change that. {reason}", { reason: problem })}
				</p>
			) : null}
			{open ? (
				<div className="choices-foot">
					<button
						type="button"
						className="ghost small"
						disabled={state === "working"}
						onClick={() => setState("discarded")}
					>
						{tr("Discard")}
					</button>
					<button
						type="button"
						className="primary choices-done"
						disabled={state === "working"}
						onClick={() => void apply()}
					>
						{state === "working" ? tr("Applying…") : tr("Apply")}
					</button>
				</div>
			) : null}
			{state === "discarded" && !applied ? <p className="muted">{tr("Left as it was.")}</p> : null}
		</div>
	);
}

function ConnectCardView(props: { card: ConnectCard; handlers: CardHandlers }) {
	const { card, handlers } = props;
	const label = appLabel(card.connect);
	// Not an app of this install (removed, or never there): there is nothing to open, so no card and no button — one
	// quiet line. The icon takes the line's muted colour (stroke: currentColor).
	if (card.unavailable) {
		return (
			<p className="connect-note quiet">
				<Icon name="apps-plus" size={14} />
				<span>{tr("{app} isn't set up here yet.", { app: label })}</span>
			</p>
		);
	}
	return (
		// biome-ignore lint/a11y/useSemanticElements: as above
		<div
			className="choices connect-choice"
			role="group"
			aria-label={tr("Connect {app}", { app: label })}
		>
			<p className="choices-question">{tr("Connect {app}", { app: label })}</p>
			<div className="choices-foot">
				<button
					type="button"
					className="primary"
					disabled={handlers.onConnect === undefined}
					onClick={() => handlers.onConnect?.(card.connect)}
				>
					{handlers.botName
						? tr("Connect {app} to {bot}", { app: label, bot: handlers.botName })
						: tr("Connect {app}", { app: label })}
				</button>
			</div>
		</div>
	);
}

/** The card of one answer entry (`id`): choices, a proposal, or a connect-app card. `answeredWith` = the text that answered it. */
export function CardView(props: {
	id: number;
	card: Card;
	answeredWith: string | undefined;
	handlers: CardHandlers;
}) {
	const { id, card, answeredWith, handlers } = props;
	if (isConnectCard(card)) return <ConnectCardView card={card} handlers={handlers} />;
	return isRoleCard(card) ? (
		<Proposal id={id} card={card} handlers={handlers} />
	) : (
		<Choices id={id} card={card} answeredWith={answeredWith} handlers={handlers} />
	);
}
