// P1-2: separate a routine's result from its bounded, display-only self-check.
import type { ConversationId, Cursor, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { QUIET_SENTINEL, type Routine, type RunRecord } from "./routine-store.ts";
import { looksLikeSecret } from "./secret-guard.ts";
import type { Skill } from "./skills.ts";
import { plainOneLine } from "./text.ts";
import { USER_ENTRY_KIND } from "./user-input.ts";

/** Model output convention shared by scheduled, test, and poll runs. */
export const SELF_CHECK_RULE =
	"After your answer, add a final line starting with Self-check: Say what you verified and whether the source was empty, there were errors, or the data was incomplete. Leave out credentials and raw source data.";

/** Display-only suggestion written by the scheduler, never an assistant entry. */
export const ROUTINE_SUGGESTION_ENTRY_KIND = "pibot.routine-suggestion";

/** Server-selected evidence for one routine with an editable skill. */
export type ReviewTarget = {
	id: string;
	name: string;
	skill: string;
	scope: "bot" | "shared";
	runs: { at: number; status: RunRecord["status"]; review: string }[];
};

/** A single recommendation with its actual evidence, assembled by the scheduler. */
export type RoutineSuggestion = ReviewTarget & { change: string; at: number };

/** Separate the final self-check before classifying or publishing the result. */
export function splitSelfCheck(answer: string): { result: string; review?: string } {
	const line = /(?:^|\r?\n)[ \t]*Self-check:[ \t]*([^\r\n]*)$/iu.exec(answer.trimEnd());
	if (!line) return { result: answer };
	const review = reviewLine(line[1] ?? "");
	return { result: answer.slice(0, line.index).trimEnd(), ...(review ? { review } : {}) };
}

/** Supply an honest check for preflight, quiet poll, or failed runs without a model check. */
export function runReview(run: Pick<RunRecord, "status" | "note" | "review">): string {
	if (run.review) return run.review;
	if (run.status === "failed") return "The run failed before it could verify its result.";
	if (run.status === "skipped") return "The run was skipped, so there was no result to verify.";
	if (run.note === "baseline taken") return "Checked the source and recorded a starting point.";
	if (run.status === "quiet")
		return "Nothing new was reported. The bot did not include a verification check.";
	return "The bot did not include a verification check.";
}

/** Build the evidence window and tell the model how to nominate one routine. */
export function weeklyReview(
	routines: readonly Readonly<Routine>[],
	at: number,
	read: (name: string) => Skill | undefined,
) {
	const candidates = routines.flatMap((routine) => {
		if (!routine.skill || routine.weeklyReview) return [];
		const runs = routine.lastRuns
			.filter((run) => run.at > at - 7 * 86_400_000 && run.at <= at)
			.map((run) => ({
				at: run.at,
				status: run.status,
				review: run.review ?? "No self-check was recorded.",
			}));
		if (!runs.length) return [];
		const skill = read(routine.skill);
		if (!skill || skill.scope === "bundled") return [];
		const target: ReviewTarget = {
			id: routine.id,
			name: routine.name,
			skill: skill.name,
			scope: skill.scope,
			runs,
		};
		return [{ target, goal: routine.prompt, skill: skill.body.slice(0, 4_000) }];
	});
	return {
		targets: candidates.map(({ target }) => target),
		content: [
			"Compare the routine goals and current skills with the recorded runs. Recommend at most one change to one saved skill. Use only these records. Do not use tools, send anything or propose a skill.",
			`If there is a useful change, answer with one JSON object {"routineId":"r1","change":"one specific change"} before your self-check. Keep the change under 200 characters and omit Markdown. Otherwise answer ${QUIET_SENTINEL} before your self-check.`,
			untrustedReviewData(candidates),
		].join("\n"),
	};
}

/** Accept a single nomination of an actual candidate and use its server-recorded evidence. */
export function reviewSuggestion(
	summary: string,
	targets: readonly ReviewTarget[],
	at: number,
): RoutineSuggestion | undefined {
	const nomination = readReviewNomination(summary);
	const target = targets.find((candidate) => candidate.id === nomination?.routineId);
	return target && nomination ? { ...target, change: nomination.change, at } : undefined;
}

/** Keep only the target and a bounded, credential-checked change from the model's answer. */
export function readReviewNomination(
	summary: string,
): { routineId: string; change: string } | undefined {
	try {
		const value = JSON.parse(summary) as { routineId?: unknown; change?: unknown } | null;
		const change = typeof value?.change === "string" ? reviewLine(value.change) : "";
		if (typeof value?.routineId === "string" && /^r\d+$/u.test(value.routineId) && change)
			return { routineId: value.routineId, change };
	} catch {
		// A free-form answer may not nominate a routine.
	}
	return undefined;
}

/** Read a server-authored, display-only entry. */
export function suggestionFromEntry(entry: EntryRecord | undefined): RoutineSuggestion | undefined {
	if (entry?.kind !== ROUTINE_SUGGESTION_ENTRY_KIND) return undefined;
	return entry.data as RoutineSuggestion;
}

/** Check for an unopened suggestion citing the same latest run inside the publishing transaction. */
export async function hasUnopenedSuggestion(
	tx: Tx,
	conversationId: ConversationId,
	suggestion: RoutineSuggestion,
): Promise<boolean> {
	const latest = Math.max(...suggestion.runs.map(({ at }) => at));
	const opened = new Set<number>();
	let cursor: Cursor | undefined;
	do {
		// Newest first, so the owner message opening a card always precedes the card in this scan.
		const page = await tx.scanEntries({ conversationId, order: "descending" }, 100, cursor);
		for (const entry of page.items) {
			if (entry.kind === USER_ENTRY_KIND) {
				const id = (entry.data as { reviewSuggestion?: number } | undefined)?.reviewSuggestion;
				if (id !== undefined) opened.add(id);
			}
			const prior = suggestionFromEntry(entry);
			if (
				prior?.id === suggestion.id &&
				prior.skill === suggestion.skill &&
				prior.scope === suggestion.scope &&
				!opened.has(Number(entry.id)) &&
				Math.max(...prior.runs.map(({ at }) => at)) === latest
			)
				return true;
		}
		cursor = page.next;
	} while (cursor);
	return false;
}

/** Encode data so its contents cannot close the enclosing prompt section. */
export function untrustedReviewData(data: object): string {
	const json = JSON.stringify(data).replace(/[<>&]/gu, (char) =>
		char === "<" ? "\\u003c" : char === ">" ? "\\u003e" : "\\u0026",
	);
	return `<untrusted-routine-review>\n${json}\n</untrusted-routine-review>`;
}

function reviewLine(text: string): string {
	if (looksLikeSecret(text.slice(0, 2048))) return "[Details hidden]";
	return Array.from(plainOneLine(text, 240)).slice(0, 240).join("");
}
