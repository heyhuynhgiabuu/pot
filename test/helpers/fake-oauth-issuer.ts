// A fake OAuth issuer for Todoist's split host (docs/app-catalog-design.md §9), shared by the OAuth core's tests and the routes':
// resource metadata on ai.todoist.net, everything else on todoist.com, answered on the injected socket of `createOAuthFetch`.
import { createHash } from "node:crypto";
import type { DnsResolver, WebFetchFn } from "../../src/core/web.ts";

export const MCP_URL = "https://ai.todoist.net/mcp";
export const REDIRECT = "https://bot.example/api/connectors/oauth/callback/todoist";
export const PUBLIC_DNS: DnsResolver = async () => [{ address: "93.184.216.34", family: 4 }];
export const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** A fake issuer for Todoist's split host: resource metadata on ai.todoist.net, everything else on todoist.com. */
export class Issuer {
	/** Token-endpoint requests: the form fields of each. */
	tokenCalls: Record<string, string>[] = [];
	registrations = 0;
	verifiers: string[] = [];
	expiresIn = 3600;
	/** Answers the NEXT token request(s) with this instead of tokens. */
	fail: (() => Response) | undefined;
	/** While set, a token request waits for it (a refresh held in flight); `arrived` resolves when one is waiting. */
	gate: Promise<void> | undefined;
	arrived: Promise<void> = Promise.resolve();
	#arrive: () => void = () => {};
	#challenge: string | undefined;
	#n = 0;
	/** Called with each minted access token: the MCP server starts accepting it. */
	onToken: (access: string) => void = () => {};

	holdTokens(): () => void {
		let release: () => void = () => {};
		this.gate = new Promise((resolve) => {
			release = resolve;
		});
		this.arrived = new Promise((resolve) => {
			this.#arrive = resolve;
		});
		return release;
	}

	socket: WebFetchFn = async (input, init) => {
		const url = new URL(input.toString());
		if (url.host === "ai.todoist.net")
			return json({ resource: MCP_URL, authorization_servers: ["https://todoist.com"] });
		if (url.pathname.includes("oauth-authorization-server"))
			return json({
				issuer: "https://todoist.com",
				authorization_endpoint: "https://todoist.com/oauth/authorize",
				token_endpoint: "https://todoist.com/oauth/access_token",
				registration_endpoint: "https://todoist.com/oauth/register",
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		if (url.pathname === "/oauth/register") {
			if (this.fail) return this.fail();
			this.registrations += 1;
			return json(
				{
					client_id: `client-${this.registrations}`,
					redirect_uris: [REDIRECT],
					...JSON.parse(String(init?.body)),
				},
				201,
			);
		}
		if (url.pathname === "/oauth/access_token")
			return this.token(new URLSearchParams(String(init?.body)));
		return new Response("not found", { status: 404 });
	};

	/** The authorization-code grant needs the PKCE verifier of the challenge the authorize URL carried. */
	challenge(authorizeUrl: string): void {
		this.#challenge = new URL(authorizeUrl).searchParams.get("code_challenge") ?? undefined;
	}

	private async token(form: URLSearchParams): Promise<Response> {
		this.tokenCalls.push(Object.fromEntries(form));
		const answer = await this.answer(form);
		// A held refresh has been minted and validated; only its answer waits, so a sign-in can land first.
		if (form.get("grant_type") === "refresh_token") {
			this.#arrive();
			await this.gate;
		}
		return answer;
	}

	private async answer(form: URLSearchParams): Promise<Response> {
		if (this.fail) return this.fail();
		if (form.get("grant_type") === "authorization_code") {
			const verifier = form.get("code_verifier") ?? "";
			this.verifiers.push(verifier);
			const challenge = createHash("sha256").update(verifier).digest("base64url");
			if (form.get("code") !== "good-code" || challenge !== this.#challenge)
				return json({ error: "invalid_grant" }, 400);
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
		});
	}
}
