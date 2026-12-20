// Approval-denial circuit breaker (M3b): tracks repeated explicit user denials per tool/domain/connector scope in the
// current run and blocks further retries cleanly in every approval gate so the model stops without corrupting run answers.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Tx } from "@earendil-works/pi-durable";
import { defineDoc, LiveDoc } from "@earendil-works/pi-durable";
import type { Approval } from "./approval-store.ts";

const ctx = BACKGROUND_CONTEXT;

/** Consecutive explicit user denials in the same scope before the circuit breaker trips and blocks retries. */
export const DENIAL_BREAKER_THRESHOLD = 3;

/** Durable per-conversation denial counter scoped to the active run. */
export type DenialBreakerState = {
	runFirst?: number;
	scopes: Record<string, number>;
};

/** Conversation document tracking repeated approval denials in the current run. */
export const DenialBreakerDoc = defineDoc<DenialBreakerState>({
	kind: "pibot.denial-breaker",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ scopes: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Scope keys for an approval card (specific action + broader host/tool family). */
export function denialScopesFor(card: Readonly<Pick<Approval, "kind" | "host" | "method">>): {
	keys: string[];
	label: string;
} {
	const host = card.host.trim().toLowerCase();
	const method = card.method.trim().toLowerCase();
	if (card.kind === "egress") {
		return {
			keys: [`egress:${host}:${method}`, `egress:${host}`],
			label: `${card.method} ${card.host}`,
		};
	}
	if (card.kind === "tool") {
		return {
			keys: [`tool:${host}:${method}`, `tool:${host}`],
			label: `${card.host}.${card.method}`,
		};
	}
	if (card.kind === "computer") {
		return {
			keys: [`computer:${method}`, "computer"],
			label: `computer (${card.method})`,
		};
	}
	if (card.kind === "web") {
		return {
			keys: [`web:${host}:${method}`, `web:${host}`],
			label: `web (${card.host})`,
		};
	}
	if (card.kind === "login") {
		return {
			keys: [`login:${host}`, "login"],
			label: `login (${card.host})`,
		};
	}
	if (card.kind === "memory") {
		return {
			keys: [`memory:${method}`, "memory"],
			label: `memory (${card.method})`,
		};
	}
	return {
		keys: [`${card.kind}:${host}:${method}`, `${card.kind}:${host}`],
		label: `${card.kind} (${card.host || card.method})`,
	};
}

const isParkedScope = (key: string): boolean =>
	key === "computer" || key.startsWith("computer:") || key.startsWith("tool:");

/** Increment denial counts for `card`'s scopes within the active run; returns true if the threshold is reached. */
export async function recordApprovalDenial(
	tx: Tx,
	conversationId: ConversationId,
	card: Readonly<Pick<Approval, "kind" | "host" | "method">>,
	runFirst?: number,
): Promise<boolean> {
	const doc = await tx.doc(DenialBreakerDoc, conversationId);
	const { keys } = denialScopesFor(card);
	if (runFirst === undefined) {
		// Non-parked denials happen after the turn ended (`live.run` is undefined): clear any stale `runFirst`
		// and parked scopes (`computer*`, `tool:*`) while keeping non-parked scopes until user message or allow.
		for (const key of Object.keys(doc.scopes)) {
			if (isParkedScope(key)) delete doc.scopes[key];
		}
		delete doc.runFirst;
		// Denying an expired/finished parked card while idle has no active run to guard and must not leave orphaned cross-run counts.
		if (keys.every(isParkedScope)) return false;
	} else {
		if (doc.runFirst !== runFirst) {
			for (const key of Object.keys(doc.scopes)) {
				if (isParkedScope(key)) delete doc.scopes[key];
			}
		}
		doc.runFirst = runFirst;
	}
	let trippedNow = false;
	for (const key of keys) {
		const next = (doc.scopes[key] ?? 0) + 1;
		doc.scopes[key] = next;
		if (next >= DENIAL_BREAKER_THRESHOLD) trippedNow = true;
	}
	return trippedNow;
}

/** Reset denial counts for `card`'s scopes after an explicit allow. */
export async function recordApprovalAllow(
	tx: Tx,
	conversationId: ConversationId,
	card: Readonly<Pick<Approval, "kind" | "host" | "method">>,
): Promise<void> {
	const doc = await tx.doc(DenialBreakerDoc, conversationId);
	const { keys } = denialScopesFor(card);
	for (const key of keys) {
		delete doc.scopes[key];
	}
}

/** Clear all denial counters (called when the user sends a new message). */
export async function resetDenialBreaker(tx: Tx, conversationId: ConversationId): Promise<void> {
	const doc = await tx.doc(DenialBreakerDoc, conversationId);
	if (Object.keys(doc.scopes).length === 0 && doc.runFirst === undefined) return;
	doc.scopes = {};
	delete doc.runFirst;
}

/** Check whether any of `scopeKeys` has tripped the denial circuit breaker in the current run. */
export async function checkDenialBreaker(
	read: DocumentReader,
	conversationId: ConversationId,
	scopeKeys: readonly string[],
	currentRunFirst?: number,
): Promise<{ tripped: false } | { tripped: true; scope: string; label: string; count: number }> {
	const state = await read.snapshot(DenialBreakerDoc, conversationId, ctx);
	if (!state) return { tripped: false };
	let runFirst = currentRunFirst;
	if (runFirst === undefined) {
		const live = await read.snapshot(LiveDoc, conversationId, ctx);
		if (live?.run?.first !== undefined) runFirst = Number(live.run.first);
	}
	// Parked scopes auto-reset when `state.runFirst` is absent or mismatches `runFirst`; non-parked scopes carry over until the next user message or explicit allow.
	const parkedStale =
		state.runFirst === undefined || (runFirst !== undefined && state.runFirst !== runFirst);
	for (const key of scopeKeys) {
		if (parkedStale && isParkedScope(key)) continue;
		const count = state.scopes[key] ?? 0;
		if (count >= DENIAL_BREAKER_THRESHOLD) {
			return { tripped: true, scope: key, label: key, count };
		}
	}
	return { tripped: false };
}

/** Plain-language block message returned by a gate when the denial circuit breaker is tripped. */
export function denialBreakerBlockText(label: string, count: number): string {
	return (
		`Stopped: approval for ${label} was denied ${count} times in a row. ` +
		"Do not retry this action or probe workarounds; wait for the user's next instruction."
	);
}
