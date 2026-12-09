// Polled bot library file list and optimistic pin toggles while the Library tab is active.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, UnauthorizedError } from "./api.ts";
import { type LibraryList, parseLibrary, watchLibrary } from "./library.ts";
import { createLibraryPins, type LibraryPins } from "./library-pins.ts";

/** What the Library tab knows: the list on screen (the last confirmed one with the pin toggles still in flight), whether the last ask failed, and why the last toggle was refused. */
export type LibraryState = {
	list: LibraryList | undefined;
	failed: boolean;
	error?: string | undefined;
};

/** The bot's library while its tab is open: asked at once, then every 10 s while the tab is visible; stops when the tab or the pane goes (or another bot opens). */
export function useLibrary(
	slug: string,
	active: boolean,
	onUnauthorized: () => void,
): {
	state: LibraryState;
	togglePin: (path: string, pinned: boolean) => void;
	refresh: () => void;
} {
	const [state, setState] = useState<LibraryState>({ list: undefined, failed: false });
	const unauthorized = useRef(onUnauthorized);
	unauthorized.current = onUnauthorized;
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	// The pins (an optimistic toggle, its reply, the poll's reconciliation) live in library-pins.ts; the React part only
	// mirrors what it says. One per bot and tab session: the effect's cleanup drops it with the poll.
	const pins = useRef<{ slug: string; pins: LibraryPins } | undefined>(undefined);
	if (pins.current === undefined || pins.current.slug !== slug)
		pins.current = {
			slug,
			pins: createLibraryPins({
				save: (path, pinned) => api.setPin(slug, path, pinned),
				onChange: setState,
				onUnauthorized: () => unauthorized.current(),
			}),
		};
	const store = pins.current.pins;
	useEffect(() => {
		if (!active) return;
		return watchLibrary({
			fetchList: () => api.library(slug),
			onList: store.list,
			onUnauthorized: () => unauthorized.current(),
			visible: () => document.visibilityState === "visible",
			onVisibility: (listener) => {
				document.addEventListener("visibilitychange", listener);
				return () => document.removeEventListener("visibilitychange", listener);
			},
			every: (tick, ms) => {
				const id = window.setInterval(tick, ms);
				return () => window.clearInterval(id);
			},
		});
	}, [slug, active, store]);
	const refresh = useCallback(() => {
		if (!active) return;
		void api.library(slug).then(
			(reply) => {
				if (alive.current && pins.current?.pins === store) store.list(parseLibrary(reply));
			},
			(cause: unknown) => {
				if (!alive.current || pins.current?.pins !== store) return;
				if (cause instanceof UnauthorizedError) unauthorized.current();
				else store.list(undefined);
			},
		);
	}, [slug, active, store]);
	return { state, togglePin: store.toggle, refresh };
}
