// HTTP side of Secure access (docs/secure-access-design.md §3, S2): the state, Turn on, Turn off, and the hand-off that
// carries a signed-in owner over to the secure address. Session, Origin and JSON are the router's, like every route; the
// rules that belong to this file:
//  - A POST body carries nothing: it must be `{}`. No field a caller sends ever reaches Tailscale or an address.
//  - Turn on answers only a request that came in on this computer, i.e. whose `Host` is a loopback name: never one that
//    came through Serve (the Tailscale name) or a proxy. The hand-off answers loopback or the verified Tailscale Serve
//    name (`access.has(name)`), never an external proxy. Turn off is allowed from any address the owner is signed in on,
//    so Serve can always be switched off from a distance.
//  - The hand-off reads the state first: the held one may be minutes old, and a sign-in link is minted only for what
//    Tailscale says now. The name follows that read too.
//  - With pi-bot not on loopback the feature is unavailable: the state says so and the three POSTs answer 404, as if the
//    routes did not exist.
// Nothing Tailscale printed is ever in an answer or an error: the answers are the core module's state and pi-bot's own
// address, and every error is a fixed sentence.
import type { IncomingMessage } from "node:http";
import type { SecureAccess, SecureAccessReply } from "../core/secure-access.ts";
import type { ApiResult } from "./api.ts";
import { type Auth, cookieValue, SESSION_COOKIE } from "./auth.ts";
import { isLoopbackHost } from "./config.ts";
import { HttpError, hostnameOf, onlyFields } from "./http.ts";

/** What `GET /api/secure-access` answers while pi-bot is not on loopback: there is nothing to show or turn on. */
const UNAVAILABLE: SecureAccessReply = { state: "unavailable", canTurnOff: false };

/** The handlers `app.ts` mounts. */
export type SecureAccessApi = {
	/** `GET /api/secure-access` → `{ state, address?, canTurnOff }`. */
	get(): Promise<ApiResult>;
	/** `POST /api/secure-access/on {}` → `{ state, address?, canTurnOff }`, the state read back after the turn-on. */
	on(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
	/** `POST /api/secure-access/off {}` → the same, read back after the turn-off. */
	off(body: Record<string, unknown>): Promise<ApiResult>;
	/** `POST /api/secure-access/handoff {}` → `{ url }`: a one-time sign-in link on the secure address, read fresh, only while on. */
	handoff(req: IncomingMessage, body: Record<string, unknown>): Promise<ApiResult>;
};

/** Build the handlers over the server's Secure access (undefined: unavailable) and the session that mints the sign-in token. */
export function createSecureAccessApi(
	secureAccess: SecureAccess | undefined,
	auth: Pick<Auth, "issueSigninToken" | "verifySession">,
): SecureAccessApi {
	const ok = (json: unknown): ApiResult => ({ status: 200, json });
	/** The feature as this server has it; without it a POST is a route that does not exist. */
	const available = (): SecureAccess => {
		if (!secureAccess) throw new HttpError(404, "not found");
		return secureAccess;
	};
	/** The request came in on this computer: its `Host` is a loopback name, which the router already checked to be allowed. */
	const fromThisComputer = (req: IncomingMessage): void => {
		const name = hostnameOf(req.headers.host ?? "");
		if (!name || !isLoopbackHost(name)) {
			throw new HttpError(403, "this can only be done from this computer's own address");
		}
	};
	/** The request came from loopback or the verified Tailscale Serve address (never an unrelated reverse proxy). */
	const fromThisComputerOrTailnet = (req: IncomingMessage, access: SecureAccess): void => {
		const name = hostnameOf(req.headers.host ?? "");
		if (!name || (!isLoopbackHost(name) && !access.has(name))) {
			throw new HttpError(403, "this can only be done from this computer or its Tailscale address");
		}
	};

	return {
		async get() {
			return ok(secureAccess ? await secureAccess.state() : UNAVAILABLE);
		},

		async on(req, body) {
			const access = available();
			fromThisComputer(req);
			onlyFields(body, []);
			return ok(await access.turnOn());
		},

		async off(body) {
			const access = available();
			onlyFields(body, []);
			return ok(await access.turnOff());
		},

		async handoff(req, body) {
			const access = available();
			onlyFields(body, []);
			// Refuse unrelated reverse proxies before touching the Tailscale CLI.
			fromThisComputerOrTailnet(req, access);
			// The held state is read again: Serve may have been switched off, or Funnel switched on, outside pi-bot since. S1
			// reuses a read for 2 s, so this costs at most one read, and it waits for a change still in flight.
			const reply = await access.refresh();
			if (reply.state !== "on" || !reply.address)
				throw new HttpError(409, "secure access is not on");
			// Re-check after refresh in case the Tailscale device name changed while Serve stayed on.
			fromThisComputerOrTailnet(req, access);
			// Signed out (logout, Sign out everywhere) while the refresh was awaited: no new link for that caller.
			if (!auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE))) {
				throw new HttpError(401, "not signed in");
			}
			// The link is the only place the token exists; it reaches the caller and nothing else (never a log).
			return ok({ url: `${reply.address}/signin?token=${auth.issueSigninToken()}` });
		},
	};
}
