// App Badging API wrapper: updates or clears the installed OS app badge safely when supported.
import { notifyHostBadge } from "./host-bridge.ts";

/** Minimal navigator subset for the App Badging API. */
export type BadgeNavigator = {
	setAppBadge?: (contents?: number) => Promise<void>;
	clearAppBadge?: () => Promise<void>;
};

/** Sync the OS app badge to `count` (> 0 sets, 0 clears); swallows unsupported globals and rejected promises. */
export function syncAppBadge(
	count: number,
	nav: BadgeNavigator | undefined = typeof navigator !== "undefined"
		? (navigator as BadgeNavigator)
		: undefined,
): void {
	const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
	notifyHostBadge(safe);
	try {
		if (safe > 0) {
			if (typeof nav?.setAppBadge === "function") {
				void Promise.resolve(nav.setAppBadge(safe)).catch(() => {});
			}
		} else if (typeof nav?.clearAppBadge === "function") {
			void Promise.resolve(nav.clearAppBadge()).catch(() => {});
		}
	} catch {
		// Badging errors are non-fatal.
	}
}
