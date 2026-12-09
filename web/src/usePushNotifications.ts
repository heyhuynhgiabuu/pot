// Push notification status, service worker rotation renewal, and notification click routing.
import { useEffect, useRef, useState } from "react";
import { isPushChangedMessage, readPushStatus, renewPush } from "./notify-device.ts";
import { type OpenTarget, openTargetInHash, openTargetInMessage } from "./open-target.ts";
import type { PushStatus } from "./push.ts";

/** Read device push status once, renew rotated subscriptions, and route notification clicks to their chat. */
export function usePushNotifications(
	onChatPage: () => void,
	onOpenTarget: (target: OpenTarget) => void,
): [PushStatus | undefined, (next: PushStatus | undefined) => void] {
	// M7c: this device's own notifications state (read once, never a prompt) and the worker's rotation message. The bot
	// page's hint and Settings › General's row read the same value, so the two never disagree.
	const [pushStatus, setPushStatus] = useState<PushStatus | undefined>();
	const handlersRef = useRef({ onChatPage, onOpenTarget });
	handlersRef.current = { onChatPage, onOpenTarget };

	// M7b2: a notification opens a chat, by `#/open/<target>` (a new window) or a worker message (an open one). A target
	// that is not a known bot or chat is corrected by the next bots/rooms refresh (back to the primary bot).
	useEffect(() => {
		const fromHash = (): void => {
			const target = openTargetInHash(window.location.hash);
			if (!target) return;
			window.history.replaceState(null, "", window.location.pathname + window.location.search);
			handlersRef.current.onChatPage();
			handlersRef.current.onOpenTarget(target);
		};
		const fromMessage = (event: MessageEvent): void => {
			// The push service rotated this device's subscription (M7c): renew it silently when notifications were on here.
			if (isPushChangedMessage(event.data)) {
				void renewPush().then((next) => {
					if (next !== undefined) setPushStatus(next);
				});
				return;
			}
			const target = openTargetInMessage(event.data);
			if (!target) return;
			handlersRef.current.onChatPage();
			handlersRef.current.onOpenTarget(target);
		};
		fromHash();
		window.addEventListener("hashchange", fromHash);
		navigator.serviceWorker?.addEventListener("message", fromMessage);
		return () => {
			window.removeEventListener("hashchange", fromHash);
			navigator.serviceWorker?.removeEventListener("message", fromMessage);
		};
	}, []);

	useEffect(() => {
		let live = true;
		void readPushStatus().then((next) => {
			if (live) setPushStatus(next);
		});
		return () => {
			live = false;
		};
	}, []);

	return [pushStatus, setPushStatus];
}
