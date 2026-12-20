// Pending push deadlines, notified dedupe keys, and reply cooldowns (M7b1): backed by `<stateDir>/notify.sqlite`.
import { type NotifyDb, openNotifyDb } from "./notify-db.ts";
import type { PendingNotifyStore } from "./notify-policy.ts";

/** Open the durable notification state store for one installation (backed by `<stateDir>/notify.sqlite`). */
export function openNotifyStore(stateDir: string, sharedDb?: NotifyDb): PendingNotifyStore {
	const ownsDb = sharedDb === undefined;
	const db = sharedDb ?? openNotifyDb(stateDir);
	return {
		load: () => db.loadPending(),
		save: (rows) => db.replacePending(rows),
		hasNotified: (key) => db.hasNotified(key),
		markNotified: (key, target, now, maxKept) => db.markNotified(key, target, now, maxKept),
		getReplyCooldown: (target) => db.getReplyCooldown(target),
		setReplyCooldown: (target, at, seen) => db.setReplyCooldown(target, at, seen),
		forgetTarget: (target) => db.forgetTargetState(target),
		close: () => {
			if (ownsDb) db.close();
		},
	};
}
