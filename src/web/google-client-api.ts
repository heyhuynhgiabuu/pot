// HTTP side of Google setup (docs/google-design.md §5 "Google setup", D2/D6, M10 Google slice B): the owner's one Google
// client — two fields, or the JSON Google's "client created" dialog downloads — and the one setup check behind both the
// Settings page's Test connection and `scripts/google-doctor.ts`.
//
// Every decision lives in core: the client is `connector-oauth.ts` `setGoogleClient`/`clearGoogleClient` (which disconnect
// the four apps when the client id changes), the words are `google-errors.ts`, and the check is `google-setup.ts`. This file
// is the HTTP shape and the rules that belong to it:
//  - The four redirect URIs are built from the REQUEST's own https `Origin` (the router already proved it equals `Host`) and
//    nothing else, exactly as `connector-oauth-api.ts` builds the sign-in's redirect: no body field names an address, and an
//    address the pre-check refuses (an IP, a private name; D5) is refused here too, in the same sentence.
//  - A body is checked BEFORE `setGoogleClient` runs, so a bad paste disconnects nothing: the shapes here, the installed
//    (Desktop) refusal, and the client file's `redirect_uris` compared, exactly, with the four this install needs.
//  - A client change and the rebuild of the bots that use the four apps are ONE turn of `connectors.exclusive`, so no change
//    can land between the two and leave a connector built for a client that is gone.
//  - The downloaded file is read in memory only: only `client_id` and `client_secret` leave this module (into the vault), and
//    the file's text is never stored, logged or echoed. An error names a field or an address Google must have, never a value.
//  - No answer carries the secret or a token: `clientId` and `secretLast4` are all the owner's own client is ever shown as
//    (D6), and the check answers with step names and pi-bot's own sentences.
import type { IncomingMessage } from "node:http";
import { DEFAULT_ACCOUNT } from "../core/connector-vault.ts";
import { checkGoogleAddress } from "../core/google-address.ts";
import { checkGoogleSetup, type GoogleSetupCheck } from "../core/google-setup.ts";
import type { BotHarness } from "../core/harness.ts";
import type { ConnectorPreset } from "../shared/connector-presets.ts";
import { presetServerName } from "../shared/connector-presets.ts";
import type { ApiResult } from "./api.ts";
import { HttpError, onlyFields } from "./http.ts";
import { OAUTH_CALLBACK_PREFIX } from "./static.ts";

/** The two fields the form sends; the client file's own top-level keys are `web` and `installed` (§5, §8). */
const FIELD_BODY = ["clientId", "clientSecret"] as const;
const FILE_BODY = ["web", "installed"] as const;

/** A client id or secret is short; a body past this is not one of ours (the route's body limit is the hard cap). */
const MAX_CLIENT_VALUE_CHARS = 4096;

/** The client the owner entered, before anything is stored: `source` says which way it arrived (the answer never does). */
type ClientInput = { clientId: string; clientSecret: string };

/**
 * Google's own words for the way out of a refused client (§5): a Desktop client signs in on one computer's loopback port,
 * which pi-bot never has, so the owner needs a "Web application" client.
 */
const DESKTOP_CLIENT_TEXT =
	"That is a Desktop app client. pi-bot needs a Web application client: in Google Auth Platform › Clients, make or pick one whose type is Web application.";

/** What a plain-http install hears about a route that only works on the secure address (D5, as Todoist's Connect says it). */
const SECURE_ADDRESS_TEXT =
	"App sign-in isn't available here. Open pi-bot through its secure address.";

/** A saved, cleared or unchanged client as every answer shows it: the fact, the id and the last 4 characters (D6). */
type GoogleClientView =
	| { state: "present"; clientId: string; secretLast4: string; disconnected: readonly string[] }
	| { state: "missing"; disconnected: readonly string[] }
	| { state: "error" };

/** What a `PUT` body's redirect URIs are checked against: the four this install needs, or why no address can be checked. */
type NeededRedirects = { ok: true; uris: readonly string[] } | { ok: false; message: string };

/** The four handlers `app.ts` mounts. */
export type GoogleClientApi = {
	/** `GET /api/connectors/google-client` → `{ state: "present", clientId, secretLast4 }`, `{ state: "missing" }` or `{ state: "error" }`. */
	read(): Promise<ApiResult>;
	/** `PUT /api/connectors/google-client` with `{ clientId, clientSecret }` or Google's downloaded `{ web: { … } }`. */
	save(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
	/** `DELETE /api/connectors/google-client` → the client is gone and every Google app is disconnected. */
	clear(): Promise<ApiResult>;
	/** `POST /api/connectors/google-client/check` (no body field) → `checkGoogleSetup()` for this install (`{ ok, steps }`). */
	check(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
};

/** Build the handlers over `bot`'s connectors. `origin` for the check and the redirect URIs is the request's own (see above). */
export function createGoogleClientApi(bot: BotHarness): GoogleClientApi {
	const oauth = bot.connectors.oauth;

	/** The apps whose sign-in uses the owner's client: the ones a client change disconnects and a check walks (§5, D3). */
	const staticPresets = (): readonly ConnectorPreset[] =>
		bot.connectors.presets.filter((preset) => preset.auth.kind === "static-oauth");

	/**
	 * The four redirect URIs this install needs, one per app (one whole path each, `static.ts` `OAUTH_CALLBACK_FILES`), built
	 * from the REQUEST's own origin and nothing else — or the sentence for an address Google would refuse.
	 *
	 * The scheme is the catalog's rule (https only, as Todoist's sign-in), and an https address then goes through the very
	 * pre-check the sign-in uses (`checkGoogleAddress`): Google accepts no IP and no private name (D5), so a file import on
	 * such a host hears pi-bot's own sentence instead of finding `redirect_uri_mismatch` on Google's page later.
	 */
	function redirectUrisOf(req: IncomingMessage): NeededRedirects {
		const origin = httpsOrigin(req);
		if (origin === undefined) return { ok: false, message: SECURE_ADDRESS_TEXT };
		const address = checkGoogleAddress(origin);
		if (!address.ok) return { ok: false, message: address.message };
		return {
			ok: true,
			uris: staticPresets().map((preset) => `${origin}${OAUTH_CALLBACK_PREFIX}${preset.id}`),
		};
	}

	/**
	 * Rebuild every bot's connector extensions for the Google apps: a client change is a "can this connect" change. The caller
	 * holds this and the client change in ONE `connectors.exclusive` turn, so no other change can land between the two.
	 */
	async function refreshApps(): Promise<void> {
		for (const preset of staticPresets())
			await bot.connectors.refresh(presetServerName(preset.id), DEFAULT_ACCOUNT);
	}

	/** The client as every answer shows it, plus which apps a change disconnected. */
	async function view(disconnected: readonly string[]): Promise<GoogleClientView> {
		const state = await oauth.googleClientState();
		if (state.state === "present")
			return {
				state: "present",
				clientId: state.clientId,
				secretLast4: state.secretLast4,
				disconnected,
			};
		return state.state === "missing" ? { state: "missing", disconnected } : { state: "error" };
	}

	return {
		async read() {
			const state = await oauth.googleClientState();
			if (state.state === "present")
				return {
					status: 200,
					json: { state: "present", clientId: state.clientId, secretLast4: state.secretLast4 },
				};
			return { status: 200, json: { state: state.state === "error" ? "error" : "missing" } };
		},

		async save(req, body) {
			// Everything below runs BEFORE `setGoogleClient`: a wrong paste must leave the saved client and its four grants
			// exactly as they were (§5 "the import check").
			const input = clientInputOf(body, redirectUrisOf(req));
			// The change and the rebuild are ONE turn of the exclusive queue: a sign-in or a bot's switch that landed between them
			// would see a client that is gone, or keep a connector built for the old one.
			return bot.connectors.exclusive(async () => {
				let disconnected: readonly string[];
				try {
					disconnected = (await oauth.setGoogleClient(input)).disconnected;
				} catch (error) {
					// A refused VALUE is the owner's input (400); anything else is the vault failing (500), not their mistake. Both
					// messages are ours and never quote a value (`connector-vault.ts` `ConnectorSecretError`).
					if (isSecretRefusal(error)) throw new HttpError(400, (error as Error).message);
					throw new HttpError(500, "the Google client could not be stored");
				}
				// Bots that use the four apps are rebuilt now: a changed client id disconnected them, and a new one may be what a
				// bot was waiting for (the same refresh a Disconnect runs, `connector-oauth-api.ts`).
				await refreshApps();
				return { status: 200, json: await view(disconnected) };
			});
		},

		async clear() {
			// One turn, like `save`: the four grants and the bots' connectors move together (a bot reading in between would keep
			// a client built for a client that is gone).
			return bot.connectors.exclusive(async () => {
				const { disconnected } = await oauth.clearGoogleClient();
				await refreshApps();
				return { status: 200, json: await view(disconnected) };
			});
		},

		async check(req, body) {
			// No body field belongs to this route: the check is about THIS install and its request's own address. A caller that
			// sends one is not this form, and a 400 says so rather than guessing what it meant.
			onlyFields(body, []);
			const check: GoogleSetupCheck = await checkGoogleSetup({
				// The request's own origin, https or not: a plain-http or IP address is exactly what the address step refuses, in
				// the plain sentence of §5 — the check must be able to say so rather than hide it.
				origin: originOf(req) ?? "",
				presets: staticPresets(),
				oauth,
			});
			return { status: 200, json: check };
		},
	};
}

/**
 * The client a `PUT` body holds: the two form fields, or Google's downloaded JSON (`{"web": {client_id, client_secret,
 * redirect_uris, …}}`, §5, §8). A body that is neither is a 400 in plain words, and nothing is written.
 *
 * `needed` is the four URIs this install requires, or the sentence for a request whose own address Google would refuse: the
 * client FILE is checked against them (`redirect_uri_mismatch` can then never happen, §5), so a file import over plain http —
 * or over an https IP or private name (D5) — is refused with the same words the sign-in path uses. The two fields have no
 * addresses to check and are stored either way; the guide's step 0 is what tells the owner about the address.
 */
function clientInputOf(body: Record<string, unknown>, needed: NeededRedirects): ClientInput {
	if (body.web !== undefined || body.installed !== undefined) {
		for (const field of Object.keys(body))
			if (!(FILE_BODY as readonly string[]).includes(field))
				throw new HttpError(
					400,
					`unknown field ${JSON.stringify(field)}: the Google client file holds "web" (or "installed") alone`,
				);
		// A "Desktop app" client signs in over a loopback port pi-bot does not have; Google refuses its own redirect rule
		// for such a client on a public address (D5), so the owner makes a Web application client instead.
		if (body.installed !== undefined) throw new HttpError(400, DESKTOP_CLIENT_TEXT);
		const web = record(body.web);
		if (web === undefined)
			throw new HttpError(400, 'the file\'s "web" must be the object Google downloaded');
		const input = {
			clientId: text(web.client_id, "client_id"),
			clientSecret: text(web.client_secret, "client_secret"),
		};
		const listed = redirectList(web.redirect_uris);
		if (!needed.ok) throw new HttpError(400, needed.message);
		// Exact equality, which is how Google compares a redirect URI (a trailing "/" is a different address there): accepting
		// one Google does not hold is how an owner ends at `redirect_uri_mismatch` on Google's page with no way back (§5).
		const missing = needed.uris.filter((one) => !listed.includes(one));
		if (missing.length > 0) throw new HttpError(400, missingRedirectText(missing));
		return input;
	}
	for (const field of Object.keys(body))
		if (!(FIELD_BODY as readonly string[]).includes(field))
			throw new HttpError(
				400,
				`unknown field ${JSON.stringify(field)}: a Google client takes clientId and clientSecret, or the downloaded file`,
			);
	return {
		clientId: text(body.clientId, "clientId"),
		clientSecret: text(body.clientSecret, "clientSecret"),
	};
}

/** The sentence §5 gives for a client file that is missing a redirect URI: the address the owner must add in Google. */
function missingRedirectText(missing: readonly string[]): string {
	return missing.length === 1
		? `Add this address in Google: ${missing[0]}`
		: `Add these addresses in Google: ${missing.join(", ")}`;
}

/** `redirect_uris` as the strings Google lists: absent or empty means none, and a non-string entry is not an address. */
function redirectList(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value))
		throw new HttpError(400, 'the file\'s "redirect_uris" must be a list of addresses');
	return value.filter((entry): entry is string => typeof entry === "string");
}

/** A required client value: a non-empty string of at most 4096 characters. A bad one is a 400 naming the FIELD only. */
function text(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim() === "" || value.length > MAX_CLIENT_VALUE_CHARS)
		throw new HttpError(
			400,
			`"${name}" must be a string of 1 to ${MAX_CLIENT_VALUE_CHARS} characters`,
		);
	return value;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Whether an error is the vault's refusal of a VALUE (the owner's input) rather than a store failure. */
function isSecretRefusal(error: unknown): boolean {
	return error instanceof Error && error.name === "ConnectorSecretError";
}

/** The request's `Origin` when it is https, else `undefined` (the router proved it equals `Host`). */
function httpsOrigin(req: IncomingMessage): string | undefined {
	const origin = originOf(req);
	return origin !== undefined && new URL(origin).protocol === "https:" ? origin : undefined;
}

/** The request's `Origin`, or `undefined` when it is absent or unreadable. */
function originOf(req: IncomingMessage): string | undefined {
	try {
		return new URL(req.headers.origin ?? "").origin;
	} catch {
		return undefined;
	}
}
