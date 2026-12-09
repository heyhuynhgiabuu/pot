// What Google's refusals mean, in plain words (docs/google-design.md §5 "Errors in plain words", M10 Google slice A): ONE
// table, tagged results, and not one word a server chose.
//
// Why a table rather than a message passthrough: a token endpoint's `error_description` and an API body are text Google
// wrote for developers. They can name an endpoint, a client or a body that was just sent (secrets included), and they
// reach a status, a log line and the owner's screen. So the input here is a CODE, a PHASE and (for an API call) the body
// pi-bot itself matched on; the output is one of the sentences §5 gives, or `unchanged` — the caller keeps the status it
// already had ("otherwise falls back to the app's existing status").
//
// The rows (§5, codes from developers.google.com/identity/… and …/oauth2/web-server, read 2026-12-01, §8):
//   access_denied            on the redirect back          → "You pressed Cancel on Google. Try again."
//   invalid_client           on the token endpoint          → "The Google client secret is wrong or was changed — set up Google again."
//   deleted_client           on the token endpoint          → "The Google client was deleted. Restore it in Google within 30 days, or set up Google again."
//   invalid_grant, refresh   on the token endpoint          → "Sign in to Google again"
//   403 SERVICE_DISABLED     on an API/MCP call, with an    → "Turn on <app> in Google"
//                            activationUrl
// redirect_uri_mismatch never reaches pi-bot (§5: it stays on Google's page), so it has no row here: the import check that
// prevents it is slice B.
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.

/** The design's words for a cancelled sign-in (§5). */
export const GOOGLE_CANCEL_TEXT = "You pressed Cancel on Google. Try again.";
/** The design's words for a wrong or changed client secret (§5). */
export const GOOGLE_INVALID_CLIENT_TEXT =
	"The Google client secret is wrong or was changed — set up Google again.";
/** The design's words for a deleted client (§5). */
export const GOOGLE_DELETED_CLIENT_TEXT =
	"The Google client was deleted. Restore it in Google within 30 days, or set up Google again.";
/** The design's words for a refresh with `invalid_grant` (§5): a dead sign-in, not a broken setup. */
export const GOOGLE_SIGN_IN_AGAIN_TEXT = "Sign in to Google again";
/** What a Google app says before the owner saved a client (D2/D6, §5: a Google app shows "Set up Google first"). */
export const GOOGLE_CLIENT_MISSING_TEXT = "Set up Google first: add your client ID and secret.";
/** What a vault that cannot be read means for the owner: the setup cannot be checked, which is not their mistake. */
export const GOOGLE_VAULT_UNREADABLE_TEXT =
	"Pi-bot could not read its vault. Try again, or restart pi-bot.";

/**
 * The hosts an `activationUrl` may name (§5): Google's own, and only over https. A console link for a Google Cloud project
 * is on `console.cloud.google.com` / `console.developers.google.com`, both under `google.com`.
 */
const ACTIVATION_HOSTS: readonly string[] = ["google.com", "googleapis.com"];

/** The design's words for a Google service that is off for the owner's project (§5), named by the app. */
export function googleTurnOnAppText(app: string): string {
	return `Turn on ${app} in Google`;
}

/**
 * One row of the table as a tagged result. `unchanged` is the fallback: nothing in §5 matches, so the caller's existing
 * status stands (and its own text, which is already free of server text).
 */
export type GoogleFailure =
	/** The owner pressed Cancel on Google's page: not a fault, a retry. */
	| { kind: "cancel"; message: string }
	/** The client itself is wrong, changed or gone: the owner redoes Google setup (never a sign-in). */
	| { kind: "setup"; code: "invalid_client" | "deleted_client"; message: string }
	/** The sign-in died (unused 6 months, a password change, the 100-token limit): sign in again, setup stays. */
	| { kind: "sign-in-again"; message: string }
	/** A Google service is not on for the owner's project: the owner turns it on at Google's own URL. */
	| { kind: "turn-on-app"; app: string; activationUrl: string; message: string }
	/** No row matches: keep the existing status. */
	| { kind: "unchanged" };

/** Where in the sign-in a code was refused: which row applies depends on it (`invalid_grant` on a refresh, §5). */
export type GoogleOAuthPhase = "authorize" | "exchange" | "refresh";

/**
 * The row for an OAuth error code Google sent back (§5). A code the table does not name, in any phase, is `unchanged`;
 * the code is compared exactly and never echoed.
 */
export function googleOAuthFailure(code: string, phase: GoogleOAuthPhase): GoogleFailure {
	if (code === "access_denied") return { kind: "cancel", message: GOOGLE_CANCEL_TEXT };
	if (code === "invalid_client")
		return { kind: "setup", code, message: GOOGLE_INVALID_CLIENT_TEXT };
	if (code === "deleted_client")
		return { kind: "setup", code, message: GOOGLE_DELETED_CLIENT_TEXT };
	// Only a REFRESH makes `invalid_grant` mean a dead sign-in: in the exchange it means a bad or replayed code, which is
	// a failed attempt, not a grant that needs the owner (§5 names the refresh row only).
	if (code === "invalid_grant" && phase === "refresh")
		return { kind: "sign-in-again", message: GOOGLE_SIGN_IN_AGAIN_TEXT };
	return { kind: "unchanged" };
}

/**
 * The row for a refused API or MCP call (§5): a 403 whose body says `SERVICE_DISABLED` and carries an `activationUrl`.
 * `app` is the catalog app's label ("Gmail"), which names what to turn on. The body is parsed, never shown: only Google's
 * `activationUrl` (https, on a Google host) leaves this function.
 *
 * The MCP-specific 403 shape is not documented (§8 "Still unconfirmed"), so the match is deliberately loose — the status,
 * the reason string anywhere in the body, and an `activationUrl` anywhere in it — and anything else is `unchanged`.
 */
export function googleApiFailure(input: {
	status: number;
	body: string;
	app: string;
}): GoogleFailure {
	if (input.status !== 403) return { kind: "unchanged" };
	const body = parseJson(input.body);
	if (body === undefined || !mentionsServiceDisabled(body)) return { kind: "unchanged" };
	const activationUrl = findActivationUrl(body);
	if (activationUrl === undefined) return { kind: "unchanged" };
	return {
		kind: "turn-on-app",
		app: input.app,
		activationUrl,
		message: googleTurnOnAppText(input.app),
	};
}

/** The parsed body, or `undefined` for anything that is not a JSON object (an HTML error page is not a row). */
function parseJson(text: string): unknown {
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `SERVICE_DISABLED` appears as a value anywhere in the body: status, reason or a metadata flag. */
function mentionsServiceDisabled(value: unknown): boolean {
	if (typeof value === "string") return value === "SERVICE_DISABLED";
	if (Array.isArray(value)) return value.some(mentionsServiceDisabled);
	if (typeof value === "object" && value !== null)
		return Object.values(value).some(mentionsServiceDisabled);
	return false;
}

/** The first `activationUrl` (or `activation_url`) in the body whose value is an https URL, or `undefined`. */
function findActivationUrl(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findActivationUrl(item);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	for (const [key, item] of Object.entries(value)) {
		if ((key === "activationUrl" || key === "activation_url") && isGoogleActivationUrl(item))
			return item;
		const found = findActivationUrl(item);
		if (found !== undefined) return found;
	}
	return undefined;
}

/**
 * Whether `value` is a string that parses as an https URL on a GOOGLE host: the only thing a button may open from a
 * parsed body. The body is Google's, but it arrives over the network and its text is not trusted, so a link to anywhere
 * else (a phishing page that copied the shape) is dropped and the row falls back.
 */
function isGoogleActivationUrl(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 2048) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return false;
	const host = url.hostname.toLowerCase();
	return ACTIVATION_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
