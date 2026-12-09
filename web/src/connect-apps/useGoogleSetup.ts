// Google setup state for one open Connect apps dialog (docs/google-design.md §5, M10 Google slice C): the owner's client as
// `GET /api/connectors/google-client` answers it, the one setup check behind Test connection, and the three calls that change
// them. One hook, so the setup page and the four app pages read the same answers — an app's "last worked" is the check's own
// app step (`workedAt`), never a second copy.
//
// Nothing is asked until the dialog is on the Google setup screen or one of the four Google app pages (`active`): opening
// the dialog to the list, Manage, Search, a custom server, or a non-Google app sends no Google request at all.
// `visit` bumps every time the setup page is entered, so its steps are read from the server on each visit — a client saved
// or a sign-in made in another tab is what the page shows then, never the state of an earlier visit.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type GoogleClientInfo, type GoogleSetupCheck, UnauthorizedError } from "../api.ts";
import { failureText } from "../connectors.ts";
import type { GoogleSaveBody } from "./GoogleSetup.tsx";

export type GoogleSetupState = {
	/** `GET /api/connectors/google-client`; undefined until the first answer. */
	client?: GoogleClientInfo;
	/** `POST …/google-client/check`; undefined until the first answer. */
	check?: GoogleSetupCheck;
	/** The check request itself failed (pi-bot unreachable): the reason, in the app's own words. */
	error?: string;
	checking: boolean;
	saving: boolean;
	/** The server's refusal of the last save, in its own words (`google-client-api.ts`: a bad file, a missing address). */
	problem?: string;
	/** A save landed (the live region says "Saved" with the last 4 characters). */
	justSaved: boolean;
	/** The client and the four grants were removed (the live region says what that disconnected). */
	justRemoved: boolean;
	save: (body: GoogleSaveBody) => Promise<void>;
	remove: () => Promise<void>;
	test: () => Promise<void>;
	/** Ask both questions again: a visit to the setup page reads the state as it is NOW, not as it was at the open. */
	refresh: () => Promise<void>;
};

/** Ask, and keep the answers, for one dialog. `onChanged` runs after a change so the caller re-reads the app list. */
export function useGoogleSetup(
	active: boolean,
	/** Which visit to the setup page this is (0 before the first): a new one asks the two questions again. */
	visit: number,
	onUnauthorized: () => void,
	onChanged: () => Promise<void>,
): GoogleSetupState {
	const [client, setClient] = useState<GoogleClientInfo | undefined>();
	const [check, setCheck] = useState<GoogleSetupCheck | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [checking, setChecking] = useState(false);
	const [saving, setSaving] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	const [justSaved, setJustSaved] = useState(false);
	const [justRemoved, setJustRemoved] = useState(false);
	// One request at a time each: a second press must not start a second save (the file read is async) or a second check.
	const savingNow = useRef(false);
	const checkingNow = useRef(false);
	const askedFor = useRef(-1);

	const test = useCallback(async (): Promise<void> => {
		if (checkingNow.current) return;
		checkingNow.current = true;
		setChecking(true);
		setError(undefined);
		try {
			setCheck(await api.googleSetupCheck());
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(failureText(cause).message);
		} finally {
			checkingNow.current = false;
			setChecking(false);
		}
	}, [onUnauthorized]);

	/** Both questions in one go: the client, then the check (which is also the page's pre-check). */
	const refresh = useCallback(async (): Promise<void> => {
		try {
			setClient(await api.googleClient());
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(failureText(cause).message);
		}
		await test();
	}, [onUnauthorized, test]);

	// The read: the client and the check together, so the page never draws a half-filled guide. Both answers are facts of
	// this install (the check opens no connection), and `askedFor` keeps a re-render from asking twice for one visit.
	useEffect(() => {
		if (!active || askedFor.current === visit) return;
		askedFor.current = visit;
		void refresh();
	}, [active, visit, refresh]);

	const save = useCallback(
		async (body: GoogleSaveBody): Promise<void> => {
			if (savingNow.current) return;
			savingNow.current = true;
			setSaving(true);
			setProblem(undefined);
			setJustSaved(false);
			setJustRemoved(false);
			try {
				setClient(await api.saveGoogleClient(body));
				setJustSaved(true);
				await onChanged();
				await test();
			} catch (cause) {
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setProblem(failureText(cause).message);
				throw cause;
			} finally {
				savingNow.current = false;
				setSaving(false);
			}
		},
		[onUnauthorized, onChanged, test],
	);

	const remove = useCallback(async (): Promise<void> => {
		if (savingNow.current) return;
		savingNow.current = true;
		setSaving(true);
		setProblem(undefined);
		setJustSaved(false);
		setJustRemoved(false);
		try {
			setClient(await api.clearGoogleClient());
			// Only after the server answered: a refused removal says so, and is not announced as done.
			setJustRemoved(true);
			await onChanged();
			await test();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			throw cause;
		} finally {
			savingNow.current = false;
			setSaving(false);
		}
	}, [onUnauthorized, onChanged, test]);

	return {
		...(client === undefined ? {} : { client }),
		...(check === undefined ? {} : { check }),
		...(error === undefined ? {} : { error }),
		checking,
		saving,
		...(problem === undefined ? {} : { problem }),
		justSaved,
		justRemoved,
		save,
		remove,
		test,
		refresh,
	};
}
