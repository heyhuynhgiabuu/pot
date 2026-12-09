// The Google setup page's own logic (docs/google-design.md §3 D2/D5/D6, §4 "What the owner does once", §5, M10 Google
// slice C): pure, so a node test needs no DOM — Google's quick-setup link, the four sign-in addresses this install must give
// Google, the state of the one form, and the file Google's "client created" dialog downloads.
//
// Nothing here reads the network, `window` or storage: the page hands in the address it was served from and the two answers
// (`GET /api/connectors/google-client`, `POST …/check`), so every rule below can be pinned by a test. Not one sentence in
// this file comes from Google or from a request body: §5's rule is that the owner reads pi-bot's own words.
//
// The one place Google's text could have been copied is the "Some requested APIs could not be auto-enabled" warning (§4 step
// 1): the design gives the two `flows/enableapi` links only in prose, with no exact URL (§4, §8), and a made-up console link
// would send the owner to a page pi-bot cannot vouch for — so the guide says to turn the service on from Google's own page,
// and the setup check's `Turn on <app> in Google` step (Google's `activationUrl`, §5) is the one real link.

import { GOOGLE_VAULT_UNREADABLE_TEXT } from "../../src/shared/google-errors.ts";
import type {
	ConnectorStatusInfo,
	GoogleClientInfo,
	GoogleSetupCheck,
	GoogleSetupStep,
} from "./api.ts";
import { OAUTH_CALLBACK_PREFIX } from "./oauth-callback.ts";
import { whenWords } from "./permission-words.ts";

/**
 * Google's own quick-setup link for a web agent client (§4 step 1, §8, read 2026-12-01): it creates the Personal-mode
 * project, enables the core Workspace APIs and the MCP services, and makes the OAuth client with `isAgent=true`. Opened in a
 * new tab (`rel="noopener noreferrer"`): Google's page is not this app and never sees it.
 */
export const GOOGLE_SETUP_URL =
	"https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true";

/** The note beside Google's own page that the design asks the guide to repeat (§4 step 2, §9: the spike's box was ticked). */
export const GOOGLE_AGENT_TICK =
	"On Google's page, check that “Use this client for an AI-powered agent” is ticked.";

/** D2: name Personal mode and warn that the older "External / Testing" recipe expires after 7 days. */
export const GOOGLE_PERSONAL_MODE_HINT =
	"Open Google setup uses Personal mode. The older “External / Testing” recipe signs you out after 7 days.";

/** What the owner must know about the secret Google shows once (§4 step 3, §9: a screenshot showed it in clear). */
export const GOOGLE_SECRET_WARNING =
	"Cover the secret before you take a screenshot. Google shows it only once: if it leaks or gets lost, make a new client.";

/** What a Copy button says when it worked, and what it says when the browser has no clipboard (or refused): the address
 * itself stays selectable, so the fallback is a way out, not a failure. */
export const GOOGLE_COPIED = "Copied";
export const GOOGLE_COPY_FALLBACK = "Select it and copy it.";

/**
 * The four Google apps of the catalog (docs/google-design.md D1/D3): the ones that share the owner's client, so the ones a
 * page says "Set up Google first" about, the setup page lists sign-in addresses for, and removing the client disconnects.
 */
export const GOOGLE_APP_IDS: readonly string[] = [
	"gmail",
	"google-calendar",
	"google-drive",
	"google-sheets",
];

/** Whether a catalog app is one of the four Google apps (and so uses the owner's one client). */
export function isGoogleApp(id: string): boolean {
	return GOOGLE_APP_IDS.includes(id);
}

/** Whether a dialog view needs the owner's Google client and check state (`GET /google-client`, `POST …/check`). */
export function isGoogleSetupScreen(at: string, appId: string | undefined): boolean {
	return at === "google" || (at === "app" && appId !== undefined && isGoogleApp(appId));
}

/** The Sheets page suggests Google Drive too (§9: Sheets' read tools need a spreadsheet id, and Drive finds one). */
function isSheets(id: string): boolean {
	return id === "google-sheets";
}

/**
 * The four sign-in addresses, in the check's own order: one per Google app, built from the address pi-bot is served from.
 */
export type GoogleRedirect = { app: string; label: string; address: string };

/**
 * The redirect URIs the owner adds in Google (§4 step 2, D5): one per Google app, from the check's app steps (so the list is
 * the server's own four, never a second copy of the catalog) and the address the page was served from — the same origin the
 * server builds its list from, because the UI and the API are one origin.
 */
export function googleRedirects(
	check: GoogleSetupCheck | undefined,
	origin: string,
): GoogleRedirect[] {
	if (check === undefined) return [];
	return check.steps.flatMap((step) => {
		// `app-<id>` is the registry name the server reports (`presetServerName`); only an app step carries one.
		const id = step.id === "app" && step.app?.startsWith("app-") ? step.app.slice(4) : undefined;
		if (id === undefined) return [];
		return [{ app: id, label: step.title, address: `${origin}${OAUTH_CALLBACK_PREFIX}${id}` }];
	});
}

/** The check's step for one catalog app id (`gmail`), or `undefined` when the check has not answered about it. */
export function googleAppStep(
	check: GoogleSetupCheck | undefined,
	appId: string,
): GoogleSetupStep | undefined {
	return check?.steps.find((step) => step.id === "app" && step.app === `app-${appId}`);
}

/** The check's own step by kind (the address or the client), for the guide's step ticks. */
export function googleStep(
	check: GoogleSetupCheck | undefined,
	id: "address" | "client",
): GoogleSetupStep | undefined {
	return check?.steps.find((step) => step.id === id);
}

/**
 * "Last worked" for one app page (§5: each Google app shows when it last worked), from the check's own app step — never
 * stored, never a second copy. `undefined` when the app never worked or the check has not answered about it.
 */
export function lastWorkedText(step: GoogleSetupStep | undefined, now: number): string | undefined {
	if (step?.ok !== true) return undefined;
	if (step.workedAt === undefined) return undefined;
	if (step.workedAt === null)
		return "Last worked earlier. Pot restarted since, so the exact time is gone.";
	// "Just now" is a sentence of its own; inside this one it is a time ("Last worked just now.").
	const words = whenWords(step.workedAt, now);
	return `Last worked ${words === "Just now" ? "just now" : words}.`;
}

/**
 * Whether the guide may start: §4 step 0 says the guide STOPS when pi-bot's own address fails the pre-check, and says why in
 * the server's sentence. Not answered yet (no check) is not a pass.
 */
export function googleAddressOk(check: GoogleSetupCheck | undefined): boolean {
	return googleStep(check, "address")?.ok === true;
}

/** The client as the page shows it after a save: "Saved", and the secret's last 4 characters only (D6). */
export function savedClientText(client: GoogleClientInfo | undefined): string | undefined {
	if (client?.state !== "present") return undefined;
	return `Saved · client ID ${client.clientId} · secret ends ${client.secretLast4}`;
}

/** What the live region says once the client and the four apps' grants are gone (§4–§5, D3: the four share the one client). */
export const GOOGLE_REMOVED_TEXT =
	"Google setup removed. Gmail, Google Calendar, Google Drive and Google Sheets are disconnected. Sign in to them again after you set Google up.";

/**
 * The plain question before "Remove Google setup", in the same pattern as every other removal in this dialog — and it names
 * the four apps, because they share the one client (§4–§5, D3): removing it signs all of them out.
 */
export const GOOGLE_REMOVE_QUESTION =
	"Remove Google setup? Gmail, Google Calendar, Google Drive and Google Sheets are disconnected, and their sign-ins stop working until you set Google up again.";

/** The fields the form holds. The secret is only ever in `clientSecret` until it is handed over (see `googleFormSubmit`). */
export type GoogleFormState = {
	clientId: string;
	clientSecret: string;
	busy: boolean;
};

export const GOOGLE_FORM_START: GoogleFormState = { clientId: "", clientSecret: "", busy: false };

export type GoogleFormAction =
	| { type: "clientId"; value: string }
	| { type: "clientSecret"; value: string }
	| { type: "save" }
	| { type: "done" }
	| { type: "failed" };

/**
 * The form's one reducer. `save` empties the secret at the press, so it is in this state only until the request has it, and
 * no later render (a spinner, a refusal) can bring it back; `done` forgets both fields because the server now answers with
 * the id and the last 4 characters.
 */
export function googleFormReducer(
	state: GoogleFormState,
	action: GoogleFormAction,
): GoogleFormState {
	switch (action.type) {
		case "clientId":
			return { ...state, clientId: action.value };
		case "clientSecret":
			return { ...state, clientSecret: action.value };
		case "save":
			return { clientId: state.clientId, clientSecret: "", busy: true };
		case "done":
			return { ...GOOGLE_FORM_START };
		case "failed":
			return { ...state, busy: false };
	}
}

/**
 * What the form's submit sends: the two values, only when both are filled in and nothing is in flight, plus the state the
 * next render draws. `next` never holds the secret — the test that says so is the test that the value cannot survive in this
 * component's state.
 */
export function googleFormSubmit(state: GoogleFormState): {
	send?: { clientId: string; clientSecret: string };
	next: GoogleFormState;
} {
	if (state.busy || state.clientId.trim() === "" || state.clientSecret.trim() === "")
		return { next: state };
	return {
		send: { clientId: state.clientId.trim(), clientSecret: state.clientSecret.trim() },
		next: googleFormReducer(state, { type: "save" }),
	};
}

/** What the owner reads when the dropped file is not JSON at all (Google's own file always is: §8). */
export const GOOGLE_FILE_UNREADABLE =
	"That file isn't the JSON file Google's Download JSON button gives.";

/** What the owner reads when the dropped JSON file has neither a `web` nor `installed` client key. */
export const GOOGLE_FILE_NOT_CLIENT =
	"This isn't a Google client file. Download it again from Google, or type the two values.";

/** A file bigger than this is not Google's client file, and reading it would only waste the owner's time. */
export const MAX_GOOGLE_FILE_CHARS = 64_000;

export type GoogleFileBody = { web: unknown } | { installed: unknown };

/**
 * The body a dropped file becomes: the parsed JSON as Google wrote it (`{"web": {…}}` or `{"installed": {…}}`, §5/§8),
 * so the SERVER judges its shape, its `client_id`/`client_secret`, and its `redirect_uris` against the four this install
 * needs, each refusal in its own words. A JSON object with neither `web` nor `installed` (such as `{}`) is stopped here
 * because `PUT` accepts either fields or a file and cannot tell `{}` from an empty fields body.
 */
export function googleFileBody(
	text: string,
): { ok: true; body: GoogleFileBody } | { ok: false; message: string } {
	if (text.length > MAX_GOOGLE_FILE_CHARS) return { ok: false, message: GOOGLE_FILE_UNREADABLE };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, message: GOOGLE_FILE_UNREADABLE };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		return { ok: false, message: GOOGLE_FILE_UNREADABLE };
	const body = parsed as { web?: unknown; installed?: unknown };
	if (body.web === undefined && body.installed === undefined)
		return { ok: false, message: GOOGLE_FILE_NOT_CLIENT };
	return { ok: true, body: body as GoogleFileBody };
}

/** The server's check sentence for an unreadable vault (or `google-setup.ts`'s fixed wording before the check lands). */
export function googleVaultErrorText(check: GoogleSetupCheck | undefined, appId?: string): string {
	const step = appId === undefined ? undefined : googleAppStep(check, appId);
	return step?.fix ?? googleStep(check, "client")?.fix ?? GOOGLE_VAULT_UNREADABLE_TEXT;
}

/**
 * What one Google app's page shows beyond the catalog (§4–§5, §9): "last worked", "Set up Google first" while no client is
 * saved, the vault-error sentence when the vault could not be read, the way out of a service Google turned off, and the
 * Sheets→Drive hint. Undefined for the other apps.
 */
export function appGoogleView(
	presetId: string,
	client: GoogleClientInfo | undefined,
	check: GoogleSetupCheck | undefined,
	statuses: Record<string, readonly ConnectorStatusInfo[]>,
	now: number,
):
	| {
			needsSetup: boolean;
			vaultError?: string;
			lastWorked?: string;
			activation?: { text: string; url: string };
			suggestDrive: boolean;
	  }
	| undefined {
	if (!isGoogleApp(presetId)) return undefined;
	const step = googleAppStep(check, presetId);
	const worked = lastWorkedText(step, now);
	const disabled = googleDisabledApp(presetId, statuses);
	const vaultError = client?.state === "error" ? googleVaultErrorText(check, presetId) : undefined;
	return {
		// Only a confirmed missing client asks to set up Google first; `undefined` and `error` never do.
		needsSetup: client?.state === "missing",
		...(vaultError === undefined ? {} : { vaultError }),
		...(worked === undefined ? {} : { lastWorked: worked }),
		...(disabled === undefined ? {} : { activation: disabled }),
		suggestDrive: isSheets(presetId),
	};
}

/** Copy `text`; false when the browser has no clipboard or refused (an insecure page, a denied permission). */
export async function copyGoogleText(
	clipboard: { writeText?(data: string): Promise<void> } | undefined,
	text: string,
): Promise<boolean> {
	if (!clipboard?.writeText) return false;
	try {
		await clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * The one thing a page may show from an app's state when Google turned a service off (§5): Google's own `activationUrl` —
 * https on a Google host only — and the words the status carries. The server already dropped anything else
 * (`google-errors.ts`, `connectors.ts` `withoutLeakyUrl`), and a link from a refused call's body is worth checking twice.
 */
export function googleDisabledApp(
	appId: string,
	statuses: Record<string, readonly ConnectorStatusInfo[]>,
): { text: string; url: string } | undefined {
	const server = `app-${appId}`;
	for (const status of Object.values(statuses).flat()) {
		if (status.server !== server || status.activationUrl === undefined) continue;
		let url: URL;
		try {
			url = new URL(status.activationUrl);
		} catch {
			continue;
		}
		if (url.protocol !== "https:" || url.username !== "" || url.password !== "") continue;
		const host = url.hostname.toLowerCase();
		if (!["google.com", "googleapis.com"].some((one) => host === one || host.endsWith(`.${one}`)))
			continue;
		const text = status.detail?.startsWith("Turn on ") === true ? status.detail : undefined;
		if (text === undefined) continue;
		return { text, url: status.activationUrl };
	}
	return undefined;
}
