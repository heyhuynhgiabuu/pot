// HTTP side of the app catalog's sign-in (docs/app-catalog-design.md §5, PR C; docs/google-design.md §5, M10 slice B for the
// two kinds of sign-in). Start, finish and disconnect. The callback itself is no route here: it is the app shell served without
// the session (static.ts `OAUTH_CALLBACK_FILES`), whose script posts what the provider sent to `finish`, where the
// SameSite=Strict cookie is back. Every decision lives in core (connector-oauth.ts); this file is the HTTP shape and the rules
// that belong to it:
//  - The redirect URL is built from the request's own `Origin` (the router already requires it to equal `Host`, an allowed
//    name) and nothing else: no body field, query or setting names an address, so no route lets a caller choose where a
//    code or token goes. Only an https origin starts or finishes a sign-in (§0: plain http says "not available here").
//  - A `static-oauth` app (`google-design.md` D2/D5) is stricter, because Google itself refuses what pi-bot cannot fix: the
//    address pre-check (`google-address.ts`) runs before the tab leaves, so an https name under a private suffix or an IP
//    answers "not available here" with pi-bot's own sentence instead of Google's redirect error; and a saved client is
//    required up front, so Connect without setup says "Set up Google first" without an attempt or a request.
//  - A provider's `error=access_denied` on the redirect is the owner pressing Cancel: for a `static-oauth` app the attempt is
//    burnt through `oauth.cancel()`, which is where the §5 sentence lives.
//  - An attempt is bound to the session that started it: another session's `finish` hears "expired".
//  - Text is fixed. Whatever the provider sent (`error_description`, a code, a body) is never echoed, logged or stored.
import type { IncomingMessage } from "node:http";
import { DEFAULT_ACCOUNT, isValidAccount } from "../core/connector-vault.ts";
import { checkGoogleAddress } from "../core/google-address.ts";
import type { BotHarness } from "../core/harness.ts";
import {
	CONNECTOR_PRESETS,
	type ConnectorAppId,
	type ConnectorPreset,
	presetServerName,
} from "../shared/connector-presets.ts";
import { GOOGLE_CLIENT_MISSING_TEXT } from "../shared/google-errors.ts";
import type { ApiResult } from "./api.ts";
import { type Auth, cookieValue, SESSION_COOKIE } from "./auth.ts";
import { HttpError, onlyFields } from "./http.ts";
import { OAUTH_CALLBACK_PREFIX } from "./static.ts";

const FINISH_FIELDS = ["presetId", "state", "code", "iss", "error"] as const;
/** What a provider can legitimately send; anything longer is refused before it reaches the exchange. */
const MAX_FIELD_CHARS = 4096;

/** The handlers `app.ts` mounts. */
export type ConnectorOAuthApi = {
	/** `POST /api/connectors/oauth/start { presetId }` → `{ kind: "redirect", authorizeUrl, expiresAt }`, `{ kind: "unavailable" }` or `{ kind: "failed", reason }`. */
	start(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
	/** `POST /api/connectors/oauth/finish { presetId, state, code?, iss?, error? }` → `{ kind: "connected" | "expired" | "cancelled" | "failed", reason?, message? }` (a failure's `message` is pi-bot's own sentence; core's `google` row stays inside). */
	finish(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
	/** `DELETE /api/connectors/oauth/accounts/:presetId/:account` → `{ presetId, account, disconnected: true }`. */
	disconnect(presetId: string, account: string): Promise<ApiResult>;
};

type Pending = { presetId: ConnectorAppId; account: string; session: string };

/** Build the handlers over `bot`'s connectors. The state → session binding lives here, in memory, like the attempts. */
export function createConnectorOAuthApi(
	bot: BotHarness,
	auth: Pick<Auth, "verifySession">,
): ConnectorOAuthApi {
	const pending = new Map<string, Pending>();

	/** The nonce of the request's session: who started an attempt. The cookie itself was verified by the router. */
	function sessionOf(req: IncomingMessage): string {
		const value = cookieValue(req.headers.cookie, SESSION_COOKIE);
		return auth.verifySession(value) ? (value as string).split(".")[2] || "" : "";
	}

	return {
		async start(req, body) {
			onlyFields(body, ["presetId", "account"]);
			const presetId = presetIdOf(body.presetId);
			const account = accountField(body.account);
			const preset = presetOf(presetId);
			const origin = secureOrigin(req);
			// Taken by a server of the install or the owner's (then the app is unavailable, §2 "Collisions"); the app's own
			// registered entry (`app-<id>`, flagged `preset`) is the one this sign-in is for, so it does not count.
			const taken = bot.connectors
				.servers()
				.some((known) => known.preset === undefined && known.name === presetServerName(presetId));
			// A start that goes nowhere carries `message` only when pi-bot has a sentence of its own (never a provider's).
			if (origin === undefined || taken) return { status: 200, json: { kind: "unavailable" } };
			if (preset.auth.kind === "static-oauth") {
				// D5's pre-check: Google refuses an https redirect on an IP or a private name, so pi-bot says it first — in
				// its own sentence, before any request. The check is pure and offline (`google-address.ts`).
				const address = checkGoogleAddress(origin);
				if (!address.ok)
					return { status: 200, json: { kind: "unavailable", message: address.message } };
				// D2/D6: a Google app signs in with the client the OWNER made. Nothing is started without it, so Connect
				// answers "Set up Google first" instead of failing at Google.
				if ((await bot.connectors.oauth.googleClientState()).state === "missing")
					return {
						status: 200,
						json: { kind: "failed", reason: "client", message: GOOGLE_CLIENT_MISSING_TEXT },
					};
			}
			const started = await bot.connectors.oauth.start(
				presetId,
				`${origin}${OAUTH_CALLBACK_PREFIX}${presetId}`,
				account,
			);
			if (started.kind === "failed")
				return { status: 200, json: { kind: "failed", reason: started.reason } };
			// One pending attempt per (app, account) so signing in a second account never clobbers an in-flight one.
			for (const [state, entry] of pending)
				if (entry.presetId === presetId && entry.account === account) pending.delete(state);
			pending.set(started.state, { presetId, account, session: sessionOf(req) });
			return {
				status: 200,
				json: {
					kind: "redirect",
					authorizeUrl: started.authorizeUrl,
					expiresAt: started.expiresAt,
				},
			};
		},

		async finish(req, body) {
			onlyFields(body, FINISH_FIELDS);
			const presetId = presetIdOf(body.presetId);
			const state = textField(body.state, "state", true);
			const code = textField(body.code, "code");
			const iss = textField(body.iss, "iss");
			const error = textField(body.error, "error");
			if ((code === undefined) === (error === undefined))
				throw new HttpError(400, "send either a code or an error");
			if (secureOrigin(req) === undefined)
				throw new HttpError(403, "app sign-in needs the secure address");
			const bound = pending.get(state as string);
			// Another session or another app (an attempt past its time is core's "expired"): the same answer, and the attempt is left alone.
			if (!bound || bound.presetId !== presetId || bound.session !== sessionOf(req))
				return { status: 200, json: { kind: "expired" } };
			pending.delete(state as string); // single use, whatever happens next
			if (error !== undefined) {
				// A provider's cancel (`error=access_denied`): core burns the attempt — a `static-oauth` app's through
				// `cancel()`, which is where its §5 sentence lives — so nothing is exchanged and nothing is left usable.
				const cancelled = await bot.connectors.oauth.cancel(presetId, state as string);
				return {
					status: 200,
					json:
						cancelled.kind === "cancelled"
							? {
									kind: "cancelled",
									...(bound.account === DEFAULT_ACCOUNT ? {} : { account: bound.account }),
								}
							: { kind: "expired" },
				};
			}
			const done = await bot.connectors.oauth.finish(
				presetId,
				state as string,
				code as string,
				iss,
			);
			if (done.kind !== "connected")
				// Only the fixed words leave: `google` is core's own row for a refusal (an internal detail), and `message` is pi-bot's
				// sentence where it has one. Nothing else of a failure is echoed (review: the answer is the shell's `kind` plus
				// our own words).
				return {
					status: 200,
					json:
						done.kind === "expired"
							? { kind: done.kind }
							: {
									kind: done.kind,
									reason: done.reason,
									...(done.message === undefined ? {} : { message: done.message }),
								},
				};
			const connectedAccount = done.account ?? DEFAULT_ACCOUNT;
			// A bot that already uses this app account was waiting for a grant: rebuild it now that one exists.
			await bot.connectors.exclusive(() =>
				bot.connectors.refresh(presetServerName(presetId), connectedAccount),
			);
			return {
				status: 200,
				json: {
					kind: "connected",
					...(connectedAccount === DEFAULT_ACCOUNT ? {} : { account: connectedAccount }),
				},
			};
		},

		async disconnect(presetId, account) {
			const id = presetIdOf(presetId, 404);
			if (!isValidAccount(account))
				throw new HttpError(
					400,
					'the account must be 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit',
				);
			for (const [state, entry] of pending)
				if (entry.presetId === id && entry.account === account) pending.delete(state);
			// The grant goes through the vault, and bots that used it are rebuilt: they report "sign in again".
			await bot.connectors.exclusive(async () => {
				await bot.connectors.oauth.disconnect(id, account);
				await bot.connectors.refresh(presetServerName(id), account);
			});
			return { status: 200, json: { presetId: id, account, disconnected: true } };
		},
	};
}

/** The request's Origin when it is https; the router has already proven it equals `Host` (checkOrigin). */
function secureOrigin(req: IncomingMessage): string | undefined {
	try {
		const url = new URL(req.headers.origin ?? "");
		return url.protocol === "https:" ? url.origin : undefined;
	} catch {
		return undefined;
	}
}

function presetIdOf(value: unknown, status = 400): ConnectorAppId {
	const preset = CONNECTOR_PRESETS.find((candidate) => candidate.id === value);
	if (!preset) throw new HttpError(status, "unknown app");
	return preset.id;
}

/** The shipped preset a checked id names. */
function presetOf(id: ConnectorAppId): ConnectorPreset {
	const preset = CONNECTOR_PRESETS.find((candidate) => candidate.id === id);
	if (!preset) throw new Error(`the catalog has no app ${JSON.stringify(id)}`);
	return preset;
}

/** An optional account id in a request body: absent = `"default"`, invalid = 400. */
function accountField(value: unknown): string {
	if (value === undefined) return DEFAULT_ACCOUNT;
	if (typeof value !== "string" || !isValidAccount(value))
		throw new HttpError(
			400,
			'the account must be 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit',
		);
	return value;
}

/** A body string of 1 to 4096 characters, `undefined` when absent; anything else is a 400 whose text names only the field. */
function textField(value: unknown, name: string, required = false): string | undefined {
	if (value === undefined && !required) return undefined;
	if (typeof value !== "string" || value === "" || value.length > MAX_FIELD_CHARS)
		throw new HttpError(400, `"${name}" must be a string of 1 to ${MAX_FIELD_CHARS} characters`);
	return value;
}
