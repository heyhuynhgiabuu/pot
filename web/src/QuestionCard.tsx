// The lettered question card under a bot's answer (P3, docs/design.md §6 "Question card"): one real button per option and a
// "Something else" button that focuses the composer. The answer's own text, with its plain list, is shown above and stays
// as stored. Once a later user message exists the buttons give way to one quiet line naming the choice. A press is the
// user's own action and sends the option's words as an ordinary message; it is a convenience, never an approval.
import { useRef, useState } from "react";
import { tr } from "./i18n.ts";
import { answeredLine, QUESTION_OTHER, type QuestionCard } from "./question-card.ts";

/** The buttons while the card is open, or the one-line record once answered (`answeredWith` = the later user message). */
export function QuestionCardView(props: {
	card: QuestionCard;
	/** The text of the first user message after the answer; undefined = nobody has answered. */
	answeredWith: string | undefined;
	/** The newest finished answer and the bot is idle: the buttons may show. */
	open: boolean;
	/** Send the option's words as the user's message; resolves to whether it went (the caller moves focus on success). */
	onPick: (text: string) => Promise<boolean>;
	/** Free-text exit: put the cursor in the composer. Sends nothing. */
	onOther: () => void;
}) {
	const { card, answeredWith, open, onPick, onOther } = props;
	const [sending, setSending] = useState(false);
	// A ref too: two clicks in one tick both see the same `sending` state.
	const locked = useRef(false);
	if (answeredWith !== undefined) {
		return <p className="question-done">{answeredLine(card, answeredWith)}</p>;
	}
	if (!open) return null;
	const pick = async (text: string): Promise<void> => {
		if (locked.current) return; // a double click sends one message
		locked.current = true;
		setSending(true);
		if (!(await onPick(text))) {
			locked.current = false;
			setSending(false);
		}
	};
	return (
		// biome-ignore lint/a11y/useSemanticElements: as the choice card — a fieldset's legend and border fight the layout
		<div
			className="question-card"
			role="group"
			aria-label={card.question || tr("Choose an option")}
		>
			{card.options.map((option) => (
				<button
					key={option.letter}
					type="button"
					className="question-option"
					disabled={sending}
					onClick={() => void pick(option.text)}
				>
					<span className="question-letter">{`${option.letter}.`}</span>
					<span className="question-text">{option.text}</span>
				</button>
			))}
			<button type="button" className="question-option other" disabled={sending} onClick={onOther}>
				{tr(QUESTION_OTHER)}
			</button>
		</div>
	);
}
