// Resolve chat routine entries against the current owner decision and time zone.
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import { getOwnerTimezone, readRoutine } from "../core/routine-store.ts";
import { describeMoment } from "../core/schedule.ts";
import type { EntryDto } from "./dto.ts";

/** Only current missed runs offer actions. Suggestion dates use the owner's time zone. */
export async function withRoutineDetails(
	read: DocumentReader,
	conversation: ConversationId,
	entries: readonly EntryDto[],
): Promise<EntryDto[]> {
	const timezone = entries.some(
		(entry) => entry.kind === "routine-missed" || entry.kind === "routine-suggestion",
	)
		? await getOwnerTimezone(read)
		: undefined;
	const pending = new Map<string, number | undefined>();
	for (const entry of entries)
		if (entry.kind === "routine-missed" && !pending.has(entry.routineId))
			pending.set(
				entry.routineId,
				(await readRoutine(read, conversation, entry.routineId))?.missed?.at,
			);
	return entries.map((entry) => {
		if (entry.kind === "routine-missed")
			return { ...entry, timezone, pending: pending.get(entry.routineId) === entry.at };
		if (entry.kind === "routine-suggestion" && timezone)
			return {
				...entry,
				runs: entry.runs.map((run) => ({ ...run, atText: describeMoment(run.at, timezone) })),
			};
		return entry;
	});
}
