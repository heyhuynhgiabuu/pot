// Snoozed "Needs you" items (issue 31, Needs you v2): the owner's per-item snooze, durable server-side so it survives a
// reload and a restart, session-scoped like permissions-store.ts. A snooze NEVER decides, expires or extends a card —
// it only hides the row until `until` (epoch ms; null = until the owner unsnoozes). Session scope:
// pi-durable dist/documents.d.ts:9-11.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DocumentReader, Harness } from "@earendil-works/pi-durable";
import { defineDoc } from "@earendil-works/pi-durable";

const ctx = BACKGROUND_CONTEXT;

/** One snoozed inbox item: `key` is the inbox row key (`approval:<bot>:<conversation>:<id>` / `job:<bot>:<id>`). */
export type SnoozeEntry = {
	key: string;
	/** Epoch ms when the item returns to the pending list; null = until the owner unsnoozes it. */
	until: number | null;
	/** Epoch ms of the snooze (the oldest are dropped first when the list is full). */
	at: number;
};

/** Every snooze of the install, one list (a session singleton doc: a family cannot be listed). */
export type Snoozes = { entries: SnoozeEntry[] };

/** The install-wide snooze list as a session-scoped durable doc (issue 31): one checkpoint per 16 changes. */
export const SnoozesDoc = defineDoc<Snoozes>({
	kind: "pibot.snoozes",
	scope: "session",
	version: 1,
	initial: () => ({ entries: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** At most this many snoozes are kept; the oldest are dropped first. */
export const SNOOZE_MAX = 200;

/** All snoozes, oldest first. */
export async function readSnoozes(reader: DocumentReader): Promise<readonly SnoozeEntry[]> {
	return [...((await reader.snapshot(SnoozesDoc, ctx))?.entries ?? [])];
}

/** Set (or replace) one item's snooze; `until` null snoozes until the owner unsnoozes. */
export async function setSnooze(
	harness: Harness,
	key: string,
	until: number | null,
	now: number,
): Promise<void> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(SnoozesDoc);
		const rest = doc.entries.filter((entry) => entry.key !== key);
		rest.push({ key, until, at: now });
		rest.sort((a, b) => a.at - b.at);
		doc.entries = rest.slice(-SNOOZE_MAX);
	}, ctx);
}

/** Remove one item's snooze (unsnooze); a missing one is harmless. */
export async function clearSnooze(harness: Harness, key: string): Promise<void> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(SnoozesDoc);
		const next = doc.entries.filter((entry) => entry.key !== key);
		if (next.length !== doc.entries.length) doc.entries = next;
	}, ctx);
}
