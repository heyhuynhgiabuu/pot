#!/usr/bin/env node
// Manual spike for the Google apps (docs/google-design.md, slice 0, the gate for slice A): one real sign-in per app with
// the owner's own Personal-mode client and a read-only scope, then `tools/list` and one read call on Google's MCP server,
// then one forced refresh. It uses the static-client path slice A will build on: pi-mcp's public `startAuthorization`,
// `exchangeAuthorizationCode` and `refreshAuthorization` with fixed Google metadata, no discovery and no registration
// (`pi-mcp/dist/oauth/flow.d.ts:72-98`). No server, no pi-bot route, nothing stored. Every request goes through one fetch
// that records its host and status (https only, no redirects followed, 15 s each). The client secret, the code and every
// token are NEVER printed: each line goes through `say`, which redacts every value seen so far. The read call prints only
// the shape of the answer (item count, types, text length), never mail, events or file contents.
// Exit 0 when it ran (also with an empty stdin), 1 on failure, 2 on wrong arguments.
//   node scripts/google-spike.ts <gmail|calendar|drive|sheets> <https-redirect-url> [v1|v1self]
// stdin, one per line: the client ID, the client secret, then the address-bar URL after sign-in.
import { createInterface } from "node:readline";
import {
	McpClient,
	type McpFetch,
	StreamableHttpTransport,
	type Tool,
} from "@earendil-works/pi-mcp";
import {
	type AuthorizationServerMetadata,
	exchangeAuthorizationCode,
	type OAuthClientInformationMixed,
	refreshAuthorization,
	responseFromRedirectUrl,
	startAuthorization,
} from "@earendil-works/pi-mcp/oauth";

/** The four apps (docs/google-design.md §2): Google's MCP host and the read-only scope pi-bot would ask for. */
const APPS = {
	gmail: {
		host: "gmailmcp.googleapis.com",
		scope: "https://www.googleapis.com/auth/gmail.readonly",
	},
	calendar: {
		host: "calendarmcp.googleapis.com",
		scope: "https://www.googleapis.com/auth/calendar.readonly",
	},
	drive: {
		host: "drivemcp.googleapis.com",
		scope: "https://www.googleapis.com/auth/drive.readonly",
	},
	sheets: {
		host: "sheetsmcp.googleapis.com",
		scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
	},
} as const;

/** Google's fixed OAuth metadata (accounts.google.com/.well-known/openid-configuration), so nothing is discovered. */
const GOOGLE: AuthorizationServerMetadata = {
	issuer: "https://accounts.google.com",
	authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
	token_endpoint: "https://oauth2.googleapis.com/token",
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
	token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
	grant_types_supported: ["authorization_code", "refresh_token"],
};

/** The client secret, the authorization code, every token: never printed. */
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
		"usage: node scripts/google-spike.ts <gmail|calendar|drive|sheets> <https-redirect-url> [v1|v1self]\n" +
			"stdin, one per line: client ID, client secret, then the address-bar URL after sign-in",
	);
	process.exit(2);
}

/** Hosts touched in order of first contact, each with its request count. */
const hosts = new Map<string, number>();
const hostList = () =>
	[...hosts].map(([host, count]) => `${host} (${count})`).join(", ") || "(none)";
/** Non-2xx answers with their auth challenge, which names a missing scope if Google wants more than we asked for. */
const refusals: string[] = [];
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
	if (!response.ok) {
		const challenge = response.headers.get("www-authenticate");
		refusals.push(
			`${url.host}${url.pathname} ${response.status}${challenge ? ` www-authenticate: ${challenge}` : ""}`,
		);
	}
	return response;
};

async function main(): Promise<void> {
	const [name, redirectArg, variantArg = "v1"] = process.argv.slice(2);
	if (name === undefined || !Object.hasOwn(APPS, name)) usage();
	const app = APPS[name as keyof typeof APPS];
	const redirect = URL.parse(redirectArg ?? "");
	if (redirect?.protocol !== "https:" || redirect.hash || redirect.username || redirect.password)
		usage();
	if (variantArg !== "v1" && variantArg !== "v1self") usage();
	const serverUrl = `https://${app.host}/mcp/${variantArg}`;
	const redirectUrl = redirect.href;
	say(`spike: ${name} at ${serverUrl}, scope ${app.scope}, redirect ${redirectUrl}`);

	const lines = input[Symbol.asyncIterator]();
	const next = async (): Promise<string> => {
		for (;;) {
			const { value, done } = await lines.next();
			if (done) return "";
			if (value.trim()) return value.trim();
		}
	};
	say("Paste the client ID, then Enter:");
	const clientId = await next();
	say(
		"Paste the client secret, then Enter (your terminal shows it as you paste; the script never prints it):",
	);
	const clientSecret = await next();
	if (!clientId || !clientSecret) {
		say("stdin ended before the client ID and secret: nothing was sent.");
		return;
	}
	secrets.add(clientSecret);
	const client: OAuthClientInformationMixed = { client_id: clientId, client_secret: clientSecret };

	// START: fixed metadata, the owner's client; offline + consent so Google issues a refresh token every time.
	const state = crypto.randomUUID();
	const { authorizationUrl, codeVerifier } = await startAuthorization(GOOGLE.issuer, {
		metadata: GOOGLE,
		clientInformation: client,
		redirectUrl,
		scope: app.scope,
		state,
	});
	authorizationUrl.searchParams.set("access_type", "offline");
	authorizationUrl.searchParams.set("prompt", "consent");
	secrets.add(codeVerifier);
	say(`\nAuthorize URL (open it, sign in, allow):\n${authorizationUrl.href}`);
	say("\nPaste the address-bar URL you land on here, then press Enter (Ctrl-D stops):\n");

	const summary: Record<string, string> = { variant: variantArg };
	const pasted = await next();
	if (pasted === "") {
		say("stdin was empty: nothing was exchanged, no token exists.");
	} else {
		// FINISH: pi-mcp checks origin + pathname + state; Google may or may not send `iss` (RFC 9207), so report it.
		const response = responseFromRedirectUrl(pasted, { state, redirectUrl });
		secrets.add(response.code);
		summary["iss in redirect"] = response.iss ?? "(none)";
		if (response.iss !== undefined && response.iss !== GOOGLE.issuer)
			fail(`the redirect names issuer ${response.iss}, not ${GOOGLE.issuer}`);
		const tokens = await exchangeAuthorizationCode(GOOGLE.issuer, {
			metadata: GOOGLE,
			clientInformation: client,
			code: response.code,
			codeVerifier,
			redirectUrl,
			fetch: loggingFetch,
		});
		for (const value of [tokens.access_token, tokens.refresh_token]) if (value) secrets.add(value);
		Object.assign(summary, {
			"granted scope": tokens.scope ?? "(not in the token response)",
			expires_in: String(tokens.expires_in ?? "(none)"),
			"has refresh token": tokens.refresh_token ? "yes" : "no",
		});

		// The MCP server with the bearer, over streamable HTTP, no server-to-client stream.
		const mcp = new McpClient({ name: "pi-bot-google-spike", version: "0" });
		const transport = new StreamableHttpTransport({
			url: serverUrl,
			fetch: loggingFetch,
			authProvider: { token: async () => tokens.access_token },
			openGetStream: false,
		});
		try {
			await mcp.connect(transport);
			const tools = await mcp.listTools();
			summary["tool count"] = String(tools.length);
			say(`\ntools (${tools.length}):`);
			for (const tool of tools) say(`  ${describe(tool)}`);
			// One read call: only a tool Google marks read-only that needs no argument, so `{}` is a whole, safe call.
			const probe = tools.find(
				(tool) => tool.annotations?.readOnlyHint === true && required(tool).length === 0,
			);
			if (!probe) summary["read call"] = "skipped: no read-only tool without required arguments";
			else {
				const result = await mcp.callTool(probe.name, {});
				const types = result.content.map((item) => item.type);
				const textLength = result.content.reduce(
					(sum, item) => sum + (item.type === "text" ? item.text.length : 0),
					0,
				);
				summary["read call"] =
					`${probe.name}: ${result.isError ? "error" : "ok"}, ${types.length} item(s) [${[...new Set(types)].join(", ")}], ${textLength} text chars`;
			}
		} finally {
			await mcp.close().catch(() => {});
		}

		// FORCED REFRESH at the token endpoint, as the runtime will do it.
		summary.refresh = "skipped: no refresh token was issued";
		if (tokens.refresh_token) {
			const fresh = await refreshAuthorization(GOOGLE.issuer, {
				metadata: GOOGLE,
				clientInformation: client,
				refreshToken: tokens.refresh_token,
				fetch: loggingFetch,
			});
			for (const value of [fresh.access_token, fresh.refresh_token]) if (value) secrets.add(value);
			summary.refresh = `ok, expires_in ${fresh.expires_in ?? "(none)"}, refresh token ${
				fresh.refresh_token === undefined || fresh.refresh_token === tokens.refresh_token
					? "kept (no new one issued)"
					: "rotated (new one issued)"
			}`;
		}
	}
	summary["hosts touched"] = hostList();
	summary.refusals = refusals.join(" | ") || "(none)";
	say("\n--- summary ---");
	for (const [key, value] of Object.entries(summary)) say(`${key.padEnd(18)} ${value}`);
}

/** One line per tool: name, read-only or write as Google labels it, and the required arguments. */
function describe(tool: Tool): string {
	const hint = tool.annotations?.readOnlyHint;
	const kind = hint === true ? "read" : hint === false ? "write" : "unlabelled";
	const args = required(tool);
	return `${tool.name} [${kind}]${args.length ? ` requires ${args.join(", ")}` : ""}`;
}

function required(tool: Tool): string[] {
	const list = tool.inputSchema.required;
	return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
}

// Closed in `finally`: an open interface on a terminal keeps the process alive after the summary.
const input = createInterface({ input: process.stdin });
try {
	await main();
} catch (error) {
	say(
		`FAILED: ${error instanceof Error ? error.message : String(error)}\nhosts touched: ${hostList()}\nrefusals: ${refusals.join(" | ") || "(none)"}`,
	);
	process.exitCode = 1;
} finally {
	input.close();
}
