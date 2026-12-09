// The lettered question card (P3, docs/grok-parity-plan.md S4 and §4 decision 2), pure: no React, no DOM. The bot ends a
// plain-text answer with a lettered list ("A. …", "B. …", up to E); the UI shows those options as buttons UNDER the
// unchanged text. The stored answer is never edited, so the CLI and Copy still read the plain list. Everything here is
// model output: a string is only ever shown as a React text child, and a press sends the option's own words as the user's
// message. Nothing in a card is an approval or consent (docs/m3-design.md "Reaction is never an approval").
// Not the fenced `?-card` block of docs/cards-design.md (src/core/cards.ts): an answer with that card is never parsed here.

/** One option of the card: its letter and its words. */
export type QuestionOption = { letter: string; text: string };

/** What a trailing lettered list gives: the options, and the line above the list as the card's name for a screen reader. */
export type QuestionCard = { question: string; options: QuestionOption[] };

/** Fewest and most options a card has. */
export const QUESTION_MIN = 2;
export const QUESTION_MAX = 5;
/** Longest option, in characters; a longer one is a paragraph, not a choice. */
export const QUESTION_OPTION_MAX = 120;
/** The words of the free-text exit. */
export const QUESTION_OTHER = "Something else";

const LETTERS = "ABCDE";
/** "A. words": a capital A–E, a full stop, one space, words. Lowercase, "A)" and indented lines are plain text. */
const OPTION_LINE = /^([A-E])\. (\S.*)$/;
const FENCE = "```";

/**
 * The card a message ends with, or undefined (the message stays plain text). Strict: only the LAST list, at the very end
 * (nothing after it but blank space), one option per line with no blank line inside, letters A–E consecutive from A,
 * 2–5 options, each at most 120 characters and a plain sentence (no code fence, quote, heading, bullet, table or image),
 * and not inside an open code fence.
 */
export function parseQuestionCard(text: string): QuestionCard | undefined {
	const lines = text.trimEnd().split("\n");
	const found: { letter: string; text: string }[] = [];
	let at = lines.length - 1;
	for (; at >= 0; at--) {
		const match = OPTION_LINE.exec((lines[at] ?? "").trimEnd());
		if (!match) break;
		found.unshift({ letter: match[1] as string, text: unbold((match[2] as string).trim()) });
	}
	if (found.length < QUESTION_MIN || found.length > QUESTION_MAX) return undefined;
	if (!found.every((option, index) => option.letter === LETTERS[index])) return undefined;
	if (found.some((option) => option.text.length > QUESTION_OPTION_MAX || nested(option.text)))
		return undefined;
	const before = lines.slice(0, at + 1);
	// An odd number of fences before the list: the list is inside a code block, which stays code.
	if (before.filter((line) => /^(```|~~~)/.test(line.trimStart())).length % 2 === 1)
		return undefined;
	const question = before.findLast((line) => line.trim() !== "") ?? "";
	return { question: question.trim().replace(/\s+/g, " ").slice(0, 200), options: found };
}

/** Markdown that is more than a sentence: a fence, a quote, a heading, a bullet, a table cell or an image. Bold is fine. */
function nested(option: string): boolean {
	return (
		option.includes(FENCE) ||
		option.includes("~~~") ||
		/^([>#|]|[*+-]\s)/.test(option) ||
		option.includes("![")
	);
}

/** An option that is wholly one `**…**` wrapper, or starts with one (`**Red** – warm`), without the leading markers. */
function unbold(option: string): string {
	const whole = /^\*\*([^*]+)\*\*$/.exec(option);
	if (whole) return (whole[1] as string).trim();
	const lead = /^\*\*([^*]+)\*\*(.*)$/.exec(option);
	return lead ? `${(lead[1] as string).trim()}${lead[2]}` : option;
}

/**
 * The one quiet line a card collapses to once a later user message exists: the chosen option when that message is exactly
 * an option's words ("You chose B: …"), otherwise "You answered in your own words". `answer` is that later message's text.
 */
export function answeredLine(card: QuestionCard, answer: string): string {
	const text = answer.trim();
	const hit = card.options.find((option) => option.text === text);
	return hit ? `You chose ${hit.letter}: ${hit.text}` : "You answered in your own words";
}
