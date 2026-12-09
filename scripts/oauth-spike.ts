#!/usr/bin/env node
// Manual OAuth spike for the app catalog (docs/app-catalog-design.md, PR 0): one real sign-in to Todoist, Notion or Linear
// through pi-mcp's PUBLIC OAuth exports only: `McpOAuthProvider` over a per-attempt in-memory store + `authorizeMcp` at
// start (authorize URL via onRedirect) and at finish; `responseFromRedirectUrl` for the pasted address-bar URL; `McpClient`
// + `StreamableHttpTransport` with the bearer for `tools/list`; one forced `refreshAuthorization`. Never
// `startMcpSignIn`/`completeMcpSignIn` (global fetch, oauth/sign-in.js:159-167), `createMcpAuthProvider` or
// `adaptOAuthProvider` (global or transport fetch). No server, no pi-bot route. Every request goes through one fetch that
// records its host (https only, no redirects followed, 15 s each): the summary's host list is what a per-preset allowlist
// has to cover. Tokens, codes and client secrets are NEVER printed: each line goes through `say`, which redacts every value
// seen so far. Exit 0 when it ran (also with an empty stdin), 1 on failure, 2 on wrong arguments.
//   node scripts/oauth-spike.ts <todoist|notion|linear> <https-redirect-url>
//   node scripts/oauth-spike.ts <https-server-url> <https-redirect-url> <scope>   (any other MCP server)
import { createInterface } from "node:readline";
import { McpClient, type McpFetch, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import {
	authorizeMcp,
	McpOAuthProvider,
	MemoryOAuthStateStore,
	refreshAuthorization,
	responseFromRedirectUrl,
	selectResource,
} from "@earendil-works/pi-mcp/oauth";

/** The three v1 presets (docs/app-catalog-design.md §1): the MCP resource and the scope pi-bot asks for. */
const PRESETS = {
	todoist: { serverUrl: "https://ai.todoist.net/mcp", scope: "data:read_write" },
	notion: { serverUrl: "https://mcp.notion.com/mcp", scope: "default" },
	linear: { serverUrl: "https://mcp.linear.app/mcp/readonly", scope: "read" },
} as const;

/** The authorization code, every token, a client secret if one is issued: never printed. */
const secrets = new Set<string>();
function say(line: string): void {
	let text = line;
	for (const secret of secrets) if (secret) text = text.split(secret).join("[redacted]");
	console.log(text);
}
function fail(message: string): never {
	throw new Error(message);
}
function usage(): never {
	console.error(
		"usage: node scripts/oauth-spike.ts <todoist|notion|linear> <https-redirect-url>\n       node scripts/oauth-spike.ts <https-server-url> <https-redirect-url> <scope>",
	);
	process.exit(2);
}

/** Hosts touched in order of first contact, each with its request count. */
const hosts = new Map<string, number>();
const hostList = () =>
	[...hosts].map(([host, count]) => `${host} (${count})`).join(", ") || "(none)";
const loggingFetch: McpFetch = async (input, init = {}) => {
	const url = new URL(input);
	if (url.protocol !== "https:") fail(`refused a non-https request to ${url.host}`);
	hosts.set(url.host, (hosts.get(url.host) ?? 0) + 1);
	const response = await fetch(url, {
		...init,
		redirect: "manual",
		signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(init.signal ? [init.signal] : [])]),
	});
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel().catch(() => {});
		fail(`refused a redirect (${response.status}) from ${url.host}`);
	}
	return response;
};

/** The first non-empty line of `input`; "" at once when stdin is closed. */
async function firstLine(input: NodeJS.ReadableStream): Promise<string> {
	for await (const line of createInterface({ input })) if (line.trim()) return line.trim();
	return "";
}

async function main(): Promise<void> {
	const [name, redirectArg, scopeArg] = process.argv.slice(2);
	const customUrl = URL.parse(name ?? "");
	const preset =
		name !== undefined && Object.hasOwn(PRESETS, name)
			? PRESETS[name as keyof typeof PRESETS]
			: customUrl?.protocol === "https:" &&
					!customUrl.username &&
					!customUrl.password &&
					!customUrl.hash &&
					scopeArg
				? { serverUrl: customUrl.href, scope: scopeArg }
				: undefined;
	if (!preset) usage();
	const redirect = URL.parse(redirectArg ?? "");
	if (redirect?.protocol !== "https:" || redirect.hash || redirect.username || redirect.password)
		usage();
	const { serverUrl, scope } = preset;
	const redirectUrl = redirect.href;
	say(`spike: ${name} at ${serverUrl}, scope ${scope}, redirect ${redirectUrl}`);

	// START: a per-attempt store seeded with the server URL, so the provider keeps only this sign-in's state.
	const store = new MemoryOAuthStateStore();
	store.save({ serverUrl: String(new URL(serverUrl)) });
	let authorizeUrl: URL | undefined;
	const provider = new McpOAuthProvider({
		serverUrl,
		redirectUrl,
		store,
		clientMetadata: { client_name: "pi-bot" },
		onRedirect: (url) => {
			authorizeUrl = url;
		},
	});
	const started = await authorizeMcp(provider, {
		serverUrl,
		scope,
		fetch: loggingFetch,
		skipRefresh: true,
	});
	if (started !== "REDIRECT" || !authorizeUrl)
		fail(`the flow ended ${started} without an authorize URL`);
	const state = await provider.state();
	const afterStart = await store.load();
	const registered = afterStart?.clientInformation;
	if (registered?.client_secret) secrets.add(registered.client_secret);
	const summary: Record<string, string> = {
		"DCR accepted": registered ? "yes" : "no",
		"issuer (iss)": afterStart?.discovery?.authorizationServerMetadata?.issuer ?? "unknown",
	};
	say(
		`DCR accepted: ${summary["DCR accepted"]}; issuer: ${summary["issuer (iss)"]}; hosts so far: ${hostList()}`,
	);
	// Discovery facts (no secrets): what the metadata advertises, for a preset decision.
	const discovered = afterStart?.discovery;
	const asMeta = discovered?.authorizationServerMetadata;
	const origin = (value: string | URL | undefined) => (value ? new URL(value).origin : "unknown");
	const reg = (registered ?? {}) as Record<string, unknown>;
	const list = (value: unknown) => (Array.isArray(value) ? value.join(" ") : "(not advertised)");
	say(
		[
			`resource metadata resource: ${discovered?.resourceMetadata?.resource ?? "(none)"}; authorization servers: ${list(discovered?.resourceMetadata?.authorization_servers)}`,
			`resource scopes_supported: ${list(discovered?.resourceMetadata?.scopes_supported)}`,
			`authorization server origin: ${origin(discovered?.authorizationServerUrl)}; authorization_endpoint ${origin(asMeta?.authorization_endpoint)}; token_endpoint ${origin(asMeta?.token_endpoint)}; registration_endpoint ${origin(asMeta?.registration_endpoint)}`,
			`scopes_supported: ${list(asMeta?.scopes_supported)}`,
			`grant_types_supported: ${list(asMeta?.grant_types_supported)}`,
			`code_challenge_methods_supported: ${list(asMeta?.code_challenge_methods_supported)}`,
			`token_endpoint_auth_methods_supported: ${list(asMeta?.token_endpoint_auth_methods_supported)}`,
			`authorization_response_iss_parameter_supported: ${String((asMeta as Record<string, unknown> | undefined)?.authorization_response_iss_parameter_supported ?? "(not advertised)")}`,
			`registered token_endpoint_auth_method: ${String(reg.token_endpoint_auth_method ?? "(none)")}; registered grant_types: ${list(reg.grant_types)}; redirect_uris: ${list(reg.redirect_uris)}`,
		].join("\n"),
	);
	say(`\nAuthorize URL (open it, sign in, allow):\n${authorizeUrl.href}`);
	say("\nPaste the address-bar URL you land on here, then press Enter (empty input stops):\n");

	let tokens = await provider.tokens();
	const pasted = await firstLine(process.stdin);
	if (pasted === "") {
		say("stdin was empty: nothing was exchanged, no token exists.");
	} else {
		// FINISH: pi-mcp checks origin + pathname + state; the exchange then carries `iss` (RFC 9207) and the same redirect.
		const response = responseFromRedirectUrl(pasted, { state, redirectUrl });
		secrets.add(response.code);
		if (response.iss !== undefined) summary["issuer (iss)"] = response.iss;
		const finished = await authorizeMcp(provider, {
			serverUrl,
			scope,
			authorizationCode: response.code,
			iss: response.iss,
			authorizationRedirectUrl: redirectUrl,
			fetch: loggingFetch,
		});
		if (finished !== "AUTHORIZED") fail(`the exchange ended ${finished}`);
		tokens = await provider.tokens();
		if (!tokens) fail("no tokens were stored after the exchange");
		for (const value of [tokens.access_token, tokens.refresh_token]) if (value) secrets.add(value);
		Object.assign(summary, {
			"granted scope": tokens.scope ?? "(not in the token response)",
			expires_in: tokens.expires_in ?? "(none)",
			"has refresh token": tokens.refresh_token ? "yes" : "no",
		});

		// The MCP resource with the bearer: pi-mcp's client over streamable HTTP, no server-to-client stream.
		const mcp = new McpClient({ name: "pi-bot-oauth-spike", version: "0" });
		const transport = new StreamableHttpTransport({
			url: serverUrl,
			fetch: loggingFetch,
			authProvider: { token: async () => tokens?.access_token },
			openGetStream: false,
		});
		let names: string[] = [];
		try {
			await mcp.connect(transport);
			names = (await mcp.listTools()).map((tool) => tool.name);
		} finally {
			await mcp.close().catch(() => {});
		}
		summary["tool count"] = String(names.length);
		say(`tools (${names.length}): ${names.join(", ") || "(none)"}`);

		// FORCED REFRESH straight at the token endpoint, as the runtime wrapper will do it (never `refreshOnly`).
		summary.refresh = "skipped: no refresh token was issued";
		const discovery = await provider.discoveryState();
		const client = await provider.clientInformation();
		if (tokens.refresh_token && discovery?.authorizationServerMetadata && client) {
			const fresh = await refreshAuthorization(discovery.authorizationServerUrl, {
				metadata: discovery.authorizationServerMetadata,
				clientInformation: client,
				resource: selectResource(serverUrl, discovery.resourceMetadata),
				fetch: loggingFetch,
				refreshToken: tokens.refresh_token,
			});
			for (const value of [fresh.access_token, fresh.refresh_token]) if (value) secrets.add(value);
			// The runtime auth provider's job; done here so the store holds the result, as it would after a real refresh.
			await provider.saveTokens(fresh);
			summary.refresh = `ok, expires_in ${fresh.expires_in ?? "(none)"}, refresh token ${
				fresh.refresh_token === tokens.refresh_token
					? "kept (no new one issued)"
					: "rotated (new one issued)"
			}`;
		}
	}
	summary["hosts touched"] = hostList();
	say("\n--- summary ---");
	for (const [key, value] of Object.entries(summary)) say(`${key.padEnd(18)} ${value}`);
}

try {
	await main();
} catch (error) {
	say(
		`FAILED: ${error instanceof Error ? error.message : String(error)}\nhosts touched: ${hostList()}`,
	);
	process.exitCode = 1;
}
