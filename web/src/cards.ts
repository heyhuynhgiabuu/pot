// Choice cards in the browser (docs/cards-design.md §2, §5): pure helpers, no React, no DOM. The server reads a card out
// of the end of a bot's answer (src/core/cards.ts) and sends it as data on the answer entry; here is only what the
// timeline needs to SHOW it: which options an answer picked, what a click sends, whether a proposed role is already the
// bot's. Everything in a card is model output: the UI renders it as text.

/** A question with options; `multi` = several may be picked (the card has a Done button). */
export type ChoiceCard = { question: string; options: string[]; multi: boolean };
/** A proposal of a new role (what the bot does): old → new, Apply / Discard. */
export type RoleCard = { applyRole: string };
/** A suggestion to connect a configured MCP server: opens Connect apps at that server. */
export type ConnectCard = { connect: string; unavailable?: true };
export type Card = ChoiceCard | RoleCard | ConnectCard;

export function isRoleCard(card: Card): card is RoleCard {
	return "applyRole" in card;
}

export function isConnectCard(card: Card): card is ConnectCard {
	return "connect" in card;
}

/** The words of the free-text option. */
export const SOMETHING_ELSE = "Something else";

/** An option that asks for the user's own words ("Something else", "Something else…"): the card opens the composer for it. */
export function isSomethingElse(option: string): boolean {
	return /^something else\b/i.test(option.trim());
}

/** "A", "B", "C"… the letter of the option in the Nth row. */
export function optionLetter(index: number): string {
	return String.fromCharCode(65 + (index % 26));
}

/** What Done sends: the picked options in the card's order, joined with ", " (the same text whatever order they were clicked). */
export function joinChoices(card: ChoiceCard, picked: Iterable<number>): string {
	const set = new Set(picked);
	return card.options.filter((_, index) => set.has(index)).join(", ");
}

/**
 * Which options an answer picked (indexes, ascending): the answer is one option's text, or — for a multi card — some
 * options in the card's order joined with ", ". Text that is none of these (the user typed their own words under
 * "Something else") picks nothing. Options that themselves contain ", " are matched whole, not split.
 */
export function chosenOptions(card: ChoiceCard, answer: string): number[] {
	const text = answer.trim();
	const exact = card.options.indexOf(text);
	if (exact >= 0) return [exact];
	if (!card.multi) return [];
	const walk = (from: number, rest: string): number[] | undefined => {
		for (let index = from; index < card.options.length; index++) {
			const option = card.options[index] as string;
			if (rest === option) return [index];
			if (rest.startsWith(`${option}, `)) {
				const tail = walk(index + 1, rest.slice(option.length + 2));
				if (tail) return [index, ...tail];
			}
		}
		return undefined;
	};
	return walk(0, text) ?? [];
}

/** A proposed role is already in place when it is the bot's role (the registry stores it trimmed). */
export function roleApplied(card: RoleCard, botRole: string | undefined): boolean {
	return botRole !== undefined && botRole.trim() === card.applyRole.trim();
}

/** The name of an app (a connector server id) as the user reads it: each "-"-separated word capitalized ("gmail" → "Gmail", "google-drive" → "Google Drive"). */
export function appLabel(id: string): string {
	return id
		.split("-")
		.filter((word) => word !== "")
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");
}
