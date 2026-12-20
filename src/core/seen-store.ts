// The owner's "seen" markers (M7b1, docs/m7-design.md N1): per target (bot slug or room id) the newest conversation log
// entry id the owner has looked at, from any device. Backed by `<stateDir>/notify.sqlite` (0600, WAL), with one-time
// import of legacy `seen.json`. A marker only moves forward.
import { type NotifyDb, openNotifyDb } from "./notify-db.ts";

export type SeenStore = {
	/** The newest entry id seen in `target`, or undefined. */
	get(target: string): number | undefined;
	/** Raise the marker to `entryId`; true when it moved. A lower or equal id changes and writes nothing. */
	advance(target: string, entryId: number): boolean;
	/** Forget a target (its bot or room is gone). */
	drop(target: string): void;
	/** Subscribe to live marker advances and drops (non-persisted); returns an unsubscribe function. */
	subscribe(listener: (target: string, entryId: number | undefined) => void): () => void;
	/** Close the underlying SQLite handle if owned by this store. */
	close?(): void;
};

/** Open the store over `<stateDir>/notify.sqlite` (or a shared `NotifyDb`); a missing or garbled legacy file is empty. */
export function openSeenStore(
	stateDir: string,
	sharedDb?: NotifyDb,
	now: () => number = Date.now,
): SeenStore {
	const ownsDb = sharedDb === undefined;
	const db = sharedDb ?? openNotifyDb(stateDir, now);
	const marks = db.loadSeen();
	const listeners = new Set<(target: string, entryId: number | undefined) => void>();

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
			db.setSeen(target, entryId, now());
			notify(target, entryId);
			return true;
		},
		drop(target) {
			if (marks.delete(target)) {
				db.deleteSeen(target);
				notify(target, undefined);
			}
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		close() {
			if (ownsDb) db.close();
		},
	};
}
