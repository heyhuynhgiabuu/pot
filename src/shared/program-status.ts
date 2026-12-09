// Shared program status domain model (OSC 7501 / push readiness): pure state aggregation and badge math.
// Imported by both server (`src/core/*`, `src/web/*`) and browser (`web/src/*`); zero runtime imports.

/** Coarse lifecycle state of a bot or the Pot app as a whole. */
export type ProgramState = "idle" | "working" | "blocked" | "done" | "error";

/** Why a program or bot is blocked waiting for human input. */
export type BlockedKind = "permission" | "question" | "auth";

/** Status record for one bot or aggregated across bots. */
export type ProgramStatusRecord = {
	state: ProgramState;
	kind?: BlockedKind;
};

/** Coarse push notification category aligned with program-status states. */
export type PushKind = "reply" | "approval" | "error";

/** Payload carried by a push notification for one target. */
export type PushPayload = {
	kind: PushKind;
	target: string;
	blockedKind?: BlockedKind;
	badgeCount?: number;
};

const STATE_RANK: Record<ProgramState, number> = {
	idle: 0,
	done: 1,
	working: 2,
	error: 3,
	blocked: 4,
};

const BLOCKED_KIND_RANK: Record<BlockedKind, number> = {
	question: 1,
	permission: 2,
	auth: 3,
};

/** Aggregate multiple status records by severity (`blocked > error > working > done > idle`) and blocked kind (`auth > permission > question`). */
export function aggregateProgramStatus(
	records: readonly ProgramStatusRecord[],
): ProgramStatusRecord {
	let bestState: ProgramState = "idle";
	let bestRank = 0;
	let bestKind: BlockedKind | undefined;
	let bestKindRank = 0;

	for (const record of records) {
		const rank = STATE_RANK[record.state];
		if (rank > bestRank) {
			bestState = record.state;
			bestRank = rank;
			bestKind = record.state === "blocked" ? record.kind : undefined;
			bestKindRank = bestKind !== undefined ? BLOCKED_KIND_RANK[bestKind] : 0;
		} else if (rank === bestRank && record.state === "blocked") {
			const kindRank = record.kind !== undefined ? BLOCKED_KIND_RANK[record.kind] : 0;
			if (kindRank > bestKindRank) {
				bestKind = record.kind;
				bestKindRank = kindRank;
			}
		}
	}

	if (bestState !== "blocked") return { state: bestState };
	return bestKind !== undefined ? { state: "blocked", kind: bestKind } : { state: "blocked" };
}

/** Total non-negative attention badge count from pending "needs you" items and unseen failed turns. */
export function attentionBadgeCount(needsYouCount: number, unseenFailedCount: number): number {
	return safeNonNegativeInt(needsYouCount) + safeNonNegativeInt(unseenFailedCount);
}

function safeNonNegativeInt(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.trunc(value));
}
