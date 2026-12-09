// What the answer-level actions of P3 may do, pure (docs/grok-parity-plan.md P3): whether the question card is still open
// and whether "Retry" is offered in a message's ⋯ menu. No React here, so the node tests import it.
import type { Turn } from "./turns.ts";

/** The turn facts both rules read. */
type Eligibility = {
	/** This is the newest turn of the chat. */
	last: boolean;
	/** The bot is working (any turn). */
	busy: boolean;
	turn: Pick<Turn, "open" | "prompt" | "answer" | "failure">;
};

/**
 * Retry re-asks the user's message behind the bot's LAST answer. Offered only when: that turn is the newest and finished,
 * the bot is not working, it has an answer, and the prompt is the user's own words with no files (a retry sends text only,
 * so a message that carried files would be re-asked without them). A routine run's prompt is not the user's, and an ask
 * from another bot is not the user's to repeat: neither gets Retry. A failed turn keeps its own "Try again".
 */
export function retryEligible(input: Eligibility): boolean {
	const { last, busy, turn } = input;
	if (!last || busy || turn.open || turn.failure !== undefined) return false;
	if (turn.answer === undefined || turn.prompt?.kind !== "user") return false;
	if (turn.prompt.attachments !== undefined && turn.prompt.attachments.length > 0) return false;
	// A forwarded message (M9) is someone else's words: a retry sends text as the owner's own message, so it
	// must never repeat them.
	if (turn.prompt.forwarded !== undefined) return false;
	return turn.prompt.text.trim() !== "";
}

/**
 * The question card of an answer is open (its buttons show) only on the newest finished turn while the bot is idle and
 * no later user message exists. Any later user message — a pick, or the user's own words — answers it for good.
 */
export function questionOpen(input: {
	last: boolean;
	busy: boolean;
	turn: Pick<Turn, "open">;
}): boolean {
	return input.last && !input.busy && !input.turn.open;
}
