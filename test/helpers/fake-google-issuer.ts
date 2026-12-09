// A fake Google sign-in server for the Google apps' slice A tests (docs/google-design.md §5, §8): Google's two OAuth hosts
// (`accounts.google.com`, `oauth2.googleapis.com`) answered on the injected socket of `createOAuthFetch`, with DISCOVERY AND
// DYNAMIC REGISTRATION TURNED OFF. A static-client app must never fetch `/.well-known/…` or POST `/register`: any such
// request is recorded in `unexpected` and answered 404, so the test can assert the count is zero.
//
// The token endpoint checks what Google checks: the PKCE verifier has to hash to the challenge the authorize URL carried
// (S256), the code has to be `good-code`, and the client has to authenticate with the client id and secret the OWNER saved
// (client_secret_basic, which pi-mcp picks when the client has a secret, `oauth/flow.js:32-47`). So a stale or wrong client
// cannot pass unnoticed. The authorize URL itself is never fetched (the browser opens it): `challenge` reads its PKCE
// challenge, as the Todoist fake does.
import { createHash } from "node:crypto";
import type { AuthorizationServerMetadata } from "@earendil-works/pi-mcp/oauth";
import type { DnsResolver, WebFetchFn } from "../../src/core/web.ts";

export const GOOGLE_ISSUER = "https://accounts.google.com";
export const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
export const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];

export const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** Google's fixed metadata, as `google-oauth.ts` ships it: the table a static-client app trusts instead of discovering. */
export const GOOGLE_TEST_METADATA: AuthorizationServerMetadata = {
	issuer: GOOGLE_ISSUER,
	authorization_endpoint: GOOGLE_AUTHORIZE,
	token_endpoint: GOOGLE_TOKEN,
	response_types_supported: ["code"],
	grant_types_supported: ["authorization_code", "refresh_token"],
	code_challenge_methods_supported: ["S256"],
	token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
	// No `registration_endpoint`: Google has none, and a static-client app never registers (design §1).
} as AuthorizationServerMetadata;

/** The issuer's resolver for a `createConnectorOAuth` / `createConnectors` `metadata` option. */
export const googleTestMetadata = (issuer: string) =>
	issuer === GOOGLE_ISSUER ? GOOGLE_TEST_METADATA : undefined;

export type TokenCall = {
	form: Record<string, string>;
	/** The `Authorization` header the request carried (client_secret_basic), if any. */
	authorization: string | undefined;
};

export class GoogleIssuer {
	/** Every token request, in order: the form fields and the client authentication it carried. */
	tokenCalls: TokenCall[] = [];
	/** PKCE verifiers seen on a code exchange (to prove the S256 pair, and that none of it is persisted). */
	verifiers: string[] = [];
	/** Requests that a static-client app must never make: discovery, registration, anything but the token endpoint. */
	unexpected: string[] = [];
	expiresIn = 3600;
	/** Answers the NEXT token request(s) with this instead of tokens. */
	fail: (() => Response) | undefined;
	/** The client the owner saved: a request authenticating with another id or secret is refused with `invalid_client`. */
	client: { id: string; secret: string } | undefined;
	/** While set, a token request waits for it (an exchange held in flight); `arrived` resolves when one is waiting. */
	gate: Promise<void> | undefined;
	arrived: Promise<void> = Promise.resolve();
	#arrive: () => void = () => {};
	#holds = new Set<() => void>();
	#challenge: string | undefined;
	#n = 0;

	/**
	 * Hold every token answer until the returned `release()`. The request is recorded and authenticated first, so a test can
	 * clear or replace the owner's client while the exchange is in flight (docs/google-design.md D6: no grant from a client
	 * that is gone).
	 */
	holdTokens(): () => void {
		let release: () => void = () => {};
		this.gate = new Promise((resolve) => {
			release = resolve;
			this.#holds.add(resolve);
		});
		this.arrived = new Promise((resolve) => {
			this.#arrive = resolve;
		});
		return release;
	}
	/** Let every held answer go, so a failed test's teardown never waits on a gate nobody will open. */
	releaseAll(): void {
		for (const release of this.#holds) release();
		this.#holds.clear();
	}
	/** Called with each minted access token: the fake MCP server starts accepting it. */
	onToken: (access: string) => void = () => {};

	socket: WebFetchFn = async (input, init) => {
		const url = new URL(input.toString());
		if (url.href === GOOGLE_TOKEN || url.pathname === "/token")
			return this.token(new URLSearchParams(String(init?.body)), init);
		// Discovery, registration, userinfo: none of them belongs in a static-client sign-in.
		this.unexpected.push(`${url.host}${url.pathname}`);
		return json({ error: "unexpected_request" }, 404);
	};

	/** The authorization-code grant needs the PKCE verifier of the challenge the authorize URL carried. */
	challenge(authorizeUrl: string): void {
		this.#challenge = new URL(authorizeUrl).searchParams.get("code_challenge") ?? undefined;
	}

	private async token(form: URLSearchParams, init: RequestInit | undefined): Promise<Response> {
		const headers = new Headers(init?.headers);
		this.tokenCalls.push({
			form: Object.fromEntries(form),
			authorization: headers.get("authorization") ?? undefined,
		});
		if (this.gate) {
			this.#arrive();
			this.#arrive = () => {};
			await this.gate;
		}
		if (this.fail) return this.fail();
		if (!this.clientAuthenticated(headers, form)) return json({ error: "invalid_client" }, 401);
		if (form.get("grant_type") === "authorization_code") {
			const verifier = form.get("code_verifier") ?? "";
			this.verifiers.push(verifier);
			const challenge = createHash("sha256").update(verifier).digest("base64url");
			if (form.get("code") !== "good-code" || challenge !== this.#challenge)
				return json({ error: "invalid_grant" }, 400);
		} else if (form.get("grant_type") !== "refresh_token") {
			return json({ error: "unsupported_grant_type" }, 400);
		} else if (form.get("refresh_token") !== `refresh-${this.#n}`) {
			return json({ error: "invalid_grant" }, 400);
		}
		this.#n += 1;
		const access = `access-${this.#n}`;
		this.onToken(access);
		return json({
			access_token: access,
			token_type: "Bearer",
			expires_in: this.expiresIn,
			refresh_token: `refresh-${this.#n}`,
			scope: form.get("scope") ?? undefined,
		});
	}

	/**
	 * Whether the request authenticated as the client the owner saved: `client_secret_basic` (what pi-mcp picks when the
	 * client has a secret, `oauth/flow.js:32-47`) or `client_secret_post`, both of which Google accepts.
	 */
	private clientAuthenticated(headers: Headers, form: URLSearchParams): boolean {
		if (!this.client) return true;
		const basic = `Basic ${Buffer.from(`${this.client.id}:${this.client.secret}`).toString("base64")}`;
		if (headers.get("authorization") === basic) return true;
		return (
			form.get("client_id") === this.client.id && form.get("client_secret") === this.client.secret
		);
	}
}
