// The "Choose a primary Bot" dialog's rules, pure (docs/design.md §3, ReplacePrimary.tsx): who can take the main-bot role and
// what Enter does. The server's rules (409 while either bot works, 404 unknown) answer inline in the dialog; nothing here
// predicts them.
import type { BotInfo } from "./api.ts";
import { displayName } from "./avatar.ts";
import { pickMatches } from "./palette.ts";

/** Every bot but the current main one (hidden bots included: they can hold the role) whose name or address matches `query` (case and accents ignored), in list order. */
export function swapCandidates(bots: readonly BotInfo[], query: string): BotInfo[] {
	return bots.filter(
		(bot) => !bot.primary && pickMatches({ name: displayName(bot), slug: bot.slug }, query),
	);
}

/** Enter in the search field: the highlighted row is picked first, and Enter on the row that is already picked confirms. */
export function swapEnter(
	picked: string | undefined,
	highlighted: string | undefined,
): "pick" | "confirm" | "none" {
	if (highlighted === undefined) return picked === undefined ? "none" : "confirm";
	return highlighted === picked ? "confirm" : "pick";
}
