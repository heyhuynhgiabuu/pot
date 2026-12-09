// The Library tab's pin toggles (docs/info-pane-plan.md, slice 7b): a toggle shows at once (the pending mark is laid over
// the list the server last confirmed), the `PUT /api/bots/:slug/pins` reply is the bot's whole pin list and becomes the
// confirmed state, a refusal drops the pending mark — the last confirmed state comes back — and the 10 s poll settles a
// pending toggle whose answer it already agrees with. No React: the request is injected (same shape as avatar-changes.ts).
import { UnauthorizedError } from "./api.ts";
import {
	type LibraryList,
	type PinChange,
	settlePending,
	shownLibrary,
	withPins,
} from "./library.ts";

/** What the panel shows: the list on screen, whether the last ask failed, and why the last toggle was refused. */
export type PinsState = {
	list: LibraryList | undefined;
	failed: boolean;
	error: string | undefined;
};

export type LibraryPins = {
	/** The server's newest list (the poll's `onList`): `undefined` = the ask failed (the list stays, the quiet line shows). */
	list: (list: LibraryList | undefined) => void;
	/** Show `pinned` for `path` at once, then save it; a refusal goes back and says why. */
	toggle: (path: string, pinned: boolean) => void;
};

/**
 * The pin state of one bot's Library (the caller keeps it in a ref/state and re-renders on change via `onChange`).
 * `save` is the PUT (resolves with the bot's whole pin list).
 */
export function createLibraryPins(options: {
	save: (path: string, pinned: boolean) => Promise<{ pins: string[] }>;
	onChange: (state: PinsState) => void;
	onUnauthorized: () => void;
}): LibraryPins {
	let confirmed: LibraryList | undefined;
	let failed = false;
	let error: string | undefined;
	let pending: PinChange[] = [];
	const settle = (): void => {
		const list = shownLibrary(confirmed, pending);
		// The list keeps the server's order: the panel's Pinned group carries the pinned-first reading (slice 8).
		options.onChange({ list, failed, error });
	};
	return {
		list: (list) => {
			if (list === undefined) {
				failed = true;
			} else {
				failed = false;
				confirmed = list;
				// The poll reconciles: a toggle the server's newest list already agrees with is no longer in doubt.
				pending = settlePending(pending, list);
			}
			settle();
		},
		toggle: (path, pinned) => {
			const change: PinChange = { path, pinned };
			pending = [...pending.filter((one) => one.path !== path), change];
			error = undefined;
			settle();
			const drop = (): void => {
				pending = pending.filter((one) => one !== change);
			};
			options.save(path, pinned).then(
				({ pins }) => {
					if (confirmed) confirmed = withPins(confirmed, pins);
					drop();
					settle();
				},
				(cause: unknown) => {
					drop();
					if (cause instanceof UnauthorizedError) options.onUnauthorized();
					else error = cause instanceof Error ? cause.message : String(cause);
					settle();
				},
			);
		},
	};
}
