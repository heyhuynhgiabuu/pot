// The owner's "seen" markers (M7b1, docs/m7-design.md N1): per target (bot slug or room id) the newest conversation log
// entry id the owner has looked at, from any device. One small JSON file `<stateDir>/seen.json` (0600, written to a
// temp file and renamed, like credentials.ts), not a session doc: it changes on every chat view and needs no history.
// A marker only moves forward.
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type SeenStore = {
	/** The newest entry id seen in `target`, or undefined. */
	get(target: string): number | undefined;
	/** Raise the marker to `entryId`; true when it moved. A lower or equal id changes and writes nothing. */
	advance(target: string, entryId: number): boolean;
	/** Forget a target (its bot or room is gone). */
	drop(target: string): void;
	/** Subscribe to live marker advances and drops (non-persisted); returns an unsubscribe function. */
	subscribe(listener: (target: string, entryId: number | undefined) => void): () => void;
};

/** Open the store over `<stateDir>/seen.json`; a missing or garbled file is an empty store. */
export function openSeenStore(stateDir: string): SeenStore {
	const file = path.join(stateDir, "seen.json");
	const marks = new Map<string, number>();
	const listeners = new Set<(target: string, entryId: number | undefined) => void>();
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const [target, id] of Object.entries(value))
				if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) marks.set(target, id);
		}
	} catch {
		// first start, or a damaged file: nothing was seen yet
	}

	const save = (): void => {
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(Object.fromEntries(marks))}\n`, { mode: 0o600 });
		renameSync(temp, file);
		chmodSync(file, 0o600);
	};

	const notify = (target: string, entryId: number | undefined): void => {
		for (const listener of [...listeners]) {
			try {
				listener(target, entryId);
			} catch {
				// Listener failures never break seen-store persistence or callers.
			}
		}
	};

	return {
		get: (target) => marks.get(target),
		advance(target, entryId) {
			if (entryId <= (marks.get(target) ?? 0)) return false;
			marks.set(target, entryId);
			save();
			notify(target, entryId);
			return true;
		},
		drop(target) {
			if (marks.delete(target)) {
				save();
				notify(target, undefined);
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
