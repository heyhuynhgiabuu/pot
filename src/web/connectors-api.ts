// HTTP side of the MCP connectors (docs/connectors-design.md slice 4): the owner's servers, the credential behind each
// account of a server, a server's tools, and the connectors a bot uses. Every decision lives in core (connectors.ts,
// connector-servers.ts, connector-vault.ts, bots.ts `setBotConnectors`); this file is the HTTP shape. No UI here.
//
// Rules for every route below:
//  - Session, Origin and JSON checks are the router's (app.ts), exactly as for every other route; the one session is the
//    owner, so each route is owner-only.
//  - A secret travels INTO `PUT .../credentials/...` and nowhere out: no response, error message or bot DTO carries one,
//    and the bot record keeps only the account's id. Error text from a failed connection is already redacted by core.
//  - Bodies are strict: an unknown field is a 400, never silently dropped (a client that sent a static `headers` object
//    must hear that it was not stored).

import { botBySlug, listBots, setBotConnectors, UnknownBotError } from "../core/bots.ts";
import { type ConnectorAuth, connectorOrigin } from "../core/connector-auth.ts";
import {
	ConnectorServerConflictError,
	ConnectorServerError,
	parseServerEntry,
} from "../core/connector-servers.ts";
import { ConnectorSecretError, DEFAULT_ACCOUNT, isValidAccount } from "../core/connector-vault.ts";
import {
	ConnectorNeedsCredentialError,
	type ConnectorServerConfig,
	type ConnectorStatus,
	type ConnectorToolInfo,
	UnknownConnectorError,
} from "../core/connectors.ts";
import {
	type ConnectorRecord,
	connectorAccount,
	parseConnectorRecord,
	validateConnectorList,
} from "../core/connectors-store.ts";
import type { BotHarness } from "../core/harness.ts";
import {
	CONNECTOR_PRESETS,
	presetCatalogDto,
	presetServerName,
} from "../shared/connector-presets.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

/** A credential is a token or an API key: nothing legitimate is longer. */
export const MAX_SECRET_CHARS = 4096;
/** The credential and server bodies are tiny; the router refuses anything bigger before reading it. */
export const CONNECTOR_BODY_LIMIT = 16 * 1024;
/** A bot uses a handful of servers; more is a mistake or an attack on the registry. */
const MAX_CONNECTORS_PER_BOT = 20;
const MAX_TOOLS_PER_CONNECTOR = 500;
const MAX_TOOL_NAME_CHARS = 128;
const CONNECTOR_FIELDS: readonly string[] = ["server", "tools", "account"];

/**
 * How a server authenticates, as the wire spells it: one word per `ConnectorAuth` kind (a new kind that forgets this map
 * does not compile). Both OAuth kinds answer `mcp-oauth`: on the wire the word means "the app's sign-in", and the choice
 * between a discovered client and the owner's fixed one (docs/google-design.md D6) touches no typed credential.
 */
const SERVER_KINDS: Record<ConnectorAuth["kind"], "bearer" | "api-key" | "mcp-oauth"> = {
	bearer: "bearer",
	apiKey: "api-key",
	basic: "api-key",
	"mcp-oauth": "mcp-oauth",
	"static-oauth": "mcp-oauth",
};

/** A configured server as the wire shows it: where it is, how it authenticates, never a secret. */
function serverDto(config: ConnectorServerConfig) {
	return {
		name: config.name,
		origin: connectorOrigin(config.url),
		requiresCredential: config.auth !== undefined,
		kind: config.auth === undefined ? null : SERVER_KINDS[config.auth.kind],
		...(config.auth?.kind === "apiKey" ? { header: config.auth.header } : {}),
	};
}

/** The servers the owner's client sees in `servers` and may add credentials to: every one but catalog presets and App Packs. */
function ownServers(bot: BotHarness): readonly ConnectorServerConfig[] {
	return bot.connectors
		.servers()
		.filter((known) => known.preset === undefined && known.appPack === undefined);
}

/** The configured server called `name`, or 404. */
function serverNamed(bot: BotHarness, name: string): ConnectorServerConfig {
	const config = bot.connectors.servers().find((known) => known.name === name);
	if (!config) throw new HttpError(404, `unknown server ${JSON.stringify(name)}`);
	return config;
}

/**
 * An app's server takes no typed credential: its token is the sign-in's (409, before anything is read or written).
 * `instead` says what the owner does: sign in to the app, or disconnect it.
 */
function refuseOAuthCredential(
	server: string,
	config: ConnectorServerConfig,
	instead: string,
): void {
	if (config.auth?.kind === "mcp-oauth" || config.auth?.kind === "static-oauth")
		throw new HttpError(409, `${server} takes no credential: ${instead}`);
}

/** The account of a request (path or query): absent = "default", anything that is not a valid account id = 400. */
function accountOf(value: string | null | undefined): string {
	if (value === undefined || value === null) return DEFAULT_ACCOUNT;
	if (!isValidAccount(value))
		throw new HttpError(
			400,
			'the account must be 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit',
		);
	return value;
}

/** Refuse every field of `body` that is not in `allowed`. */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[], what: string): void {
	for (const field of Object.keys(body))
		if (!allowed.includes(field))
			throw new HttpError(
				400,
				`unknown field ${JSON.stringify(field)}: ${what} takes ${allowed.join(", ")}`,
			);
}

/**
 * `GET /api/connectors/servers`: `{ servers, statuses, presets }`. `servers` = every configured server but the catalog's apps, `{ name, origin,
 * requiresCredential, kind: "bearer" | "api-key" | "mcp-oauth" | null, header? }` (`header` = the api-key header's NAME);
 * the apps a bot may also enable are the catalog's `presets`, which the client already lists.
 * `statuses` = per bot slug, what each of its connectors can do now: `{ server, account, state: "ready" | "needs-credential" |
 * "reconnect" | "needs-setup" | "unavailable", detail?, activationUrl? }` (the last two fields are Google's, §5: a refused
 * client and a service that is off); only bots that have connectors are listed. `presets` = the app catalog
 * (docs/app-catalog-design.md §2, PR A, PR C): `{ id, label, description, icon, allowWrite, readTools?, developer, category,
 * website, state: "not-connected" | "unavailable", reason?, connected }` (`website` is a bare host for display, never a
 * request target) — never a URL, an origin or anything a request could be sent to.
 */
export async function connectorServersApi(bot: BotHarness): Promise<ApiResult> {
	const statuses: Record<string, readonly ConnectorStatus[]> = {};
	for (const record of await listBots(bot.harness))
		if ((record.connectors ?? []).length > 0)
			statuses[record.slug] = bot.connectors.status(record.slug);
	const servers = ownServers(bot);
	return {
		status: 200,
		json: {
			servers: servers.map(serverDto),
			statuses,
			// The catalog is built from the NAMES of the other servers: the apps' own entries (`app-<id>`, flagged `preset`) do
			// not take their own name, and no URL comes out.
			presets: await Promise.all(
				presetCatalogDto(servers.map((known) => known.name)).map(async (preset) => {
					// Connected OAuth accounts in the vault: only the ids, never a token. An unreadable vault reads as none.
					const accounts = await bot.connectors.vault
						.listOAuthAccounts(presetServerName(preset.id))
						.catch(() => [] as string[]);
					return {
						...preset,
						connected: accounts.length > 0,
						accounts,
					};
				}),
			),
		},
	};
}

/**
 * `POST /api/connectors/servers { name, url, kind?, header? }`: add a server (nothing is contacted yet). `url` is https, or
 * http on this machine; `kind` is `"bearer"` or `"api-key"` (absent = no credential); `header` is the NAME of the api-key
 * header (default `x-api-key`). No headers with values, no secret, no userinfo, query or fragment in the URL: all 400,
 * like a name the app catalog keeps (`app-todoist`, `app-notion`, `app-linear`). 409 when the name is taken. 201 → `{ server }`.
 */
export async function addConnectorServerApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	try {
		const config = await bot.connectors.addServer(parseServerEntry(body));
		return { status: 201, json: { server: serverDto(config) } };
	} catch (error) {
		if (error instanceof ConnectorServerConflictError) throw new HttpError(409, error.message);
		if (error instanceof ConnectorServerError) throw new HttpError(400, error.message);
		throw error;
	}
}

/**
 * `DELETE /api/connectors/servers/:server`: remove a server the owner added, and every credential stored for it. 404 for
 * an unknown server (the install's own servers cannot be removed here either), 409 while a bot still uses it. 200 → `{ removed }`.
 */
export async function removeConnectorServerApi(bot: BotHarness, name: string): Promise<ApiResult> {
	try {
		if (!(await bot.connectors.removeServer(name)))
			throw new HttpError(404, `unknown server ${JSON.stringify(name)}`);
		return { status: 200, json: { removed: name } };
	} catch (error) {
		if (error instanceof ConnectorServerConflictError) throw new HttpError(409, error.message);
		throw error;
	}
}

/**
 * `PUT /api/connectors/credentials/:server/:account { secret }`: store the secret for one account of a server, then rebuild
 * every bot connector that uses it (`connectors.refresh`). The only field is `secret` (a string, trimmed, no whitespace
 * inside, at most 4096 characters). The answer is `{ server, account, stored: true }`: the secret is never echoed. 404
 * unknown server, 400 for a bad account or secret, 409 for a server that takes no credential (an app's sign-in is not typed
 * in here: its server answers 409 too, and nothing is written).
 */
export async function putConnectorCredentialApi(
	bot: BotHarness,
	server: string,
	account: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const config = serverNamed(bot, server);
	const id = accountOf(account);
	refuseOAuthCredential(server, config, "its token comes from the app's sign-in (Connect apps)");
	if (!config.auth) throw new HttpError(409, `${server} takes no credential`);
	onlyFields(body, ["secret"], "a credential");
	const { secret } = body;
	if (typeof secret !== "string") throw new HttpError(400, '"secret" must be a string');
	if (secret.length > MAX_SECRET_CHARS)
		throw new HttpError(400, `"secret" is longer than ${MAX_SECRET_CHARS} characters`);
	// The write and the rebuild are one step in the change queue (review m1): a PATCH installing this bot's connector
	// cannot land between them, so the refresh always rebuilds from the record that exists after the commit.
	await bot.connectors.exclusive(async () => {
		try {
			await bot.connectors.vault.write(server, id, secret); // its messages never quote the value
		} catch (error) {
			// A refused VALUE is the owner's input (400); anything else is the store failing (500), not their mistake
			// (review m3). The message is ours and never quotes the secret.
			if (error instanceof ConnectorSecretError) throw new HttpError(400, error.message);
			process.stderr.write(
				`pi-bot connectors: could not store the credential for ${server}: ${error instanceof Error ? error.message : error}\n`,
			);
			throw new HttpError(500, "the credential could not be stored");
		}
		await bot.connectors.refresh(server, id);
	});
	return { status: 200, json: { server, account: id, stored: true } };
}

/**
 * `DELETE /api/connectors/credentials/:server/:account`: forget one account's secret, then rebuild the connectors that used
 * it (they report "needs credential" and offer no tool). 404 for an unknown server or an account with nothing stored; 409 for
 * an app's server (its grant goes through Disconnect, never through a typed credential).
 */
export async function deleteConnectorCredentialApi(
	bot: BotHarness,
	server: string,
	account: string,
): Promise<ApiResult> {
	const config = serverNamed(bot, server);
	refuseOAuthCredential(server, config, "disconnect the app instead (Connect apps)");
	const id = accountOf(account);
	const held = await bot.connectors.vault.read(server, id);
	if (held.state === "error") throw new HttpError(500, "the connector vault could not be read");
	if (held.state === "missing")
		throw new HttpError(
			404,
			`no credential is stored for account ${JSON.stringify(id)} of ${server}`,
		);
	await bot.connectors.exclusive(async () => {
		await bot.connectors.vault.remove(server, id);
		await bot.connectors.refresh(server, id);
	});
	return { status: 200, json: { server, account: id, removed: true } };
}

/**
 * A server that failed to answer, as the owner's client sees it (review M1): a generic sentence and the status, never the
 * remote body. A server's error page can echo the request it was sent (including a header), it is text we did not write,
 * and it travels to a browser and to whatever reads the response. The redacted detail goes to stderr only, where the
 * owner's own log already is (`connectors.ts` redacts before it rethrows).
 */
function remoteFailure(what: string, server: string, error: unknown): HttpError {
	const detail = error instanceof Error ? error.message : String(error);
	process.stderr.write(`pi-bot connectors: could not ${what} ${server}: ${detail}\n`);
	return new HttpError(
		502,
		`${server} did not answer: could not ${what} it (the details are in the server's log)`,
	);
}

/** A tool as the settings screen lists it: its own name, and the words the server gave it. */
function toolDto(tool: ConnectorToolInfo) {
	return {
		name: tool.name,
		...(tool.title === undefined ? {} : { title: tool.title }),
		...(tool.description === undefined ? {} : { description: tool.description }),
	};
}

/**
 * `GET /api/connectors/servers/:server/tools[?account=<id>]`: connect to the server as that account and list its tools,
 * grouped by the setting a NEW record pre-fills: `{ server, account, read: [...], write: [...] }`. Only a tool that says
 * `readOnlyHint` and nothing worse is under `read`; unknown, destructive and open-world tools are under `write` (the
 * owner decides; the hint is untrusted). A catalog app (`app-<id>`) is grouped by the catalog's own read list instead of its
 * hints. 404 unknown server, 400 bad account, 409 when the account has no usable credential, 502 when the server cannot be reached.
 */
export async function connectorToolsApi(
	bot: BotHarness,
	server: string,
	url: URL,
): Promise<ApiResult> {
	serverNamed(bot, server);
	const account = accountOf(url.searchParams.get("account"));
	let tools: readonly ConnectorToolInfo[];
	try {
		tools = await bot.connectors.catalog(server, account);
	} catch (error) {
		if (error instanceof ConnectorNeedsCredentialError) throw new HttpError(409, error.message);
		throw remoteFailure("read the tools of", server, error);
	}
	return {
		status: 200,
		json: {
			server,
			account,
			read: tools.filter((tool) => tool.mode === "read").map(toolDto),
			write: tools.filter((tool) => tool.mode !== "read").map(toolDto),
		},
	};
}

/**
 * The `connectors` field of `PATCH /api/bots/:slug`, CHECKED but not applied (review M2): the shape, a configured server,
 * each tool setting `"read"`/`"allow"`/`"review"`/`"write"`/`"off"`, and — when the server can list its tools — each tool must be one it lists.
 * Only tools in the catalog's read group may use `"read"` (safe replay); other Always-allow tools use `"allow"`.
 * When the catalog cannot be read, only tools already stored as `"read"` for this bot/server/account retain safe replay.
 * New unverified `"read"` settings are 409; other modes can be saved before a credential exists (`needs-credential`).
 * Nothing is written here, so the caller can refuse the whole request before it commits another field: a bad list must not
 * leave a renamed or pinned bot behind. 400 for a malformed list, an unknown (or just removed) server, or an unknown tool;
 * 409 for an unverified new read setting; other unreachable-server failures remain 502.
 */
export async function prepareBotConnectors(
	bot: BotHarness,
	value: unknown,
	slug: string,
): Promise<ConnectorRecord[]> {
	if (!Array.isArray(value) || value.length > MAX_CONNECTORS_PER_BOT)
		throw new HttpError(
			400,
			`"connectors" must be a list of at most ${MAX_CONNECTORS_PER_BOT} connectors`,
		);
	const records: ConnectorRecord[] = [];
	for (const item of value) {
		if (typeof item === "object" && item !== null && !Array.isArray(item))
			for (const field of Object.keys(item))
				if (!CONNECTOR_FIELDS.includes(field))
					throw new HttpError(
						400,
						`unknown field ${JSON.stringify(field)}: a connector takes ${CONNECTOR_FIELDS.join(", ")}`,
					);
		try {
			const record = parseConnectorRecord(item);
			if (!bot.connectors.servers().some((known) => known.name === record.server))
				throw new Error(`unknown server ${JSON.stringify(record.server)}`);
			const tools = Object.keys(record.tools);
			if (
				tools.length > MAX_TOOLS_PER_CONNECTOR ||
				tools.some((tool) => tool === "" || tool.length > MAX_TOOL_NAME_CHARS)
			)
				throw new Error(
					`connector ${JSON.stringify(record.server)}: at most ${MAX_TOOLS_PER_CONNECTOR} tools, each named in 1 to ${MAX_TOOL_NAME_CHARS} characters`,
				);
			records.push(record);
		} catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : "bad connector");
		}
	}
	try {
		validateConnectorList(records);
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : "bad connectors");
	}
	const current = await botBySlug(bot.harness, slug);
	if (!current) throw new HttpError(404, `unknown bot ${JSON.stringify(slug)}`);
	const serverConfigs = bot.connectors.servers();
	// Safe replay requires a catalog read classification or a previously stored read setting, never just owner intent.
	for (const record of records) {
		if (Object.keys(record.tools).length === 0) continue;
		const config = serverConfigs.find((known) => known.name === record.server);
		const preset = config?.preset
			? CONNECTOR_PRESETS.find((one) => one.id === config.preset)
			: undefined;
		const previous = current.connectors?.find(
			(entry) =>
				entry.server === record.server && connectorAccount(entry) === connectorAccount(record),
		);
		// Only a new mode other than "read"/"off" is refused: every save resends all of a bot's connectors, and a stored
		// mode (e.g. a template import tightening reads to "write") must not block saving an unrelated app.
		if (preset && !preset.allowWrite) {
			for (const [tool, mode] of Object.entries(record.tools)) {
				if (mode !== "read" && mode !== "off" && previous?.tools[tool] !== mode)
					throw new HttpError(
						400,
						`${record.server} is read-only: tool ${JSON.stringify(tool)} can only use "read" or "off", not ${JSON.stringify(mode)}.`,
					);
			}
		}
		let listed: readonly ConnectorToolInfo[];
		try {
			listed = await bot.connectors.catalog(record.server, connectorAccount(record));
		} catch (error) {
			const reads = Object.entries(record.tools).filter(([, mode]) => mode === "read");
			const unverified = reads.find(([tool]) => previous?.tools[tool] !== "read");
			if (unverified)
				throw new HttpError(
					409,
					`Cannot verify that ${record.server}'s tool ${JSON.stringify(unverified[0])} is read-only because its tools could not be listed. Connect the app and try again, or use "allow" for Always allow, "review" for Auto-review, "write" for Ask, or "off" for Never.`,
				);
			if (error instanceof ConnectorNeedsCredentialError) continue;
			throw remoteFailure("read the tools of", record.server, error);
		}
		for (const [tool, mode] of Object.entries(record.tools)) {
			const known = listed.find((entry) => entry.name === tool);
			if (!known) throw new HttpError(400, `${record.server} has no tool ${JSON.stringify(tool)}`);
			if (mode === "read" && known.mode !== "read")
				throw new HttpError(
					400,
					`${record.server}'s tool ${JSON.stringify(tool)} is not read-only. Use "allow" for Always allow, "review" for Auto-review, "write" for Ask, or "off" for Never.`,
				);
		}
	}
	return records;
}

/**
 * Store a checked list (`prepareBotConnectors`) as the bot's connectors — the list REPLACES the bot's: `[]` = none. Call it
 * LAST, after the request's other fields are committed and inside `connectors.exclusive`, so no server can be removed and
 * no credential written between the check and this write.
 */
export async function applyBotConnectors(
	bot: BotHarness,
	slug: string,
	records: readonly ConnectorRecord[],
): Promise<void> {
	try {
		await setBotConnectors(bot, slug, records);
	} catch (error) {
		throw new HttpError(
			502,
			`could not set up the connectors: ${error instanceof Error ? error.message : "unknown error"}`,
		);
	}
}

/**
 * `POST /api/bots/:slug/connectors/retry { server? }`: retry one connector (`server`) or all `"unavailable"`
 * connectors of bot `slug`, cancelling any pending background retry timer for them first. 404 for an unknown bot or
 * unattached server, 400 for an unknown field or non-string/empty `server`. 200 → `{ statuses }`.
 */
export async function retryBotConnectorsApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const current = await botBySlug(bot.harness, slug);
	if (!current) throw new HttpError(404, `unknown bot ${JSON.stringify(slug)}`);
	onlyFields(body, ["server"], "a connector retry");
	let server: string | undefined;
	if ("server" in body) {
		if (typeof body.server !== "string" || body.server.trim() === "")
			throw new HttpError(400, '"server" must be a non-empty string');
		server = body.server;
	}
	try {
		const statuses = await bot.connectors.retry(slug, server);
		return { status: 200, json: { statuses } };
	} catch (error) {
		if (error instanceof UnknownBotError || error instanceof UnknownConnectorError) {
			throw new HttpError(404, error.message);
		}
		throw error;
	}
}
