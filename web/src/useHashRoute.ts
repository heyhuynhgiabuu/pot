// Address bar hash routing (#/settings/…, #/inbox, #/usage) synced with browser history.
import { useCallback, useEffect, useState } from "react";
import { formatPlace, type Place, parsePlace, type SettingsPlace, samePlace } from "./settings.ts";

/** The place the address bar names (the chat when there is no window: a server-side render). */
function placeNow(): Place {
	return typeof window === "undefined" ? { page: "chat" } : parsePlace(window.location.hash);
}

export interface HashRoute {
	place: Place;
	navigate: (next: Place, options?: { replace?: boolean }) => void;
	openSettings: (slug?: string) => void;
	leaveSettings: () => void;
	replaceSettings: (next: SettingsPlace) => void;
	openChat: () => void;
}

/** Sync the active place with `window.location.hash` and browser history (`hashchange` / `popstate`). */
export function useHashRoute(): HashRoute {
	const [place, setPlace] = useState<Place>(placeNow);

	// Where the user is lives in the address bar (#/settings/…): a link, reload and the browser's Back all work.
	useEffect(() => {
		const sync = (): void =>
			setPlace((previous) => {
				const next = parsePlace(window.location.hash);
				return samePlace(previous, next) ? previous : next;
			});
		window.addEventListener("hashchange", sync);
		window.addEventListener("popstate", sync);
		return () => {
			window.removeEventListener("hashchange", sync);
			window.removeEventListener("popstate", sync);
		};
	}, []);

	const navigate = useCallback((next: Place, options?: { replace?: boolean }) => {
		const hash = formatPlace(next);
		const url = hash === "" ? window.location.pathname + window.location.search : hash;
		if (options?.replace) window.history.replaceState(null, "", url);
		else if (hash !== window.location.hash) window.history.pushState(null, "", url);
		setPlace((previous) => (samePlace(previous, next) ? previous : next));
	}, []);

	const openSettings = useCallback(
		(slug?: string) => navigate(slug === undefined ? { page: "general" } : { page: "bot", slug }),
		[navigate],
	);
	const leaveSettings = useCallback(() => navigate({ page: "chat" }), [navigate]);
	const replaceSettings = useCallback(
		(next: SettingsPlace) => navigate(next, { replace: true }),
		[navigate],
	);
	const openChat = useCallback(
		() => setPlace((previous) => (previous.page === "chat" ? previous : { page: "chat" })),
		[],
	);

	return {
		place,
		navigate,
		openSettings,
		leaveSettings,
		replaceSettings,
		openChat,
	};
}
