// Service worker messaging bridge: dismisses stale OS notifications and subscribes to push-received signals.
import type { PushKind } from "../../src/shared/program-status.ts";

async function postToWorker(message: unknown): Promise<void> {
	if (typeof navigator === "undefined" || !navigator.serviceWorker) return;
	try {
		const sw = navigator.serviceWorker.controller ?? (await navigator.serviceWorker.ready).active;
		sw?.postMessage(message);
	} catch {
		// Service worker may be absent or unavailable.
	}
}

/** Dismiss OS notifications for `target` (or only those matching `kind` when provided). */
export function dismissNotifications(target: string, kind?: PushKind): void {
	if (!target) return;
	void postToWorker({
		type: "pot-dismiss",
		target,
		...(kind !== undefined ? { kind } : {}),
	});
}

/** Dismiss every Pot OS notification (e.g. on sign-out or session expiry). */
export function dismissAllNotifications(): void {
	void postToWorker({ type: "pot-dismiss-all" });
}

/** Reconcile OS approval notifications against the currently pending `activeTargets`. */
export function reconcileApprovalNotifications(activeTargets: readonly string[]): void {
	void postToWorker({ type: "pot-reconcile-approvals", activeTargets });
}

/** Subscribe to `"pot-push-received"` messages from the service worker; returns an unsubscribe callback. */
export function onSwPushReceived(callback: () => void): () => void {
	if (typeof navigator === "undefined" || !navigator.serviceWorker) return () => {};
	const sw = navigator.serviceWorker;
	const onMessage = (event: MessageEvent): void => {
		const data = event.data as { type?: unknown } | null | undefined;
		if (data?.type === "pot-push-received") callback();
	};
	sw.addEventListener("message", onMessage);
	return () => sw.removeEventListener("message", onMessage);
}
