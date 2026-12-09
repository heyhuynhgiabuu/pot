// Pure browser tab title formatter ordered by user-attention priority.
import { tr } from "./i18n.ts";

/** Inputs determining the current Pot browser tab title. */
export type TabTitleInput = {
	signedOut?: boolean;
	needsYouCount?: number;
	handoff?: boolean;
	deskFailedCount?: number;
	hiddenError?: boolean;
	working?: boolean;
	hiddenDone?: boolean;
};

/** Format `document.title` by priority: Needs you > Handoff > Didn't finish > Working > New reply > Pot. */
export function formatTabTitle(input: TabTitleInput): string {
	if (input.signedOut) return "Pot";
	const needsYou = input.needsYouCount ?? 0;
	if (needsYou > 0) return tr("({n}) Needs you — Pot", { n: needsYou });
	if (input.handoff) return tr("Needs you — Pot");
	const deskFailed = input.deskFailedCount ?? 0;
	if (deskFailed > 0) return tr("({n}) Didn't finish — Pot", { n: deskFailed });
	if (input.hiddenError) return tr("Didn't finish — Pot");
	if (input.working) return tr("Working… — Pot");
	if (input.hiddenDone) return tr("New reply — Pot");
	return "Pot";
}
