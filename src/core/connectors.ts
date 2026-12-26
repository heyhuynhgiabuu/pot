// MCP connectors, slice 2 (docs/connectors-design.md decisions B-D): the adapter that turns one MCP server's tools into
// pi-durable tools, and the gate that keeps every write behind an approval card.
//
// Shape of a connector, end to end:
//  1. The bot record lists the servers it may use with the owner's per-tool setting ("read" | "write" | "off",
//     bots.ts `BotRecord.connectors`, absent = none). Nothing else about a connector is stored there (decision A).
//  2. `setBotConnectors` (bots.ts) connects to the server, INSTALLS one extension per (bot, server) in the registry and
//     selects `codemode` and that extension in the bot's own conversation and in every room conversation it joined. A tool
//     set to "off" stays out of those conversations through their `tools: { remove }`.
//  3. Each MCP tool becomes a `defineTool` with `callers: ["tools"]` only (decision C: code mode is the one visible tool),
//     so the model never sees it and a script reaches it as `tools.mcp__<server>__<tool>({...})`. A read tool replays
//     "safe"; a write tool keeps the default "unsafe" (decision D5).
//  4. That SAME extension carries the gate: its `beforeTool` hook (`gateHookFor`, ONE implementation per server) runs for model-issued
//     AND nested calls (pi-durable `ToolHookCall.parent`, harness/types.d.ts:1087-1110), so a script cannot get around it,
//     and a conversation cannot select the tools without the gate — the two are one extension (the review's MINOR 4). The
//     hook looks the call up in the bot's record, lets a "read" through, and for a "write" consumes a one-shot grant or
//     raises an approval card and blocks with a reason the model can read (decisions D1-D4).
//
// Fail closed, deliberately: a conversation that is not a registered bot, a tool the record does not name, a tool set to
// "off", arguments too complex to hash and show on a card, or an error inside the hook all end as a blocked call, never as
// an allowed one. A bot with no connector selects no connector extension at all, so its offered tools are untouched
// (test/extension-pin.test.ts).
//
// Slice 3 settles the limit the review found in slice 2 (Note 1): MCP clients are keyed by SERVER **+ ACCOUNT**, not by
// server. A bot's connector names an account (`ConnectorRecord.account`, absent = "default"; never a secret), so two bots
// that use different accounts of one server share neither client nor token, while two bots on the SAME account still share
// one connection (one handshake, one set of tools). The credential itself lives in the vault (`connector-vault.ts`) and is
// read per request by the `authProvider`/gated fetch of that connection (`connector-auth.ts`), so it reaches neither the
// model, a code mode script nor the VM, and a rotation takes effect on the next call.
//
// A missing or unreadable credential fails closed: the server gets no client at all, so no tool is installed, and the
// bot's connector reports "needs credential" (`status`) for a UI to show. That is NOT a failed change: the record is
// saved (the owner's intent), only its tools stay absent until the vault holds the secret. A server that cannot be
// REACHED, by contrast, still fails the change as in slice 2.
//
// Still open after slice 3: a server's tool list is read once at connect and kept until the last bot using that account
// drops it (a restart, or `refresh` after a credential change, re-reads it).
//
// API surface used (pi-durable 1.6.1 / pi-mcp 1.6.1): `hook(ToolTask, { beforeTool })` (harness/types.d.ts:1099-1110),
// `defineTool` `callers` (harness/types.d.ts:366-371), `createCodemodeExtension` (codemode/codemode.d.ts:157-172),
// `ToolTaskInput` carries nested arguments and `NestedCallDoc` retires with the caller (harness/tool.d.ts:9–23,70–75).
// `McpClient.connect/listTools/callTool` (pi-mcp client.d.ts), `StreamableHttpTransport` with a pluggable `fetch` and
// `authProvider` (pi-mcp transports/streamable-http.d.ts:26-36), `createMcpToolName`/`mcpNamespace`, `normalizeMcpInputSchema`,
// `toLlmContent`. `@earendil-works/pi-codemode` is pinned directly in package.json at the same exact version as pi-durable.
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { discover } from "@earendil-works/pi-codemode/discovery";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type {
	Agent,
	EntryRecord,
	Extension,
	Harness,
	HookApi,
	JsonObject,
	ToolHookCall,
	ToolNamespace,
	ToolRegistration,
	ToolTaskInput,
} from "@earendil-works/pi-durable";
import {
	defineExtension,
	defineTool,
	hook,
	LiveDoc,
	NestedCallDoc,
	section,
	ToolTask,
	UserEntry,
} from "@earendil-works/pi-durable";
import type { CodemodeToolDetails } from "@earendil-works/pi-durable/codemode";
import {
	CODEMODE_TOOL_NAME,
	createCodemodeExtension,
	DEFAULT_CODEMODE_INLINE_BUDGET,
	discoveryCatalog,
} from "@earendil-works/pi-durable/codemode";
import type {
	CallToolResult,
	ContentBlock,
	LlmContent,
	McpFetch,
	Tool as McpTool,
} from "@earendil-works/pi-mcp";
import {
	McpAuthRequiredError,
	McpClient,
	McpHttpError,
	mcpNamespace,
	StreamableHttpTransport,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import type { AuthorizationServerMetadata } from "@earendil-works/pi-mcp/oauth";
import type {
	AppPackSummaryDto,
	HttpDeclarativeAppPackManifest,
	HttpScriptAppPackManifest,
} from "../shared/app-pack-types.ts";
import {
	CONNECTOR_PRESETS,
	type ConnectorAppId,
	type ConnectorPreset,
	presetByServerName,
	presetServerName,
} from "../shared/connector-presets.ts";
import { GOOGLE_CLIENT_MISSING_TEXT, googleApiFailure } from "../shared/google-errors.ts";
import { buildDeclarativeAppExtension, formatUntrustedMcpData } from "./app-http.ts";
import { type AppPackStore, type LoadedAppPack, loadBundledMcpPresets } from "./app-packs.ts";
import { buildScriptAppExtension, createAppWorkerPool } from "./app-script.ts";
import { checkDenialBreaker, denialBreakerBlockText } from "./approval-breaker.ts";
import { type Approval, ApprovalDecisionSignal, listApprovals } from "./approval-store.ts";
import type { Approvals } from "./approvals.ts";
import { scrubAuthJson, scrubAuthText } from "./auth-content-scrub.ts";
import {
	type BotRecord,
	botBySlug,
	botForConversation,
	listBots,
	UnknownBotError,
	withBotLock,
} from "./bots.ts";
import type { ConnectorAuth } from "./connector-auth.ts";
import {
	connectorOrigin,
	createConnectorAuthProvider,
	createGatedFetch,
	needsCredentialText,
	redactWith,
	redactWithAll,
} from "./connector-auth.ts";
import { argsHash, argsText, connectorGrantDir, takeConnectorGrant } from "./connector-grants.ts";
import {
	type ConnectorOAuth,
	ConnectorOAuthReconnectError,
	ConnectorOAuthSetupError,
	ConnectorOAuthUnavailableError,
	createConnectorOAuth,
} from "./connector-oauth.ts";
import type { OAuthFetchOptions } from "./connector-oauth-fetch.ts";
import {
	ConnectorServerConflictError,
	type ConnectorServerEntry,
	ConnectorServerError,
	createConnectorServerStore,
	MAX_CONNECTOR_SERVERS,
	serverConfigOf,
} from "./connector-servers.ts";
import { renderConnectorPresetSkill } from "./connector-skills.ts";
import {
	type ConnectorSecret,
	type ConnectorVault,
	createConnectorVault,
	DEFAULT_ACCOUNT,
} from "./connector-vault.ts";
import { connectorAction, keyRefusedText, resolveConnectorCall } from "./connector-words.ts";
import {
	type ConnectorRecord,
	type ConnectorToolMode,
	connectorAccount,
	connectorExtensionName,
	connectorToolName,
	normalizeConnectorToolSchema,
} from "./connectors-store.ts";
import { JobMetaDoc } from "./job-store.ts";
import {
	argsOutboundSensitive,
	detectOutboundSensitive,
	redactOutboundArgs,
} from "./outbound-pii.ts";
import { readPermissions } from "./permissions-store.ts";
import { RoutineRunDoc } from "./routine-store.ts";
import { hasRuleClaim, RULE_JUDGE_ARGS_MAX, type RuleJudge } from "./rule-judge.ts";
import { argsLookLikeSecret, looksLikeSecret, redactSecretArgs } from "./secret-guard.ts";
import { USER_ENTRY_KIND } from "./user-input.ts";
import type { DnsResolver, WebFetchFn } from "./web.ts";

/**
 * One MCP server this install may talk to. `auth` says how a bot's account authenticates it; without it the server needs
 * no credential (slice 2). The secret itself is never here: it is the vault's entry for (server, account).
 */
export type ConnectorServerConfig = {
	name: string;
	url: string;
	headers?: Record<string, string>;
	/** `bearer` = `Authorization: Bearer <secret>`; `apiKey` = a server-specific header. Absent = no auth. */
	auth?: ConnectorAuth;
	/**
	 * The catalog app this server is (`app-<id>`, connector-presets.ts). Only `createConnectors` sets it, for the apps it
	 * registers itself; a `preset` on `options.servers` is dropped, so nothing passes a server off as a catalog app.
	 */
	preset?: ConnectorAppId;
	/** The App Pack id that registered this server (bundled non-MCP or approved custom pack). */
	appPack?: string;
};

/** What a UI shows for one (bot, server): ready, or why its tools are absent (fail closed, decision D4). */
export type ConnectorStatus = {
	server: string;
	account: string;
	/**
	 * `reconnect`: an app's sign-in was refused or lost, the owner signs in again (docs/app-catalog-design.md §6).
	 * `needs-setup`: Google refuses the app's CLIENT (docs/google-design.md §5), so the owner redoes Google setup.
	 */
	state: "ready" | "needs-credential" | "reconnect" | "needs-setup" | "unavailable";
	/** One line for the UI and the log: never contains the secret (a server's error body is redacted first). */
	detail?: string;
	/**
	 * A Google service that is off for the owner's project (docs/google-design.md §5): Google's own activation URL, https
	 * only, which the app page's button opens. The only thing of a refused call's body that ever leaves core.
	 */
	activationUrl?: string;
};

/** One tool of a connected server, as `catalog()` reports it to a settings UI or a test. */
export type ConnectorToolInfo = {
	/** The server's own tool name: the key of a record's `tools`. */
	name: string;
	title?: string;
	description?: string;
	/** What a NEW record pre-fills for it: a server's `readOnlyHint` is a hint only (decision D2); a catalog app's own read list decides (§2). */
	mode: ConnectorToolMode;
};

/** Where a built extension goes: the harness's registry, which is private behind `BotHarness`. */
export type ConnectorRegistry = {
	/** Install (or replace, by name) `extension`. */
	install(extension: Extension): void;
	/** Drop the extension with this name, if it is installed. */
	uninstall(name: string): void;
};

export type ConnectorsOptions = {
	/** Owner rule judge; connector tools set Ask never consult it. */
	judge?: RuleJudge;
	/** The install's data directory: the per-bot grant files live under `<dataDir>/state/egress/<bot>`. */
	dataDir: string;
	/**
	 * The servers this install is built with; a bot's record may only name one of them. The owner adds more at run time
	 * (`addServer`), kept in `<dataDir>/state/connector-servers.json` (connector-servers.ts).
	 */
	servers?: readonly ConnectorServerConfig[];
	/** Where the per-account credentials live; default `<dataDir>/state/vault.json` (connector-vault.ts). */
	vault?: ConnectorVault;
	/** The harness clock (epoch ms); default `Date.now`. Tests pass a controllable one. */
	now?: () => number;
	/** The fetch the MCP transports use (tests: the local fake server); default each transport's own. */
	fetch?: McpFetch;
	/** Where code mode scripts run; default one `CodemodeSandbox` per install (a worker thread per script). */
	sandbox?: CodemodeSandboxBase;
	/** The socket and resolver of the app catalog's OAuth requests (connector-oauth-fetch.ts); tests inject them. */
	oauthFetch?: OAuthFetchOptions;
	/**
	 * The catalog's apps; default the shipped `CONNECTOR_PRESETS`. A test runs a `static-oauth` app (docs/google-design.md
	 * slice A) before the Google presets ship in slice B, and the apps of the install are registered from exactly this list.
	 */
	presets?: readonly ConnectorPreset[];
	/**
	 * The fixed metadata of a `static-oauth` issuer; default Google's own table (`google-oauth.ts`). The tests' fake issuer
	 * passes its own, so a sign-in never touches the network.
	 */
	metadata?: (issuer: string) => AuthorizationServerMetadata | undefined;
	/** Timeout of one MCP request, ms; default the client's own. */
	requestTimeoutMs?: number;
	/**
	 * Backoff delays (ms) before retrying an `"unavailable"` connector; default `[15_000, 60_000, 300_000]` (max 3 retries).
	 * Pass `[]` to disable automatic background retries.
	 */
	retryDelaysMs?: readonly number[];
	/**
	 * Injectable timer for background connector retries (tests pass a deterministic fake timer); default `setTimeout`
	 * with `.unref?.()`, returning a cancel function.
	 */
	setTimer?: (fn: () => void, ms: number) => () => void;
	/** Disk-backed App Pack store (bundled + owner-installed packs with SHA-256 pins). */
	appPacks?: AppPackStore;
	/** Optional DNS resolver for HTTP App Pack requests (tests inject a deterministic resolver). */
	resolveDns?: DnsResolver;
	/** The approval cards a blocked connector call raises (approvals.ts). */
	approvals: Approvals;
};

/** The MCP connectors of one install: the code mode tool, and the clients behind the per-bot tool extensions. */
export type Connectors = {
	/** The `codemode` extension: the one visible tool a connected bot gets (decision C). Selected per conversation. */
	codemode: Extension;
	/** Where a bot account's secret is stored (slice 3); a settings UI writes it, nothing reads it directly. */
	readonly vault: ConnectorVault;
	/** The app catalog's sign-in (start, finish, disconnect; connector-oauth.ts): what PR C's routes call. */
	readonly oauth: ConnectorOAuth;
	/** The catalog's apps this install runs (default the shipped presets): what a setup check walks (google-setup.ts). */
	readonly presets: readonly ConnectorPreset[];
	/**
	 * Give the connectors the open harness (they read the bot registry) and its registry (they install and drop their
	 * extensions). `openBotHarness` calls it before `resume()`.
	 */
	attach(harness: Harness, registry: ConnectorRegistry): void;
	/**
	 * Install every connector of every registered bot, connecting its servers: a restart opens with an empty registry,
	 * while the conversations still select those extension names. A server that cannot be reached is reported and its
	 * tools stay absent (fail closed); it never keeps the harness from opening. When `waitMs` is given, slow handshakes
	 * continue in the background under `withBotLock` after `waitMs` while `ToolNamespace.pending: true` holds only calls
	 * to that namespace.
	 */
	restore(options?: { waitMs?: number }): Promise<void>;
	/**
	 * Run `task` with no other server or connector change in flight (review m2, m1): `addServer`, `removeServer`, a bot's
	 * connector change (`setBotConnectors`) and a credential write plus its `refresh` all take this one queue, so a
	 * credential stored while a PATCH is still installing is seen by that PATCH or by the refresh that follows it — never
	 * lost between them, which would leave a connector with a credential and no tools until a restart.
	 */
	exclusive<T>(task: () => Promise<T>): Promise<T>;
	/** Every server a record may name: the install's own, the ones the owner added, then the catalog's apps (flagged `preset`). */
	servers(): readonly ConnectorServerConfig[];
	/**
	 * Add a server the owner entered (already `parseServerEntry`-checked): stored in the owner's file and known to code mode
	 * at once. Throws `ConnectorServerConflictError` when the name is taken, and `ConnectorServerError` for a name the app
	 * catalog keeps (`app-todoist`, `app-notion`, `app-linear`; connector-presets.ts).
	 */
	addServer(entry: ConnectorServerEntry): Promise<ConnectorServerConfig>;
	/**
	 * Remove a server the owner added, with every account's secret in the vault (a server of the same name added later at
	 * another address must not inherit them). False when `name` is not one of the owner's servers; throws
	 * `ConnectorServerConflictError` while a bot's record still names it.
	 */
	removeServer(name: string): Promise<boolean>;
	/**
	 * Connect to `server` (as `account`, default "default") and list its tools with the mode a NEW record pre-fills
	 * (decision D2). Throws on failure, including a missing credential (a list nobody could call is not worth showing).
	 */
	catalog(server: string, account?: string): Promise<readonly ConnectorToolInfo[]>;
	/** What bot `slug`'s connectors can do right now: `needs-credential` when the vault has no secret for its account. */
	status(slug: string): readonly ConnectorStatus[];
	/** Subscribe to connector status changes for any bot; returns an unsubscribe function. */
	subscribeStatus(listener: (slug: string) => void): () => void;
	/**
	 * The vault holds a new (or no) secret for `server`'s `account`: rebuild every bot's connector that uses it. A new secret
	 * needs no restart (each request reads the vault), but a missing one left the server without a client at all, so the
	 * connect is retried here; a REMOVED one closes the account's client first, whatever counts it, so no rebuild is handed a
	 * connection whose grant is gone. Never throws: a failure is the status it reports.
	 */
	refresh(server: string, account?: string): Promise<void>;
	/**
	 * Connect if needed, build bot `slug`'s tools for `connector`, install them (replacing an older build) and return it.
	 * The extension carries the gate hook as well as the tools (decision D1, review MINOR 4).
	 */
	install(slug: string, connector: ConnectorRecord): Promise<Extension>;
	/**
	 * Drop the extension of bot `slug` and `server`, so its tools can no longer be called even by name, and close that
	 * server's MCP client once no bot's extension uses it any more (a connection nobody may call through is dead weight).
	 */
	uninstall(slug: string, server: string): Promise<void>;
	/** Reload App Packs from disk, reconcile approved custom MCP servers, and live-update bot extensions. */
	reloadAppPacks(): Promise<AppPackSummaryDto[]>;
	/** The servers with an open MCP client, for a doctor read and for tests of the reference count. */
	connected(): readonly string[];
	/**
	 * `error`'s text with `connector`'s account secret taken out: for a caller that logs a failure of `install` outside this
	 * module (it may already be redacted; a second pass changes nothing).
	 */
	redactError(connector: ConnectorRecord, error: unknown): Promise<string>;
	/**
	 * Call a READ tool of bot `slug`'s connector directly (used by poll triggers). Fails closed if the bot has no such
	 * connector, the tool is not configured as `"read"`, approvals require asking every time, or the server cannot be reached. Secrets are redacted from
	 * the result and from any thrown error.
	 */
	callReadTool(
		slug: string,
		server: string,
		tool: string,
		args?: JsonObject,
	): Promise<CallToolResult>;
	/**
	 * Retry connecting one connector (`server`) or all `"unavailable"` connectors of bot `slug`, cancelling any pending
	 * background retry timer for them first. Throws `UnknownBotError` if the bot does not exist, or
	 * `UnknownConnectorError` if `server` is specified and the bot has no connector for it. Returns the bot's updated
	 * connector statuses.
	 */
	retry(slug: string, server?: string): Promise<readonly ConnectorStatus[]>;
	/** Close every MCP client and the code mode sandbox. */
	close(): Promise<void>;
};

/**
 * A connected server ACCOUNT (reviewer Note 1: per account, not per server): what it listed when it connected, and the
 * client whose `authProvider` reads that account's secret.
 */
type Connection = {
	server: string;
	account: string;
	config: ConnectorServerConfig;
	client: McpClient;
	tools: readonly McpTool[];
};

/** The key of one connection: a server and one account of it. Two bots on one account share it; two accounts never do. */
export function connectorConnectionKey(server: string, account: string): string {
	return `${server}@${account}`;
}

/** A server whose (server, account) has no usable credential in the vault: no client is opened (fail closed). */
export class ConnectorNeedsCredentialError extends Error {
	readonly server: string;
	readonly account: string;
	constructor(server: string, account: string, message: string) {
		super(message);
		this.name = "ConnectorNeedsCredentialError";
		this.server = server;
		this.account = account;
	}
}

/**
 * An app whose sign-in is gone or refused (docs/app-catalog-design.md §6): a needs-credential case for every caller that
 * saves a record anyway, reported as `reconnect`. The text is connector-oauth.ts's fixed sentence.
 */
export class ConnectorNeedsReconnectError extends ConnectorNeedsCredentialError {
	constructor(server: string, account: string) {
		super(server, account, new ConnectorOAuthReconnectError(server).message);
		this.name = "ConnectorNeedsReconnectError";
	}
}

/**
 * An app whose CLIENT is refused or gone (docs/google-design.md §5: `invalid_client`, `deleted_client`, or no client saved):
 * the same "no tools, record kept" handling as a reconnect, reported as `needs-setup` so the owner is sent to Google setup
 * instead of pressing Connect again. The text is the §5 sentence.
 */
export class ConnectorNeedsSetupError extends ConnectorNeedsCredentialError {
	constructor(server: string, account: string, message: string) {
		super(server, account, message);
		this.name = "ConnectorNeedsSetupError";
	}
}

/**
 * A Google MCP server answered `403 SERVICE_DISABLED` with an `activationUrl` (docs/google-design.md §5): the owner must turn
 * the service on in Google. Reported as the app's "couldn't reach" status, with the plain sentence and Google's URL.
 */
export class ConnectorAppDisabledError extends Error {
	readonly app: string;
	readonly activationUrl: string;
	constructor(app: string, activationUrl: string, message: string) {
		super(message);
		this.name = "ConnectorAppDisabledError";
		this.app = app;
		this.activationUrl = activationUrl;
	}
}

/** Polls cannot obtain per-call approval, so Ask every time refuses them before any remote call. */
export class ConnectorPollApprovalError extends Error {
	constructor(reason = "approvals are set to Ask every time") {
		super(`Poll skipped because ${reason}; polls cannot ask for approval.`);
		this.name = "ConnectorPollApprovalError";
	}
}

/** Bot `slug` has no connector configured for `server`. */
export class UnknownConnectorError extends Error {
	readonly slug: string;
	readonly server: string;
	constructor(slug: string, server: string) {
		super(`bot ${JSON.stringify(slug)} has no connector for ${JSON.stringify(server)}`);
		this.name = "UnknownConnectorError";
		this.slug = slug;
		this.server = server;
	}
}

/** Default backoff delays (ms) between automatic retries of an `"unavailable"` connector (max 3 attempts). */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [15_000, 60_000, 300_000];
const MAX_RETRY_ATTEMPTS = 3;

function defaultRetryTimer(fn: () => void, ms: number): () => void {
	const timer = setTimeout(fn, ms);
	timer.unref?.();
	return () => clearTimeout(timer);
}

/**
 * The mode a NEW connector record gets for `tool` (decision D2): `readOnlyHint` pre-fills "read" and everything else —
 * unknown, `destructiveHint`, `openWorldHint` — defaults to "write". The hint is untrusted, so a record is always the
 * owner's own decision; this only saves them clicks.
 */
export function defaultToolMode(tool: Pick<McpTool, "annotations">): ConnectorToolMode {
	const annotations = tool.annotations;
	if (!annotations) return "write";
	if (annotations.readOnlyHint !== true) return "write";
	if (annotations.destructiveHint === true || annotations.openWorldHint === true) return "write";
	return "read";
}

/**
 * The mode a catalog app's NEW record pre-fills for `tool` (docs/app-catalog-design.md §2): a read-only grant (Linear)
 * makes every tool "read"; otherwise exactly the names in the app's `readTools` are reads and everything else is a write,
 * whatever the server's own hint says (a tool it hints `readOnlyHint` for, that the catalog does not list, is a write).
 */
export function presetToolMode(
	preset: ConnectorPreset,
	tool: Pick<McpTool, "name">,
): ConnectorToolMode {
	return !preset.allowWrite || preset.readTools.includes(tool.name) ? "read" : "write";
}

/**
 * `server` without a `preset` flag: a caller of `createConnectors` may not pass one of its own servers off as a catalog
 * app (only the registry decides that, from the catalog's data).
 */
function withoutPreset(server: ConnectorServerConfig): ConnectorServerConfig {
	const { preset: claimed, ...rest } = server;
	return claimed === undefined ? server : rest;
}

/** The longest text ONE argument value may take on a card; a longer one is cut and says how much it left out. */
export const MAX_ARGS_PREVIEW = 300;

/**
 * One argument value as the card shows it: its JSON, cut to `MAX_ARGS_PREVIEW` characters of the value itself with an
 * explicit marker saying how much was left out. A string stays a quoted string (`"abc"… (40 more characters)`) so the
 * card still reads as arguments; any other value is cut as its JSON text.
 */
function previewValue(value: unknown): string {
	if (typeof value === "string") {
		if (value.length <= MAX_ARGS_PREVIEW) return JSON.stringify(value);
		const more = value.length - MAX_ARGS_PREVIEW;
		return `${JSON.stringify(value.slice(0, MAX_ARGS_PREVIEW))}… (${more} more character${more === 1 ? "" : "s"})`;
	}
	const text = argsText(value);
	if (text.length <= MAX_ARGS_PREVIEW) return text;
	const more = text.length - MAX_ARGS_PREVIEW;
	return `${text.slice(0, MAX_ARGS_PREVIEW)}… (${more} more character${more === 1 ? "" : "s"})`;
}

/**
 * The arguments as the card shows them and as the retry message repeats them: EVERY top-level key, each value cut to
 * `MAX_ARGS_PREVIEW` characters with a marker saying how much was left out. A key is never dropped and no key is
 * abbreviated away: a cut that showed 400 characters of `body` while hiding `to` would let the user approve a recipient
 * they never saw. The grant matches the hash of the WHOLE arguments (`argsHash`), so this text is display only.
 */
export function argsPreview(args: unknown): string {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return previewValue(args);
	const entries = Object.entries(args as Record<string, unknown>).filter(
		([, value]) => value !== undefined,
	);
	if (entries.length === 0) return "{}";
	const shown = entries.map(([key, value]) => `${JSON.stringify(key)}: ${previewValue(value)}`);
	return `{ ${shown.join(", ")} }`;
}

/**
 * The two things the gate needs to show and match one call: the `argsHash` the one-shot grant is keyed by, and the text the
 * card shows. BOTH walk the arguments, so a structure nested too deeply to walk throws here; the gate turns that into a
 * refusal (`connectorComplexArgsText`) rather than approving arguments it could not show (review MINOR 3).
 */
export function describeArguments(
	args: unknown,
): { ok: true; hash: string; text: string } | { ok: false } {
	try {
		return { ok: true, hash: argsHash(args), text: argsPreview(args) };
	} catch {
		return { ok: false };
	}
}

/**
 * What the model reads when a write was blocked (the tool task's block reason, which it sees as
 * "Tool call blocked: …"): it names the server and the tool, says nothing was sent, and points at the card, so the bot
 * tells the user instead of retrying.
 */
export function connectorBlockText(call: { server: string; tool: string }): string {
	return (
		`sending data to ${call.server} with ${call.tool} needs the user's approval: it changes things, it does not read them. ` +
		"Nothing was sent. The user sees a card with Allow once / Deny; ask them to approve it, and do not retry until then."
	);
}

/**
 * The block reason for arguments the gate cannot hash or show (a structure nested too deeply to walk): a card the user
 * cannot read is not an approval, so the call is refused instead of being approved unseen (fail closed).
 */
export function connectorComplexArgsText(call: { server: string; tool: string }): string {
	return (
		`the arguments ${call.tool} was given for ${call.server} are too complex to show on an approval card, so they cannot be approved. ` +
		"Send them in a flatter shape (fewer nested levels) and try again."
	);
}

/**
 * The block reason for a connector call that got no card of its own because the conversation already waits on
 * `MAX_CARDS_PER_CALL` tool cards (approvals.ts `raiseTool`): the user is not buried in cards, and the model is told to
 * stop and let them decide instead of retrying.
 */
function connectorCappedText(call: { server: string; tool: string; pendingCards: number }): string {
	return (
		`${call.tool} on ${call.server} was not asked again: ${call.pendingCards} connector approvals are already waiting for the user. ` +
		"Nothing was sent. Ask the user to decide the cards they already have, then make this call again."
	);
}

/** The block reason for a call no record allows (fail closed, decisions D2/D4). */
export function connectorUnknownText(tool: string): string {
	return (
		`${tool} is not a connector tool this bot may use. A bot may only call the connector tools its settings allow: ` +
		"ask the user to check the bot's connected apps."
	);
}

/** The description a code mode script reads for one connector tool: the server's words, plus what the tool changes. */
function toolDescription(tool: McpTool, mode: ConnectorToolMode): string {
	const base = tool.description ?? tool.title ?? tool.name;
	if (mode === "read") return `${base}\n(Read-only: may need approval in Ask every time mode.)`;
	if (mode === "allow")
		return `${base}\n(Changes things: allowed unless Ask every time mode requires approval.)`;
	if (mode === "review")
		return `${base}\n(Changes things: runs only when an Allow without asking rule matches; otherwise asks with a card.)`;
	return `${base}\n(Changes things: the user approves each call, so it may be blocked with a card.)`;
}

/**
 * Compact `api()` discovery summary of an agent's code-mode namespaces for routine/delegated task prompts
 * (pi-durable@1.10.0 `discoveryCatalog`, codemode/describe.d.ts:30-33), capped so prompts stay small.
 */
export function compactTaskApiCatalog(
	agent: Agent,
	namespaces?: readonly string[],
	maxChars = 1_500,
): string | undefined {
	const catalog = discoveryCatalog(agent);
	const names = namespaces ? [...namespaces] : catalog.namespaces.map((ns) => ns.name);
	if (names.length === 0) return undefined;
	const raw = discover(catalog, "api", names);
	const text = (typeof raw === "string" ? raw : JSON.stringify(raw)).trim();
	if (!text) return undefined;
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 2)).trimEnd()}\n…`;
}

/**
 * One MCP tool as a pi-durable tool: `callers: ["tools"]` so only a code mode script can reach it, `replay: "safe"` for a
 * read (an interrupted call may run again) and the default "unsafe" for anything else (decision D5).
 */
function mcpTool(
	connection: Connection,
	server: string,
	namespace: ToolNamespace,
	tool: McpTool,
	mode: ConnectorToolMode,
	getSecrets: () => Promise<readonly ConnectorSecret[]>,
): ToolRegistration {
	const { parameters, callers } = normalizeConnectorToolSchema(tool.inputSchema, ["tools"]);
	return defineTool({
		name: connectorToolName(server, tool.name),
		namespace,
		description: toolDescription(tool, mode),
		// MCP tool arguments are normalized and guarded with `isMcpInputSchemaDeclarable` (connectors-store.ts).
		parameters,
		callers,
		...(mode === "read" ? { replay: "safe" as const } : {}),
		execute: async (args) => {
			// The account's secrets are read ONCE per call (so a rotation between two calls still takes effect, and a whole
			// result is redacted against one set of values).
			const secrets = await getSecrets();
			const redact = (text: string) => redactWithAll(text, secrets);
			// MCP reports a tool's failure in its result, never as a protocol error: pass `isError` on instead of throwing.
			// A failure's TEXT is redacted first: a server that echoes what it was sent (a wrong key, a refused token) would
			// otherwise put the credential into the transcript and the model's context (decision C, slice 3 (b)).
			const result = await callRedacted(connection, tool.name, (args ?? {}) as JsonObject, redact);
			// Redacted again at the LAST step, so whatever `toLlmContent` synthesises (a placeholder naming a resource's
			// URI, the JSON of `structuredContent`) is covered too (review MAJOR 1), then wrapped as untrusted app data.
			// Auth scrubbing already ran per-field in `callRedacted` (`scrubCallToolResult`) so JSON `structuredContent` is never corrupted.
			const content = redactLlmContent(toLlmContent(result), redact);
			const isError = result.isError === true;
			return {
				output: wrapUntrustedMcpContent(server, tool.name, content, isError),
				isError,
			};
		},
	});
}

/**
 * Wrap every model-visible text block returned by an MCP tool in `<untrusted_app_data>` (escaping embedded closing
 * tags), while leaving image blocks intact. Applied AFTER redaction so secrets never reach the model.
 */
export function wrapUntrustedMcpContent(
	server: string,
	tool: string,
	content: readonly LlmContent[],
	isError = false,
): LlmContent[] {
	if (content.length === 0) {
		return [
			{ type: "text" as const, text: formatUntrustedMcpData({ app: server, tool, isError }, "") },
		];
	}
	return content.map((block) =>
		block.type === "text"
			? { ...block, text: formatUntrustedMcpData({ app: server, tool, isError }, block.text) }
			: block,
	);
}

/**
 * What `toLlmContent` produced, with `redact` applied to its text (review MAJOR 1). This is the LAST step before a result
 * reaches the model, so it covers whatever `toLlmContent` decided to show — including a placeholder it synthesised from a
 * resource's URI or name, which redacting the source blocks alone would miss. An image block is left alone: its `data` is
 * base64 and the model reads it as bytes, so no text search applies (stated as a limit in docs/connectors-design.md).
 */
export function redactLlmContent(
	content: readonly LlmContent[],
	redact: (text: string) => string,
): LlmContent[] {
	return content.map((block) =>
		block.type === "text" ? { ...block, text: redact(block.text) } : block,
	);
}

/** `value` as text with `redact` applied to every string in it (a JSON walk, so a key is covered as well as a value). */
function redactJson(value: unknown, redact: (text: string) => string): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map((item) => redactJson(item, redact));
	if (value !== null && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, item]) => [
				redact(key),
				redactJson(item, redact),
			]),
		);
	return value;
}

/**
 * `client.callTool`, with the whole result taken through `redact` before anything can reach the model or a transcript:
 * the text blocks and the structured content (keys and values), and the placeholders `toLlmContent` builds from resource
 * links, embedded resources and binary resources, since those carry a server-chosen URI and name.
 *
 * An error is rethrown with its REDACTED message here (review MAJOR 2), so a refused call never carries the credential
 * into a diagnostic, a status or a log line either.
 */
async function callRedacted(
	connection: Connection,
	tool: string,
	args: JsonObject,
	redact: (text: string) => string,
): Promise<CallToolResult> {
	let result: CallToolResult;
	try {
		result = await connection.client.callTool(tool, args);
	} catch (error) {
		throw new Error(scrubAuthText(redact(errorText(error))));
	}
	return scrubCallToolResult(redactResult(result, redact));
}

function scrubCallToolResult(result: CallToolResult): CallToolResult {
	const block = (value: ContentBlock): ContentBlock => {
		switch (value.type) {
			case "text":
				return { ...value, text: scrubAuthText(value.text) };
			case "resource_link":
				return {
					...value,
					name: scrubAuthText(value.name),
					uri: scrubAuthText(value.uri),
					...(value.title === undefined ? {} : { title: scrubAuthText(value.title) }),
					...(value.description === undefined
						? {}
						: { description: scrubAuthText(value.description) }),
				};
			case "resource": {
				const resource = value.resource;
				if ("text" in resource)
					return {
						...value,
						resource: {
							...resource,
							text: scrubAuthText(resource.text),
							uri: scrubAuthText(resource.uri),
						},
					};
				return { ...value, resource: { ...resource, uri: scrubAuthText(resource.uri) } };
			}
			default:
				return value;
		}
	};
	return {
		...result,
		content: result.content.map(block),
		...(result.structuredContent === undefined
			? {}
			: { structuredContent: scrubAuthJson(result.structuredContent).value }),
	};
}

/**
 * `result` with `redact` applied to every field a model or a stored transcript can read: a text block, an embedded
 * resource's `text` and `uri`, a resource link's `name`/`uri`/`title`/`description`, a binary resource's `uri` (its
 * placeholder names the URI), and `structuredContent` (keys and values, which `toLlmContent` renders as JSON text when the
 * result has no content blocks). An image's `data` is base64 and stays as it is.
 *
 * Applied to the WHOLE result rather than to each field as it is read, because `toLlmContent` builds new text out of
 * several of them. Exported for the tests of each content shape; `callRedacted` is the one caller.
 */
export function redactResult(
	result: CallToolResult,
	redact: (text: string) => string,
): CallToolResult {
	const block = (value: ContentBlock): ContentBlock => {
		switch (value.type) {
			case "text":
				return { ...value, text: redact(value.text) };
			case "resource_link":
				return {
					...value,
					name: redact(value.name),
					uri: redact(value.uri),
					...(value.title === undefined ? {} : { title: redact(value.title) }),
					...(value.description === undefined ? {} : { description: redact(value.description) }),
				};
			case "resource": {
				const resource = value.resource;
				if ("text" in resource)
					return {
						...value,
						resource: { ...resource, text: redact(resource.text), uri: redact(resource.uri) },
					};
				return { ...value, resource: { ...resource, uri: redact(resource.uri) } };
			}
			default:
				return value;
		}
	};
	return {
		...result,
		content: result.content.map(block),
		...(result.structuredContent === undefined
			? {}
			: { structuredContent: redactJson(result.structuredContent, redact) }),
	};
}

/** The connector a tool name belongs to, with the owner's setting for that tool. */
type CallTarget =
	| { kind: "block"; text: string }
	| { kind: "call"; server: string; account: string; tool: string; mode: ConnectorToolMode };

/** How strict a per-tool setting is: a tie between two entries that produce one name resolves to the strictest. */
// Highest wins: allow keeps unsafe replay, review auto-reviews by rule, write always asks, off removes access altogether.
const MODE_RANK: Record<ConnectorToolMode, number> = {
	read: 0,
	allow: 1,
	review: 2,
	write: 3,
	off: 4,
};

const REVIEW_WINDOW_MS = 10 * 60_000;
const REVIEW_BURST_LIMIT = 3;

/**
 * Resolve `name` against bot `record`'s connectors. The tool names are built from the server and the tool, so an exact
 * comparison is unambiguous (the same reason a record is keyed by the server's own tool name). A name the record does not
 * cover is a tool this bot may not call.
 *
 * Several entries CAN produce one name (a hand-edited or older record: `setBotConnectors` refuses the list now), and a
 * lookup must then answer with the strictest setting of them, never the first one: a `read` entry next to a `write` entry
 * for the same call would otherwise let the call through the gate without a card.
 */
export function callTarget(record: BotRecord, name: string): CallTarget {
	let found: { server: string; account: string; tool: string; mode: ConnectorToolMode } | undefined;
	for (const connector of record.connectors ?? [])
		for (const [tool, mode] of Object.entries(connector.tools))
			if (connectorToolName(connector.server, tool) === name)
				if (found === undefined || MODE_RANK[mode] > MODE_RANK[found.mode])
					found = {
						server: connector.server,
						account: connectorAccount(connector),
						tool,
						mode,
					};
	if (found) return { kind: "call", ...found };
	return { kind: "block", text: connectorUnknownText(name) };
}

/**
 * The MCP connectors of one install. Nothing connects until a bot actually has a connector: no client, no request, no
 * file; and the gate is only ever selected by a conversation that also selected a connector's tools.
 */
export function createConnectors(options: ConnectorsOptions): Connectors {
	let harness: Harness | undefined;
	let registry: ConnectorRegistry | undefined;
	const clock = options.now ?? Date.now;
	/** One connection per (server, account), never per server: see the header comment and reviewer Note 1. */
	const connections = new Map<string, Connection>();
	const connecting = new Map<string, Promise<Connection>>();
	/** Timestamps of auto-approved "review" calls per `${bot}\0${server}\0${tool}` within the 10-minute sliding window. */
	const reviewAllows = new Map<string, number[]>();
	/** Per-key lock serializing review check -> judge -> audit -> burst recording against parallel calls. */
	const reviewQueues = new Map<string, Promise<unknown>>();

	async function withReviewLock<T>(key: string, task: () => Promise<T>): Promise<T> {
		const prev = reviewQueues.get(key) ?? Promise.resolve();
		const run = prev.then(task, task);
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		reviewQueues.set(key, settled);
		try {
			return await run;
		} finally {
			if (reviewQueues.get(key) === settled) reviewQueues.delete(key);
		}
	}

	function isReviewBurstCapped(key: string, now: number): boolean {
		const cutoff = now - REVIEW_WINDOW_MS;
		const times = reviewAllows.get(key);
		if (!times) return false;
		const recent = times.filter((t) => t > cutoff);
		if (recent.length === 0) {
			reviewAllows.delete(key);
			return false;
		}
		reviewAllows.set(key, recent);
		return recent.length >= REVIEW_BURST_LIMIT;
	}

	function recordReviewAllow(key: string, now: number): void {
		const cutoff = now - REVIEW_WINDOW_MS;
		const recent = (reviewAllows.get(key) ?? []).filter((t) => t > cutoff);
		recent.push(now);
		reviewAllows.set(key, recent);
	}

	function isUserEntry(entry: EntryRecord | undefined): boolean {
		return entry !== undefined && (entry.kind === USER_ENTRY_KIND || UserEntry.is(entry));
	}

	/**
	 * Fail-closed allowlist: true only when the harness is attached and this call runs inside a direct 1:1 user
	 * conversation whose live run has non-empty inputs all resolving to user entries (and no job or routine match).
	 */
	async function isDirectChat(api: HookApi, record: BotRecord): Promise<boolean> {
		if (!harness) return false;
		if (Number(api.conversationId) !== Number(record.conversationId)) return false;
		const meta = await api.snapshot(JobMetaDoc, api.conversationId, BACKGROUND_CONTEXT);
		if (meta?.jobId) return false;
		const live = await api.snapshot(LiveDoc, api.conversationId, BACKGROUND_CONTEXT);
		if (!live?.run) return false;
		const inputs = live.run.inputs;
		if (inputs.length === 0) return false;
		const run = await api.snapshot(RoutineRunDoc, api.conversationId, BACKGROUND_CONTEXT);
		if (run && inputs.some((input) => run.submissions.includes(Number(input)))) return false;
		if (live.run.first !== undefined) {
			const first = await api.entry(live.run.first, BACKGROUND_CONTEXT);
			if (!isUserEntry(first)) return false;
		}
		for (const id of inputs) {
			const submission = await harness.submission(id, BACKGROUND_CONTEXT);
			const status = submission ? await submission.status(BACKGROUND_CONTEXT) : undefined;
			if (status?.type !== "input" || status.entry === undefined) return false;
			const entry = await api.entry(status.entry, BACKGROUND_CONTEXT);
			if (!isUserEntry(entry)) return false;
		}
		return true;
	}
	/**
	 * The last status a build produced per `${slug}@${server}`: what `status()` reports without retrying. Keyed by the bot
	 * and the server, not the account: a bot has ONE entry per server (`validateConnectorList`), so switching accounts
	 * must replace the old status rather than leave a stale "ready" beside the new "needs-credential".
	 */
	const statuses = new Map<string, ConnectorStatus>();
	const statusListeners = new Set<(slug: string) => void>();
	const retryDelaysMs = (options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS).slice(
		0,
		MAX_RETRY_ATTEMPTS,
	);
	const setTimer = options.setTimer ?? defaultRetryTimer;
	let closeEpoch = 0;
	const retryTimers = new Map<string, () => void>();
	const retryGen = new Map<string, number>();
	const connectingClients = new Set<McpClient>();
	const pendingRestores = new Set<Promise<void>>();
	let sandbox: CodemodeSandboxBase | undefined;
	const vault: ConnectorVault =
		options.vault ?? createConnectorVault(path.join(options.dataDir, "state", "vault.json"));
	/** The catalog's apps: bundled `apps/<id>/app.json` packs by default (fallback CONNECTOR_PRESETS if bundled dir empty). */
	const bundledPresets = options.appPacks?.bundledMcpPresets() ?? loadBundledMcpPresets();
	const presets =
		options.presets ?? (bundledPresets.length > 0 ? bundledPresets : CONNECTOR_PRESETS);
	/**
	 * The sign-in of every catalog app: grants, refresh and the `AuthProvider` of each server (connector-oauth.ts), for
	 * `mcp-oauth` (discovery + registration) and `static-oauth` (the owner's client) alike.
	 */
	const oauth = createConnectorOAuth({
		vault,
		now: clock,
		presets,
		...(options.metadata ? { metadata: options.metadata } : {}),
		...(options.oauthFetch ? { fetch: options.oauthFetch } : {}),
	});
	const serverStore = createConnectorServerStore(
		path.join(options.dataDir, "state", "connector-servers.json"),
	);
	/** The owner's servers, as stored: what `addServer` and `removeServer` rewrite. */
	let ownedServers = serverStore.load();
	/** Names supplied by the install (`options.servers`): `removeServer` must never touch an install-held name, even if hand-edited into `connector-servers.json`. */
	const installServerNames = new Set((options.servers ?? []).map((entry) => entry.name));
	/** Every known server: the install's own first, so an owner entry never shadows one of them. */
	const servers: ConnectorServerConfig[] = [...(options.servers ?? [])].map(withoutPreset);
	for (const entry of ownedServers)
		if (!servers.some((known) => known.name === entry.name)) servers.push(serverConfigOf(entry));
	// The app catalog's three apps are servers of every install (docs/app-catalog-design.md §2), flagged `preset`: a bot may
	// enable one before the owner signs in (its status then says "reconnect" and nothing is fetched). An install-supplied or
	// owner's server that already holds the `app-<id>` name keeps its slot and no app is registered under it.
	for (const preset of presets)
		if (!servers.some((known) => known.name === presetServerName(preset.id)))
			servers.push(presetServer(preset));

	/** Track server names registered from App Packs (`serverName -> hash`) for live reload. */
	const appPackHashes = new Map<string, string>();
	const customPackIds = new Map<string, string>();
	const httpPacks = new Map<string, LoadedAppPack & { manifest: HttpDeclarativeAppPackManifest }>();
	const scriptPacks = new Map<string, LoadedAppPack & { manifest: HttpScriptAppPackManifest }>();
	const appWorkerPool = createAppWorkerPool();
	const syncAppPacks = (): { changed: string[]; removed: string[] } => {
		if (!options.appPacks) return { changed: [], removed: [] };
		const nextActive = new Map<string, LoadedAppPack>();
		// Bundled non-MCP App Packs (e.g. apps/github) are trusted release packs.
		for (const pack of options.appPacks.list()) {
			if (
				pack.source === "bundled" &&
				(pack.manifest?.driver === "http-declarative" || pack.manifest?.driver === "http-script")
			) {
				nextActive.set(presetServerName(pack.id), pack);
			}
		}
		// Custom App Packs must be explicitly approved via SHA-256 pin.
		for (const pack of options.appPacks.approvedCustomPacks()) {
			if (
				pack.manifest?.driver === "mcp" ||
				pack.manifest?.driver === "http-declarative" ||
				pack.manifest?.driver === "http-script"
			) {
				nextActive.set(presetServerName(pack.id), pack);
			}
		}
		const changed: string[] = [];
		const removed: string[] = [];
		for (const [serverName] of [...appPackHashes.entries()]) {
			if (!nextActive.has(serverName)) {
				appPackHashes.delete(serverName);
				customPackIds.delete(serverName);
				httpPacks.delete(serverName);
				scriptPacks.delete(serverName);
				const idx = servers.findIndex((known) => known.name === serverName);
				if (idx >= 0) servers.splice(idx, 1);
				removed.push(serverName);
			}
		}
		for (const [serverName, pack] of nextActive.entries()) {
			const prevHash = appPackHashes.get(serverName);
			if (prevHash === pack.hash) continue;
			const existingIdx = servers.findIndex((known) => known.name === serverName);
			// Never shadow an install-supplied, owner-added, or bundled MCP preset server.
			if (existingIdx >= 0 && prevHash === undefined) continue;
			const cfg = appPackServerConfig(pack);
			if (!cfg) continue;
			if (existingIdx >= 0) servers[existingIdx] = cfg;
			else servers.push(cfg);
			appPackHashes.set(serverName, pack.hash);
			customPackIds.set(serverName, pack.id);
			if (pack.manifest?.driver === "http-declarative") {
				httpPacks.set(
					serverName,
					pack as LoadedAppPack & { manifest: HttpDeclarativeAppPackManifest },
				);
				scriptPacks.delete(serverName);
			} else if (pack.manifest?.driver === "http-script") {
				scriptPacks.set(
					serverName,
					pack as LoadedAppPack & { manifest: HttpScriptAppPackManifest },
				);
				httpPacks.delete(serverName);
			} else {
				httpPacks.delete(serverName);
				scriptPacks.delete(serverName);
			}
			if (prevHash !== undefined) changed.push(serverName);
		}
		return { changed, removed };
	};
	syncAppPacks();
	/** Tail of the one queue every server or connector change waits in (see `exclusive` on the type). */
	let changes: Promise<unknown> = Promise.resolve();
	function exclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = changes.then(task, task);
		changes = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/**
	 * The secret a text about (server, account) is redacted against: an app's current access token, or the account's vault
	 * secret. A sign-in server (`mcp-oauth` or `static-oauth`) never reads the api-key slot (a stored secret is never sent
	 * to it).
	 */
	const isOAuthServer = (server: string): boolean => {
		const kind = servers.find((known) => known.name === server)?.auth?.kind;
		return kind === "mcp-oauth" || kind === "static-oauth";
	};
	const secretOf = (server: string, account: string): Promise<ConnectorSecret> =>
		isOAuthServer(server) ? oauth.secret(server, account) : vault.read(server, account);

	/**
	 * Every secret a text about (server, account) must be redacted against: the access token and, for a `static-oauth` app,
	 * the owner's Google client secret too (docs/google-design.md D6: the client secret joins the redaction secrets).
	 */
	const redactionSecretsOf = (server: string, account: string) =>
		isOAuthServer(server)
			? oauth.redactionSecrets(server, account)
			: vault.read(server, account).then((one) => [one]);

	/** `text` with EVERY secret of (server, account) taken out: the token and, for a `static-oauth` app, Google's client secret. */
	const redactFor = async (server: string, account: string, text: string): Promise<string> =>
		redactWithAll(text, await redactionSecretsOf(server, account));

	const open = (): Harness => {
		if (!harness) throw new Error("connectors are not attached to a harness");
		return harness;
	};
	const installed = (): ConnectorRegistry => {
		if (!registry) throw new Error("connectors are not attached to a harness");
		return registry;
	};

	/** The code mode sandbox: one per install, created on first script (a worker thread per script, none before that). */
	const codeSandbox = (): CodemodeSandboxBase => {
		sandbox ??= options.sandbox ?? new CodemodeSandbox();
		return sandbox;
	};

	/** The status key of one bot's connector: the bot and the server (one entry each, see `statuses`). */
	const statusKey = (slug: string, server: string) => `${slug}@${server}`;

	const notifyStatus = (slug: string): void => {
		for (const listener of [...statusListeners]) {
			try {
				listener(slug);
			} catch {
				// Ignore subscriber errors.
			}
		}
	};

	/** Remember what a build ended as, so `status()` can answer without connecting anything. */
	function remember(
		slug: string,
		server: string,
		account: string,
		state: ConnectorStatus["state"],
		detail?: string,
		activationUrl?: string,
	): void {
		const key = statusKey(slug, server);
		const prev = statuses.get(key);
		const next: ConnectorStatus = {
			server,
			account,
			state,
			...(detail === undefined ? {} : { detail }),
			...(activationUrl === undefined ? {} : { activationUrl }),
		};
		statuses.set(key, next);
		if (
			!prev ||
			prev.account !== next.account ||
			prev.state !== next.state ||
			prev.detail !== next.detail ||
			prev.activationUrl !== next.activationUrl
		) {
			notifyStatus(slug);
		}
	}

	/**
	 * Connect to one server ACCOUNT (once; a concurrent caller waits for the same attempt) and list its tools.
	 *
	 * Fail closed: with `auth` configured and no readable secret in the vault, NO client is opened — the process never
	 * even handshakes a server it has no credential for — and `ConnectorNeedsCredentialError` says why. `options.fetch`
	 * (a test's fake transport) is used as the gated fetch's base, so the origin gate applies in tests too.
	 */
	async function connect(
		server: string,
		account: string,
		expectedEpoch?: number,
	): Promise<Connection> {
		const key = connectorConnectionKey(server, account);
		const connected = connections.get(key);
		if (connected) return connected;
		const pending = connecting.get(key);
		if (pending) return pending;
		const config = servers.find((candidate) => candidate.name === server);
		if (!config)
			throw new Error(
				`unknown MCP server ${JSON.stringify(server)}: it is not connected in this install`,
			);
		const epochAtStart = expectedEpoch ?? closeEpoch;
		if (closeEpoch !== epochAtStart) throw new Error("connectors closed");
		const origin = connectorOrigin(config.url);
		const oauthServer = config.auth?.kind === "mcp-oauth" || config.auth?.kind === "static-oauth";
		const readSecret = () => secretOf(server, account);
		const missingOAuthError = async (): Promise<Error> => {
			if (
				config.auth?.kind === "static-oauth" &&
				(await oauth.googleClientState()).state === "missing"
			)
				return new ConnectorNeedsSetupError(server, account, GOOGLE_CLIENT_MISSING_TEXT);
			return new ConnectorNeedsReconnectError(server, account);
		};
		// The in-flight promise is registered SYNCHRONOUSLY, before the first await (review MAJOR 5): the vault read is
		// inside the attempt, so two callers that arrive in the same tick (two settings screens, a settings screen and a
		// restart) find the same entry and share ONE handshake instead of opening two clients — the second of which the
		// first would then lose track of.
		const attempt = (async (): Promise<Connection> => {
			// The secret is READ here (a missing one refuses before any request) and read again per request by the
			// providers below; only the presence check needs it now.
			const secret = await secretOf(server, account);
			if (closeEpoch !== epochAtStart) throw new Error("connectors closed");
			if (oauthServer) {
				if (secret.state === "missing") throw await missingOAuthError();
				if (secret.state === "error")
					throw new Error(
						redactWith(`the connector vault could not be read: ${secret.detail}`, secret),
					);
				// The grant belongs to the preset's own URL: a server of that name at another address would receive its token.
				const preset = presetByServerName(server, presets);
				if (!preset || preset.url !== config.url)
					throw new Error(`the ${server} connector is not the catalog app its name is kept for`);
			} else if (config.auth && secret.state !== "present") {
				const text =
					secret.state === "missing"
						? needsCredentialText(server)
						: redactWith(`the connector vault could not be read: ${secret.detail}`, secret);
				throw new ConnectorNeedsCredentialError(server, account, text);
			}
			const client = new McpClient({
				name: "pi-bot",
				version: "1",
				...(options.requestTimeoutMs === undefined
					? {}
					: { requestTimeoutMs: options.requestTimeoutMs }),
			});
			const transport = new StreamableHttpTransport({
				url: config.url,
				...(config.headers ? { headers: config.headers } : {}),
				// A bearer server: the transport itself puts `Authorization: Bearer <token>` on every request it sends.
				...(config.auth?.kind === "bearer"
					? {
							authProvider: createConnectorAuthProvider({ server, account, secret: readSecret }),
						}
					: oauthServer
						? { authProvider: oauth.authProvider(server, account) }
						: {}),
				fetch: createGatedFetch({
					origin,
					server,
					account,
					secret: readSecret,
					...(config.auth?.kind === "apiKey" ? { header: config.auth.header } : {}),
					...(options.fetch ? { base: options.fetch } : {}),
				}),
				// No server-to-client stream in this slice: a bot calls tools, it does not react to server events.
				openGetStream: false,
			});
			if (closeEpoch !== epochAtStart) throw new Error("connectors closed");
			let tools: readonly McpTool[];
			connectingClients.add(client);
			try {
				await client.connect(transport);
				if (closeEpoch !== epochAtStart) throw new Error("connectors closed");
				tools = await client.listTools();
			} catch (error) {
				await client.close().catch(() => {});
				// Redacted BEFORE it leaves (review MAJOR 2): a server's error body can echo the Authorization header it
				// just received, and this message is rethrown to a caller, a stderr line and possibly a settings UI.
				// An app's own failures carry fixed text (connector-oauth.ts); a refusal that survived the refresh is a sign-in again.
				if (oauthServer) {
					if (error instanceof ConnectorOAuthUnavailableError) throw error;
					// Google refusing the CLIENT (docs/google-design.md §5) is not a sign-in again: the owner redoes setup.
					if (error instanceof ConnectorOAuthSetupError)
						throw new ConnectorNeedsSetupError(server, account, error.message);
					if (
						error instanceof ConnectorOAuthReconnectError ||
						error instanceof McpAuthRequiredError
					)
						throw new ConnectorNeedsReconnectError(server, account);
				}
				// A Google service that is off for the owner's project (docs/google-design.md §5): the one row of the table
				// that is decided by an API call's body, so it is matched here and becomes "Turn on <app> in Google".
				const disabled = disabledApp(config, error, presets);
				if (disabled) throw await withoutLeakyUrl(disabled, server, account);
				const detail = await redactFor(server, account, errorText(error));
				// A server REFUSING the stored credential is the same situation as storing none (review MINOR): the owner's
				// record is kept, no tools are installed, and the status says "needs credential" — a status the vault form
				// fills, not a change the owner has to retry.
				if (error instanceof McpAuthRequiredError)
					throw new ConnectorNeedsCredentialError(server, account, keyRefusedText(server));
				throw new Error(detail);
			} finally {
				connectingClients.delete(client);
			}
			// Read AGAIN before the connection is cached (PR 75 review): a grant or credential REMOVED while the handshake ran (a
			// Disconnect under a tools request) leaves a client nobody may call through. It is closed and never cached, so no
			// later catalog, import or build is handed a connection that was made under a grant that is gone.
			if ((oauthServer || config.auth) && (await secretOf(server, account)).state === "missing") {
				await client.close().catch(() => {});
				throw oauthServer
					? await missingOAuthError()
					: new ConnectorNeedsCredentialError(server, account, needsCredentialText(server));
			}
			if (closeEpoch !== epochAtStart) {
				await client.close().catch(() => {});
				throw new Error("connectors closed");
			}
			const connection: Connection = { server, account, config, client, tools };
			connections.set(key, connection);
			return connection;
		})();
		connecting.set(key, attempt);
		try {
			return await attempt;
		} finally {
			connecting.delete(key);
			// Invalidated (credential/OAuth revoked or tampered pack) closes unconditionally; a plain release only closes
			// when no installed extension or in-flight build lease holds the connection.
			if (invalidated.delete(key)) {
				dropped.delete(key);
				await closeCached(key);
			} else if (
				dropped.delete(key) &&
				(installedOf.get(key)?.size ?? 0) === 0 &&
				(buildLeases.get(key) ?? 0) === 0
			) {
				await release(key);
			}
		}
	}

	/**
	 * Bot `slug`'s extension for one server: its tools with the mode the owner set for this bot, AND the gate hook that
	 * decides about them. One extension, so a conversation that selects the tools selects the gate with them and there is
	 * no way to reach a write through a build that skipped the gate (review MINOR 4). The hook itself is `gateHookFor`,
	 * the single implementation, shared by every bot's build and given this server's name prefix.
	 */
	async function build(
		slug: string,
		connector: ConnectorRecord,
		expectedEpoch?: number,
	): Promise<Extension> {
		const account = connectorAccount(connector);
		const httpPack = httpPacks.get(connector.server);
		if (httpPack && options.appPacks) {
			if (httpPack.manifest.auth.kind !== "none") {
				const secret = await secretOf(connector.server, account);
				if (secret.state === "missing") {
					throw isOAuthServer(connector.server)
						? new ConnectorNeedsReconnectError(connector.server, account)
						: new ConnectorNeedsCredentialError(
								connector.server,
								account,
								needsCredentialText(connector.server),
							);
				}
				if (secret.state === "error") throw new Error(secret.detail);
			}
			const extension = buildDeclarativeAppExtension({
				slug,
				serverName: connector.server,
				connector,
				pack: httpPack,
				appPacks: options.appPacks,
				gateHook: gateHookFor(connector.server),
				getAuth: () => secretOf(connector.server, account),
				getRedactionSecrets: () => redactionSecretsOf(connector.server, account),
				...(options.fetch ? { fetch: options.fetch as WebFetchFn } : {}),
				...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
			});
			return extension;
		}
		const scriptPack = scriptPacks.get(connector.server);
		if (scriptPack && options.appPacks) {
			if (scriptPack.manifest.auth.kind !== "none") {
				const secret = await secretOf(connector.server, account);
				if (secret.state === "missing") {
					throw isOAuthServer(connector.server)
						? new ConnectorNeedsReconnectError(connector.server, account)
						: new ConnectorNeedsCredentialError(
								connector.server,
								account,
								needsCredentialText(connector.server),
							);
				}
				if (secret.state === "error") throw new Error(secret.detail);
			}
			const extension = buildScriptAppExtension({
				slug,
				serverName: connector.server,
				connector,
				pack: scriptPack,
				appPacks: options.appPacks,
				workerPool: appWorkerPool,
				gateHook: gateHookFor(connector.server),
				getAuth: () => secretOf(connector.server, account),
				getRedactionSecrets: () => redactionSecretsOf(connector.server, account),
				...(options.fetch ? { fetch: options.fetch as WebFetchFn } : {}),
				...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
			});
			return extension;
		}
		const connection = await connect(connector.server, account, expectedEpoch);
		// The tools of this bot redact the secrets of ITS account before any text reaches the model, reading them per call: a
		// rotation must also redact the NEW secret (statement in docs/connectors-design.md, slice 3). For a `static-oauth`
		// app that is the access token AND the owner's client secret (docs/google-design.md D6).
		const getSecrets = () => redactionSecretsOf(connector.server, account);
		const namespace: ToolNamespace = {
			name: mcpNamespace(connector.server),
			description: `Tools of the ${connector.server} connector.`,
		};
		const tools = connection.tools.flatMap((tool) => {
			const mode = connector.tools[tool.name];
			return mode === undefined || mode === "off"
				? []
				: [mcpTool(connection, connector.server, namespace, tool, mode, getSecrets)];
		});
		const preset =
			tools.length > 0 && connection.config.preset
				? presets.find((one) => one.id === connection.config.preset)
				: undefined;
		const customPackId = tools.length > 0 ? customPackIds.get(connector.server) : undefined;
		const customPack = customPackId ? options.appPacks?.get(customPackId) : undefined;
		const skillText = preset
			? renderConnectorPresetSkill(preset)
			: customPack?.skill && customPack.manifest
				? `${customPack.manifest.label} guide (${customPack.skill.description}):\n\n${customPack.skill.body}`
				: undefined;
		const skillSectionId = preset?.id ?? customPack?.id;
		const extension = defineExtension({
			name: connectorExtensionName(connector.server, slug),
			namespace,
			namespaces: [namespace],
			tools,
			hooks: [hook(ToolTask, { beforeTool: gateHookFor(connector.server) })],
			...(skillText !== undefined && skillSectionId !== undefined
				? {
						sections: [
							section(`connector-skill-${skillSectionId}`, () => skillText, { tag: true }),
						],
					}
				: {}),
		});
		return extension;
	}

	/**
	 * Placeholder extension while a connector is connecting or reconnecting (`ToolNamespace.pending`, pi-durable@1.10.0):
	 * unrelated tools keep running immediately while calls targeting this namespace wait for its tools to arrive.
	 */
	function pendingConnectorExtension(slug: string, server: string): Extension {
		const namespace: ToolNamespace = {
			name: mcpNamespace(server),
			description: `Tools of the ${server} connector (connecting).`,
			pending: true,
		};
		return defineExtension({
			name: connectorExtensionName(server, slug),
			namespace,
			namespaces: [namespace],
			tools: [],
			hooks: [hook(ToolTask, { beforeTool: gateHookFor(server) })],
		});
	}

	/** Extension names installed per CONNECTION (`server@account`): the count that decides when a client may close. */
	const installedOf = new Map<string, Set<string>>();

	/**
	 * Count an installed extension under its connection (a replacing install of the same name counts once), and drop it from
	 * every OTHER connection's count: the extension name carries the server but not the account, so a bot that switches
	 * account installs under the same name, and the previous account's client must not stay open with nobody calling it.
	 */
	async function countInstalled(key: string, name: string): Promise<void> {
		for (const [otherKey, names] of installedOf) {
			if (otherKey === key) continue;
			if (names.delete(name)) await release(otherKey);
		}
		const names = installedOf.get(key) ?? new Set<string>();
		installedOf.set(key, names);
		names.add(name);
	}

	/** Connections released while they were still being made. */
	const dropped = new Set<string>();
	/** Connections forcibly invalidated while they were still being made (bypasses `installedOf` and `buildLeases`). */
	const invalidated = new Set<string>();
	/** In-flight `installFor` leases per `server@account`: prevents `catalog()` cleanup from closing a shared client mid-install. */
	const buildLeases = new Map<string, number>();

	/** Remove and close one cached connection unconditionally. */
	async function closeCached(key: string): Promise<void> {
		const connection = connections.get(key);
		if (!connection) return;
		connections.delete(key);
		await connection.client.close().catch(() => {});
	}

	/**
	 * Close one connection when no installed extension or build lease uses it any more. A connection still being made is
	 * marked for release instead (`dropped`): it has an owner only once its extension exists, so it is closed as soon as
	 * it lands unless something counted it meanwhile.
	 */
	async function release(key: string): Promise<void> {
		if ((installedOf.get(key)?.size ?? 0) > 0) return;
		if ((buildLeases.get(key) ?? 0) > 0) return;
		installedOf.delete(key);
		if (connecting.has(key)) {
			dropped.add(key);
			return;
		}
		await closeCached(key);
	}

	/**
	 * Close the connection of `key` WHATEVER counts it (including active `buildLeases`), before the extensions that do are
	 * rebuilt (`refresh` / `reloadAppPacks`): one still being made is marked `invalidated` and closed unconditionally when
	 * it lands. Nothing is handed that connection again: the next `connect` reads the vault.
	 */
	async function invalidate(key: string): Promise<void> {
		installedOf.delete(key);
		if (connecting.has(key)) {
			invalidated.add(key);
			return;
		}
		await closeCached(key);
	}

	/**
	 * How many `catalog` calls are reading one connection right now. A listing opens a client (it must, to list) but is not
	 * an owner: when the last caller of a connection nobody installed finishes, it is closed (review MINOR). A count, not
	 * a flag, so two overlapping listings do not close the client under each other.
	 */
	const catalogReaders = new Map<string, number>();

	/** Build and install bot `slug`'s extension for `connector`, counting the connection it uses. */
	async function installFor(
		slug: string,
		connector: ConnectorRecord,
		retryOptions?: {
			retryAttempt: number;
			generation: number;
			epoch: number;
			lockCommit?: boolean;
		},
	): Promise<Extension> {
		const account = connectorAccount(connector);
		const key = connectorConnectionKey(connector.server, account);
		const sKey = statusKey(slug, connector.server);
		const epochAtStart = retryOptions ? retryOptions.epoch : closeEpoch;
		const gen = retryOptions ? retryOptions.generation : cancelRetry(slug, connector.server);
		const nextAttempt = retryOptions?.retryAttempt ?? 0;
		const lockCommit = retryOptions?.lockCommit === true;
		if (closeEpoch !== epochAtStart || retryGen.get(sKey) !== gen) {
			throw new Error("connector install superseded");
		}
		const runCommit = async (fn: () => Promise<void>): Promise<void> =>
			lockCommit ? withBotLock(open(), slug, fn) : fn();
		const stillAssigned = async (): Promise<"ok" | "removed" | "superseded"> => {
			if (closeEpoch !== epochAtStart || retryGen.get(sKey) !== gen) {
				return "superseded";
			}
			if (!lockCommit) return "ok";
			if (!harness) return "superseded";
			const current = await botBySlug(open(), slug);
			if (!harness || closeEpoch !== epochAtStart || retryGen.get(sKey) !== gen) {
				return "superseded";
			}
			const named = (current?.connectors ?? []).find((c) => c.server === connector.server);
			if (!current || !named) return "removed";
			if (connectorAccount(named) !== account) return "superseded";
			return "ok";
		};
		buildLeases.set(key, (buildLeases.get(key) ?? 0) + 1);
		if (registry && statuses.get(sKey)?.state !== "ready") {
			installed().install(pendingConnectorExtension(slug, connector.server));
		}
		try {
			const extension = await build(slug, connector, epochAtStart);
			await runCommit(async () => {
				const state = await stillAssigned();
				if (state === "removed") {
					await dropExtension(connectorExtensionName(connector.server, slug));
					if (statuses.delete(sKey)) notifyStatus(slug);
					return;
				}
				if (state !== "ok") return;
				remember(slug, connector.server, account, "ready");
				installed().install(extension);
				await countInstalled(key, extension.name);
			});
			return extension;
		} catch (error) {
			const detail = await redactFor(connector.server, account, errorText(error));
			await runCommit(async () => {
				const assigned = await stillAssigned();
				if (assigned === "removed") {
					await dropExtension(connectorExtensionName(connector.server, slug));
					if (statuses.delete(sKey)) notifyStatus(slug);
					return;
				}
				if (assigned !== "ok") return;
				// Fail closed across an ACCOUNT SWITCH too: the extension name does not carry the account, so a build that failed
				// must not leave the previous account's extension (and client, and token) selectable under that name. Dropping it
				// is what makes "needs credential" mean no tools at all, rather than the tools of the account the bot just left.
				await dropExtension(connectorExtensionName(connector.server, slug));
				// A Google service-off link (docs/google-design.md §5) was already checked in `connect` (the one place every
				// caller goes through), so the URL here is Google's own or the error is a plain one: nothing to re-check.
				const activationUrl =
					error instanceof ConnectorAppDisabledError ? error.activationUrl : undefined;
				const state: ConnectorStatus["state"] =
					error instanceof ConnectorNeedsReconnectError
						? "reconnect"
						: error instanceof ConnectorNeedsSetupError
							? "needs-setup"
							: error instanceof ConnectorNeedsCredentialError
								? "needs-credential"
								: "unavailable";
				// The reason goes where a UI can read it: a connector whose account has no credential is not installed (no
				// tools), and `status()` says "needs credential" instead of only throwing.
				remember(slug, connector.server, account, state, detail, activationUrl);
				if (state === "unavailable" && nextAttempt < retryDelaysMs.length) {
					scheduleRetry(slug, connector.server, nextAttempt, gen, epochAtStart);
				}
			});
			// The THROWN message is redacted too (review MAJOR 2): callers log it (`setBotConnectors`, a route) and a raw
			// secret must not travel in it. The type is kept, because the caller decides on it (a missing credential is
			// saved with a status, an unreachable server fails the change).
			if (error instanceof ConnectorNeedsReconnectError)
				throw new ConnectorNeedsReconnectError(connector.server, account);
			if (error instanceof ConnectorNeedsSetupError)
				throw new ConnectorNeedsSetupError(connector.server, account, detail);
			if (error instanceof ConnectorNeedsCredentialError)
				throw new ConnectorNeedsCredentialError(connector.server, account, detail);
			if (error instanceof ConnectorAppDisabledError) throw error;
			throw new Error(detail);
		} finally {
			const left = (buildLeases.get(key) ?? 1) - 1;
			if (left <= 0) buildLeases.delete(key);
			else buildLeases.set(key, left);
			if (left <= 0 && (catalogReaders.get(key) ?? 0) === 0) await release(key);
		}
	}

	/**
	 * A Google service-off error whose `activationUrl` is still Google's, or a plain error with its sentence when redacting this
	 * account's secrets would ALTER it.
	 *
	 * The link is Google's own URL and the ONE thing of a refused body that leaves core, so it obeys the rule every text here
	 * does: an address redaction changes is not Google's link but a copy of a credential in a query string, and it is dropped
	 * (the status and the plain sentence stay). Checked in `connect`, the one place `install`, `catalog` and `callReadTool` all
	 * go through, so no caller can be handed the leaky address.
	 */
	async function withoutLeakyUrl(
		error: ConnectorAppDisabledError,
		server: string,
		account: string,
	): Promise<Error> {
		// `unchangedAfterRedaction` answers the SAME url when it may travel, so the error object itself is kept then.
		return (await unchangedAfterRedaction(server, account, error.activationUrl)) === undefined
			? new Error(error.message)
			: error;
	}

	/** `url` when redacting this account's secrets leaves it byte-identical, `undefined` when it would alter it. */
	async function unchangedAfterRedaction(
		server: string,
		account: string,
		url: string,
	): Promise<string | undefined> {
		return (await redactFor(server, account, url)) === url ? url : undefined;
	}

	/** Uninstall the extension called `name` and drop it from every connection's count, closing any left unused. */
	async function dropExtension(name: string): Promise<void> {
		installed().uninstall(name);
		for (const [key, names] of installedOf) {
			if (!names.delete(name)) continue;
			await release(key);
		}
	}

	/**
	 * The gate: decisions D1-D4, ONE implementation attached to every bot's connector extension (review MINOR 4). The hook
	 * sees every tool call, model-issued and nested — `call.parent` is set for the latter — and returns at once for any
	 * name outside the MCP namespace, so a bot's other tools keep their own gates (`bash` and `ask_bot` still go through
	 * approvals.ts and team.ts).
	 */
	function connectorDecisionBlockText(
		call: { server: string; tool: string },
		decision: "denied" | "cancelled" | "expired",
	): string {
		if (decision === "cancelled") {
			return `${call.tool} on ${call.server} was cancelled by the user's new message. Nothing was sent.`;
		}
		if (decision === "expired") {
			return `${call.tool} on ${call.server} expired without approval. Nothing was sent.`;
		}
		return `The user denied calling ${call.tool} on ${call.server}. Nothing was sent; do not retry it.`;
	}

	function gateHookFor(server: string) {
		// The prefix of THIS server's tool names (`mcp__<server>__`), so a bot with two connectors runs exactly one gate per
		// call: two passes would consume a grant on the first and raise a second card on the second.
		const prefix = `${mcpNamespace(server)}__`;
		return async (call: ToolHookCall, api: HookApi, context: Context) => {
			if (!call.name.startsWith(prefix)) return undefined;
			const blocking = (text: string) => ({ block: text });
			const record = await botForConversation(api, api.conversationId);
			// Fail closed: an MCP name reached a conversation whose bot cannot be read.
			if (!record) return blocking(connectorUnknownText(call.name));
			const target = callTarget(record, call.name);
			if (target.kind === "block") return blocking(target.text);
			const sigKey = `approval:tool:${Number(api.taskId)}:${call.id}`;
			const sig = await api.readSignal(ApprovalDecisionSignal, sigKey, context);
			const accountChangedText = () =>
				`The account for ${target.server} changed since this approval was requested. Nothing was sent; retry if you want to request approval for the current account.`;
			if (sig?.kind === "value") {
				if (sig.value.decision === "allowed") {
					const cards = await listApprovals(api, api.conversationId);
					const matchedCard =
						cards.find((card) => card.id === sig.value.cardId) ??
						cards.findLast(
							(card) =>
								card.kind === "tool" && card.task === Number(api.taskId) && card.callId === call.id,
						);
					if (matchedCard && (matchedCard.account ?? DEFAULT_ACCOUNT) !== target.account) {
						return blocking(accountChangedText());
					}
					return undefined;
				}
				return blocking(
					connectorDecisionBlockText(
						{ server: target.server, tool: target.tool },
						sig.value.decision,
					),
				);
			}
			if (sig?.kind === "expired") {
				await options.approvals.expireDue(record.slug, api.conversationId);
				return blocking(
					connectorDecisionBlockText({ server: target.server, tool: target.tool }, "expired"),
				);
			}
			const existingCards = await listApprovals(api, api.conversationId);
			const ownCard = existingCards.findLast(
				(card) =>
					card.kind === "tool" && card.task === Number(api.taskId) && card.callId === call.id,
			);
			if (ownCard) {
				const sameAccount = (ownCard.account ?? DEFAULT_ACCOUNT) === target.account;
				if (ownCard.status === "allowed") {
					if (!sameAccount) return blocking(accountChangedText());
					return undefined;
				}
				if (ownCard.status === "pending" && sameAccount) {
					if (ownCard.expiresAt > 0 && ownCard.expiresAt <= clock()) {
						await options.approvals.expireDue(record.slug, api.conversationId);
						return blocking(
							connectorDecisionBlockText({ server: target.server, tool: target.tool }, "expired"),
						);
					}
					return {
						sleep: {
							signals: [ApprovalDecisionSignal.key(sigKey)],
							...(ownCard.expiresAt > 0 ? { until: ownCard.expiresAt } : {}),
						},
					};
				}
				if (
					sameAccount &&
					(ownCard.status === "denied" ||
						ownCard.status === "cancelled" ||
						ownCard.status === "expired")
				) {
					return blocking(
						connectorDecisionBlockText(
							{ server: target.server, tool: target.tool },
							ownCard.status,
						),
					);
				}
			}
			const breaker = await checkDenialBreaker(api, api.conversationId, [
				`tool:${target.server.toLowerCase()}:${target.tool.toLowerCase()}`,
				`tool:${target.server.toLowerCase()}`,
			]);
			if (breaker.tripped) {
				return blocking(denialBreakerBlockText(breaker.label, breaker.count));
			}
			// "off" never resolves to a tool (the conversation filters it out), so it cannot reach here; if it ever did, it must
			// not fall through as a write or skip via baselineRun.
			if (target.mode === "off") return blocking(connectorUnknownText(call.name));
			const permissions = await readPermissions(api);
			const skippable = target.mode === "read" || target.mode === "allow";
			const baselineRun = skippable && permissions.mode !== "ask";
			const relevant =
				skippable &&
				(permissions.askRules.length > 0 || (!baselineRun && permissions.allowRules.length > 0));
			const rawSecretKind = argsLookLikeSecret(call.arguments);
			const rawOutboundHit =
				rawSecretKind === undefined ? argsOutboundSensitive(call.arguments) : undefined;
			if (baselineRun && !relevant && rawSecretKind === undefined && rawOutboundHit === undefined)
				return undefined;
			// Both the hash and the text walk the arguments: a structure nested too deeply to walk is refused, because a card
			// the user cannot read is not an approval (fail closed, review MINOR 3).
			const shown = describeArguments(call.arguments);
			if (!shown.ok)
				return blocking(connectorComplexArgsText({ server: target.server, tool: target.tool }));
			const { hash, text: argsText } = shown;
			const dir = connectorGrantDir(options.dataDir, record.slug);
			// The one-shot grant an Allow wrote: consumed here, so the same call again asks again.
			const granted = takeConnectorGrant(
				dir,
				{ server: target.server, account: target.account, tool: target.tool, argsHash: hash },
				clock(),
			);
			if (granted) return undefined;
			// Always redact secret-looking or outbound sensitive arguments before persisting any approval card or auto-allow
			// record (for every mode, not only `review`). `hash` stays on the raw arguments so `takeConnectorGrant` matches on retry.
			let cardArgsText = argsText;
			const secretKind = rawSecretKind ?? looksLikeSecret(argsText);
			const outboundHit =
				secretKind === undefined
					? (rawOutboundHit ?? detectOutboundSensitive(argsText))
					: undefined;
			if (secretKind !== undefined) {
				try {
					const redacted = redactOutboundArgs(redactSecretArgs(call.arguments));
					const preview = argsPreview(redacted);
					cardArgsText =
						argsLookLikeSecret(redacted) === undefined &&
						looksLikeSecret(preview) === undefined &&
						argsOutboundSensitive(redacted) === undefined &&
						detectOutboundSensitive(preview) === undefined
							? preview
							: `[redacted: arguments look like ${secretKind}]`;
				} catch {
					cardArgsText = `[redacted: arguments look like ${secretKind}]`;
				}
			} else if (outboundHit !== undefined) {
				try {
					const redacted = redactOutboundArgs(call.arguments);
					const preview = argsPreview(redacted);
					cardArgsText =
						argsOutboundSensitive(redacted) === undefined &&
						detectOutboundSensitive(preview) === undefined
							? preview
							: `[redacted: arguments look like ${outboundHit.category}]`;
				} catch {
					cardArgsText = `[redacted: arguments look like ${outboundHit.category}]`;
				}
			}
			const reason: Approval["reason"] =
				secretKind !== undefined
					? { kind: "secret", detail: secretKind }
					: outboundHit !== undefined
						? { kind: outboundHit.kind, detail: outboundHit.category }
						: undefined;
			let rule: Approval["rule"];
			if (target.mode === "review") {
				let argsJson: string | undefined;
				try {
					argsJson = JSON.stringify(call.arguments) ?? "null";
				} catch {
					argsJson = undefined;
				}
				const burstKey = `${record.slug}\0${target.server}\0${target.tool}`;
				const decision = await withReviewLock(burstKey, async () => {
					if (permissions.mode === "ask") return { kind: "card" as const };
					if (!(await isDirectChat(api, record))) return { kind: "card" as const };
					if (permissions.allowRules.length === 0) return { kind: "card" as const };
					if (argsJson === undefined || argsJson.length > RULE_JUDGE_ARGS_MAX)
						return { kind: "card" as const };
					if (secretKind !== undefined || outboundHit !== undefined)
						return { kind: "card" as const };
					if (isReviewBurstCapped(burstKey, clock())) return { kind: "card" as const };
					if (
						hasRuleClaim(
							`{"tool":${JSON.stringify(target.tool)},"server":${JSON.stringify(target.server)},"arguments":${argsJson}}`,
							[],
						)
					)
						return { kind: "card" as const };
					const verdict = options.judge
						? await options.judge(api, {
								tool: target.tool,
								server: target.server,
								args: call.arguments,
								ask: permissions.askRules,
								allow: permissions.allowRules,
								cacheAllow: false,
							})
						: { kind: "failed" as const };
					if (verdict.kind === "allow") {
						const now = clock();
						await options.approvals.recordAutoAllowedTool({
							bot: record,
							conversationId: api.conversationId,
							task: Number(api.taskId),
							callId: call.id,
							server: target.server,
							account: target.account,
							tool: target.tool,
							argsText: cardArgsText,
							argsHash: hash,
							rule: { kind: "matched", text: verdict.rule.text },
							at: now,
						});
						recordReviewAllow(burstKey, now);
						return { kind: "allow" as const };
					}
					if (verdict.kind === "ask")
						return {
							kind: "card" as const,
							rule: { kind: "matched" as const, text: verdict.rule.text },
						};
					if (verdict.kind === "failed")
						return { kind: "card" as const, rule: { kind: "failed" as const } };
					return { kind: "card" as const };
				});
				if (decision.kind === "allow") return undefined;
				if (decision.rule) rule = decision.rule;
			} else if (relevant && secretKind === undefined && outboundHit === undefined) {
				const verdict = options.judge
					? await options.judge(api, {
							tool: target.tool,
							server: target.server,
							args: call.arguments,
							ask: permissions.askRules,
							allow: baselineRun ? [] : permissions.allowRules,
						})
					: { kind: "failed" as const };
				if (verdict.kind === "allow" || (verdict.kind === "none" && baselineRun)) return undefined;
				if (verdict.kind === "ask") rule = { kind: "matched", text: verdict.rule.text };
				if (verdict.kind === "failed") rule = { kind: "failed" };
			}
			// A throw here blocks the call (pi-durable harness/tool.js:75-92 turns a hook error into the block reason), which is
			// the fail-closed answer: no card stored, no call made.
			const outcome = await options.approvals.raiseTool({
				bot: record,
				conversationId: api.conversationId,
				task: Number(api.taskId),
				callId: call.id,
				server: target.server,
				account: target.account,
				tool: target.tool,
				argsText: cardArgsText,
				argsHash: hash,
				parkedSignal: { taskId: Number(api.taskId), key: sigKey },
				...(rule ? { rule } : {}),
				...(reason ? { reason } : {}),
			});
			if (outcome.kind === "capped")
				return blocking(
					connectorCappedText({
						server: target.server,
						tool: target.tool,
						pendingCards: outcome.pendingCards,
					}),
				);
			const card = outcome.approval;
			if (!card) return blocking(connectorBlockText({ server: target.server, tool: target.tool }));
			if (
				outcome.kind === "duplicate" &&
				(card.task !== Number(api.taskId) || card.callId !== call.id)
			) {
				return blocking(connectorBlockText({ server: target.server, tool: target.tool }));
			}
			if (card.status === "allowed") return undefined;
			if (card.status !== "pending") {
				const status =
					card.status === "cancelled" || card.status === "expired" ? card.status : "denied";
				return blocking(
					connectorDecisionBlockText({ server: target.server, tool: target.tool }, status),
				);
			}
			return {
				sleep: {
					signals: [ApprovalDecisionSignal.key(sigKey)],
					...(card.expiresAt > 0 ? { until: card.expiresAt } : {}),
				},
			};
		};
	}

	/** Code mode extension (decision C): scripts see a server's tools grouped by its extension's namespace. */
	const scriptExtension = createCodemodeExtension({
		sandbox: codeSandbox(),
		// Compact `api()` discovery (pi-durable@1.9.0+): list namespaces/names only, never dump full schemas every turn.
		inlineBudget: DEFAULT_CODEMODE_INLINE_BUDGET,
		// No `models.*` globals: a connector script needs tools, not a second way to spend the owner's tokens.
		models: false,
	});
	const codemode = defineExtension({
		...scriptExtension,
		hooks: [
			...(scriptExtension.hooks ?? []),
			hook(ToolTask, {
				async afterTool(call, result, api, context) {
					if (call.name !== CODEMODE_TOOL_NAME) return;
					const details = result.details as CodemodeToolDetails | undefined;
					if (
						!details?.calls.some((row) => row.name.startsWith("mcp__") && row.args.endsWith("..."))
					)
						return;
					const record = await botForConversation(api, api.conversationId);
					// Read the inputs before the caller retires them, like codemode's replay check.
					const calls = await Promise.all(
						details.calls.map(async (row) => {
							if (!row.args.endsWith("...")) return row;
							const target = resolveConnectorCall(row.name, record?.connectors);
							if (!target) return row;
							const child = await api.snapshot(NestedCallDoc, api.taskId, `c${row.id}`, context);
							if (child?.taskId === undefined) return row;
							const input = (await open().getTask(child.taskId, context))?.input as
								| ToolTaskInput
								| undefined;
							if (input?.kind !== "nested" || input.call.name !== row.name) return row;
							const { count } = connectorAction(target.server, target.tool, input.call.arguments);
							return count === undefined ? row : { ...row, count };
						}),
					);
					return { ...result, details: { ...details, calls } };
				},
			}),
		],
	});

	return {
		codemode,
		vault,
		oauth,
		presets,
		attach(h, r) {
			harness = h;
			registry = r;
		},
		async restore(restoreOptions) {
			const epoch = closeEpoch;
			const bots = await listBots(open());
			for (const record of bots) {
				for (const connector of record.connectors ?? []) {
					if (statuses.get(statusKey(record.slug, connector.server))?.state !== "ready") {
						installed().install(pendingConnectorExtension(record.slug, connector.server));
					}
				}
			}
			const waitMs = restoreOptions?.waitMs;
			if (waitMs === undefined) {
				const tasks = bots.flatMap((record) =>
					(record.connectors ?? []).map((connector) => installOrReport(record.slug, connector)),
				);
				await Promise.allSettled(tasks);
				return;
			}
			const tasks: Promise<void>[] = [];
			for (const record of bots) {
				for (const connector of record.connectors ?? []) {
					const slug = record.slug;
					const server = connector.server;
					const gen = cancelRetry(slug, server);
					const task: Promise<void> = installOrReport(slug, connector, {
						retryAttempt: 0,
						generation: gen,
						epoch,
						lockCommit: true,
					})
						.then(() => undefined)
						.catch((error) => {
							if (closeEpoch !== epoch) return;
							process.stderr.write(
								`pi-bot connectors: restore for ${slug}/${server} aborted: ${errorText(error)}\n`,
							);
						})
						.finally(() => {
							pendingRestores.delete(task);
						});
					pendingRestores.add(task);
					tasks.push(task);
				}
			}
			if (waitMs <= 0 || tasks.length === 0) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled(tasks),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, waitMs);
						timer.unref();
					}),
				]);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		},
		exclusive,
		servers() {
			return [...servers];
		},
		addServer(entry) {
			return exclusive(async () => {
				// The catalog's `app-*` names are not the owner's to take. Only the ADD is refused: a server the install already
				// holds under one (supplied by it, or a custom one from before this rule) keeps working, and the catalog shows
				// that app as unavailable instead (connector-presets.ts).
				const preset = presetByServerName(entry.name, presets);
				if (preset)
					throw new ConnectorServerError(
						`That name is kept for the ${preset.label} app: use another name`,
					);
				if (servers.some((known) => known.name === entry.name))
					throw new ConnectorServerConflictError(
						`there is already a server named ${JSON.stringify(entry.name)}`,
					);
				// A cap, not a policy (review m4): a mis-click or a client loop must not fill the file and the catalog.
				if (ownedServers.length >= MAX_CONNECTOR_SERVERS)
					throw new ConnectorServerConflictError(
						`at most ${MAX_CONNECTOR_SERVERS} servers can be added`,
					);
				const config = serverConfigOf(entry);
				// Stored first: a write that fails leaves the server unknown rather than usable until the next restart.
				serverStore.save([...ownedServers, entry]);
				ownedServers = [...ownedServers, entry];
				servers.push(config);
				return config;
			});
		},
		removeServer(name) {
			return exclusive(async () => {
				if (installServerNames.has(name)) return false;
				if (!ownedServers.some((entry) => entry.name === name)) return false;
				const usedBy = async (): Promise<string[]> =>
					(await listBots(open()))
						.filter((record) =>
							(record.connectors ?? []).some((connector) => connector.server === name),
						)
						.map((record) => record.slug);
				const conflict = (users: string[]): ConnectorServerConflictError =>
					new ConnectorServerConflictError(
						`${name} is still used by ${users.join(", ")}: turn it off for ${users.length === 1 ? "that bot" : "those bots"} first`,
					);
				const users = await usedBy();
				if (users.length > 0) throw conflict(users);
				// The secrets go first: if the file write then fails, the server is still listed and needs its keys again,
				// rather than gone with keys left behind for a later server of the same name.
				await vault.removeServer(name);
				// Re-checked after the wipe (review m2): a bot that started naming it in between would otherwise be left
				// pointing at a server nobody can add back with its secrets. The server goes back into the file, and the
				// caller gets the conflict, so the owner turns it off for that bot and removes it again.
				const appeared = await usedBy();
				if (appeared.length > 0) {
					serverStore.save(ownedServers);
					throw conflict(appeared);
				}
				serverStore.save(ownedServers.filter((entry) => entry.name !== name));
				ownedServers = ownedServers.filter((entry) => entry.name !== name);
				servers.splice(
					servers.findIndex((known) => known.name === name),
					1,
				);
				// A catalog app whose name the removed server held (a legacy custom one) is back in the registry NOW, not at the
				// next start: the catalog already offers it, so a bot naming it must not hear "unknown server". No grant comes
				// with it (the wipe above took the custom server's entries too): a bot that enables it reports "reconnect".
				const preset = presetByServerName(name, presets);
				if (preset) {
					const config = presetServer(preset);
					servers.push(config);
				}
				return true;
			});
		},
		async catalog(server, account = DEFAULT_ACCOUNT) {
			const httpPack = httpPacks.get(server);
			if (httpPack) {
				return httpPack.manifest.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					mode: tool.access,
				}));
			}
			const scriptPack = scriptPacks.get(server);
			if (scriptPack) {
				return scriptPack.manifest.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					mode: tool.access,
				}));
			}
			const key = connectorConnectionKey(server, account);
			catalogReaders.set(key, (catalogReaders.get(key) ?? 0) + 1);
			try {
				const connection = await connect(server, account);
				// A catalog app's modes are the catalog's own decision (§2), not the server's hints; every other server goes by them (D2).
				const preset = connection.config.preset
					? presets.find((one) => one.id === connection.config.preset)
					: undefined;
				return connection.tools.map((tool) => ({
					name: tool.name,
					...(tool.title === undefined ? {} : { title: tool.title }),
					...(tool.description === undefined ? {} : { description: tool.description }),
					mode: preset ? presetToolMode(preset, tool) : defaultToolMode(tool),
				}));
			} finally {
				// `catalog` does not OWN the client it opened (review MINOR): a listing is a settings-screen read, not a
				// connection a bot calls through. When the last reader finishes and no installed extension uses the
				// connection, it is closed, so browsing a server leaves nothing open; a bot that already uses it keeps it.
				const left = (catalogReaders.get(key) ?? 1) - 1;
				if (left <= 0) catalogReaders.delete(key);
				else catalogReaders.set(key, left);
				if (left <= 0) await release(key);
			}
		},
		install: installFor,
		redactError,
		async uninstall(slug, server) {
			cancelRetry(slug, server);
			await dropExtension(connectorExtensionName(server, slug));
			// The status goes with the extension (review MINOR): a connector the owner removed must not keep reporting
			// "needs credential" in a settings screen that reads statuses by bot.
			if (statuses.delete(statusKey(slug, server))) notifyStatus(slug);
		},
		async reloadAppPacks() {
			return exclusive(async () => {
				if (!options.appPacks) return [];
				options.appPacks.reload();
				const { changed, removed } = syncAppPacks();
				const affected = [...new Set([...changed, ...removed])];
				if (affected.length > 0 && harness) {
					const bots = await listBots(open());
					for (const serverName of affected) {
						// Drop any open MCP client for this server before rebuilding or failing closed.
						for (const [key, conn] of [...connections.entries()]) {
							if (conn.server === serverName) await invalidate(key);
						}
						const targets = bots.flatMap((record) =>
							(record.connectors ?? [])
								.filter((connector) => connector.server === serverName)
								.map((connector) => ({ slug: record.slug, connector })),
						);
						for (const { slug, connector } of targets) {
							await withBotLock(open(), slug, async () => {
								await dropExtension(connectorExtensionName(connector.server, slug));
								await release(
									connectorConnectionKey(connector.server, connectorAccount(connector)),
								);
								if (removed.includes(serverName)) {
									cancelRetry(slug, connector.server);
									remember(
										slug,
										connector.server,
										connectorAccount(connector),
										"unavailable",
										`App pack "${serverName}" is no longer approved or was removed.`,
									);
									return;
								}
								await installOrReport(slug, connector);
							});
						}
					}
				}
				return options.appPacks.summaries();
			});
		},
		connected() {
			return [...connections.values()].map((connection) =>
				connectorConnectionKey(connection.server, connection.account),
			);
		},
		status(slug) {
			return statusOf(slug);
		},
		subscribeStatus(listener) {
			statusListeners.add(listener);
			return () => {
				statusListeners.delete(listener);
			};
		},
		async refresh(server, account) {
			// A credential change (a secret stored, rotated or removed): every bot's connector on that (server, account) is
			// rebuilt from scratch — its extension dropped, its client closed, then built again. A NEW secret alone would
			// need no reconnect (each request reads the vault), but a REMOVED one must leave nothing callable, and a
			// connector that had no client at all (no secret when it was saved) has to be connected now.
			//
			// A read of the registry that FAILS is not "no bots" (review MINOR): swallowing it would report success while
			// nothing was rebuilt. The rebuild then runs under each bot's lock, like every other change to a bot's
			// connectors (`setBotConnectors`, deletion), so it cannot interleave with one and leave half a switch behind.
			const bots = await listBots(open());
			const targets = bots.flatMap((record) =>
				(record.connectors ?? [])
					.filter(
						(connector) =>
							connector.server === server &&
							(account === undefined || connectorAccount(connector) === account),
					)
					.map((connector) => ({ slug: record.slug, connector })),
			);
			// A grant or credential that is GONE must not live on in a client another bot still counts (PR 75 review): the
			// connection of that (server, account) is closed and leaves the cache BEFORE any extension is rebuilt. Rebuilt one
			// at a time, each bot found the other still holding the client, `connect` handed it back without the vault check, the
			// catalog listed a signed-out app's tools and an import attached the app to a new bot. One still being made is
			// closed when it lands; every rebuild below then goes through `connect`, which reads the vault again.
			if (servers.some((known) => known.name === server && known.auth)) {
				const accounts =
					account === undefined
						? [...new Set(targets.map(({ connector }) => connectorAccount(connector)))]
						: [account];
				for (const one of accounts)
					if ((await secretOf(server, one)).state === "missing")
						await invalidate(connectorConnectionKey(server, one));
			}
			for (const { slug, connector } of targets)
				await withBotLock(open(), slug, async () => {
					// Re-read inside the lock: the record may have changed (or the bot gone) while this waited.
					const current = await botBySlug(open(), slug);
					const named = (current?.connectors ?? []).find(
						(candidate) => candidate.server === connector.server,
					);
					if (!current || !named) {
						cancelRetry(slug, connector.server);
						await dropExtension(connectorExtensionName(connector.server, slug));
						if (statuses.delete(statusKey(slug, connector.server))) notifyStatus(slug);
						return;
					}
					await dropExtension(connectorExtensionName(connector.server, slug));
					await release(connectorConnectionKey(connector.server, connectorAccount(named)));
					// Never throws: a connector that still cannot be built reports its status (installOrReport).
					await installOrReport(slug, named);
				});
		},
		async callReadTool(slug, server, tool, args = {}) {
			const permissions = await readPermissions(open());
			if (permissions.mode === "ask") throw new ConnectorPollApprovalError();
			const record = await botBySlug(open(), slug);
			if (!record) throw new Error(`unknown bot ${JSON.stringify(slug)}`);
			const target = callTarget(record, connectorToolName(server, tool));
			if (target.kind !== "call") throw new Error(target.text);
			// Built names are sanitized (`a-b` and `a_b` collide): the match must be on the exact server and tool.
			if (target.server !== server || target.tool !== tool)
				throw new Error(connectorUnknownText(connectorToolName(server, tool)));
			if (target.mode !== "read") {
				throw new Error(
					`poll triggers can only call a read tool, but "${server}.${tool}" is set to "${target.mode}"`,
				);
			}
			if (argsLookLikeSecret(args) !== undefined) {
				throw new ConnectorPollApprovalError("the request looks like it includes a secret");
			}
			if (argsOutboundSensitive(args) !== undefined) {
				throw new ConnectorPollApprovalError(
					"the request looks like it shares sensitive personal or payment details",
				);
			}
			if (permissions.askRules.length > 0) {
				const verdict = options.judge
					? await options.judge(
							{
								snapshot: open().snapshot.bind(open()),
								snapshotAsOf: open().snapshotAsOf.bind(open()),
								conversationId: record.conversationId,
								source: "routine",
							},
							{ tool, server, args, ask: permissions.askRules, allow: [] },
						)
					: { kind: "failed" as const };
				if (verdict.kind !== "none")
					throw new ConnectorPollApprovalError(
						verdict.kind === "ask"
							? "the action matches an Always ask rule"
							: "your rules could not be checked",
					);
			}
			const connector = (record.connectors ?? []).find((c) => c.server === server);
			const account = connector ? connectorAccount(connector) : DEFAULT_ACCOUNT;
			const connection = await connect(server, account);
			const secrets = await redactionSecretsOf(server, account);
			return callRedacted(connection, tool, args, (text) => redactWithAll(text, secrets));
		},
		async retry(slug, server) {
			return withBotLock(open(), slug, async () => {
				const record = await botBySlug(open(), slug);
				if (!record) throw new UnknownBotError(slug);
				const connectors = record.connectors ?? [];
				if (server !== undefined) {
					const target = connectors.find((candidate) => candidate.server === server);
					if (!target) throw new UnknownConnectorError(slug, server);
					cancelRetry(slug, target.server);
					await installOrReport(slug, target);
					return statusOf(slug);
				}
				const targets = connectors.filter((candidate) => {
					const known = statuses.get(statusKey(slug, candidate.server));
					return known === undefined || known.state === "unavailable";
				});
				for (const target of targets) cancelRetry(slug, target.server);
				await Promise.allSettled(targets.map((target) => installOrReport(slug, target)));
				return statusOf(slug);
			});
		},
		async close() {
			closeEpoch += 1;
			cancelAllRetries();
			const clients = [...connections.values()];
			const inFlight = [...connectingClients];
			connections.clear();
			connectingClients.clear();
			installedOf.clear();
			buildLeases.clear();
			dropped.clear();
			invalidated.clear();
			statuses.clear();
			statusListeners.clear();
			// Close in-flight handshakes first so background restores unblock immediately before draining.
			for (const client of inFlight) await client.close().catch(() => {});
			for (const connection of clients) await connection.client.close().catch(() => {});
			await Promise.allSettled([...pendingRestores]);
			// A refresh in flight may have rotated the refresh token: its answer is saved before anything closes (§6).
			await oauth.settled();
			await sandbox?.close().catch(() => {});
			sandbox = undefined;
		},
	};

	function statusOf(slug: string): readonly ConnectorStatus[] {
		return [...statuses.entries()]
			.filter(([key]) => key.startsWith(`${slug}@`))
			.map(([, status]) => {
				// A refusal found while a call ran (not while connecting) still turns a "ready" connector into a reconnect —
				// or, when Google refused the CLIENT (docs/google-design.md §5), into a "set up Google again" (D6).
				if (status.state !== "ready") return { ...status };
				const needed = oauth.setupNeeded(status.server, status.account);
				if (needed !== undefined)
					return { ...status, state: "needs-setup" as const, detail: needed };
				if (oauth.needsReconnect(status.server, status.account))
					return {
						...status,
						state: "reconnect" as const,
						detail: new ConnectorOAuthReconnectError(status.server).message,
					};
				return { ...status };
			});
	}

	function bumpRetryGen(key: string): number {
		const next = (retryGen.get(key) ?? 0) + 1;
		retryGen.set(key, next);
		return next;
	}

	function cancelRetry(slug: string, server: string): number {
		const key = statusKey(slug, server);
		const cancel = retryTimers.get(key);
		if (cancel) {
			retryTimers.delete(key);
			cancel();
		}
		return bumpRetryGen(key);
	}

	function cancelAllRetries(): void {
		for (const cancel of retryTimers.values()) cancel();
		retryTimers.clear();
		for (const key of retryGen.keys()) bumpRetryGen(key);
	}

	function scheduleRetry(
		slug: string,
		server: string,
		attempt: number,
		expectedGen?: number,
		expectedEpoch?: number,
	): void {
		if (!harness) return;
		const key = statusKey(slug, server);
		const epoch = expectedEpoch ?? closeEpoch;
		if (closeEpoch !== epoch) return;
		if (expectedGen !== undefined && retryGen.get(key) !== expectedGen) return;
		if (attempt < 0 || attempt >= retryDelaysMs.length) return;
		const delayMs = Math.max(0, retryDelaysMs[attempt] as number);
		const prev = retryTimers.get(key);
		if (prev) {
			retryTimers.delete(key);
			prev();
		}
		const gen = expectedGen ?? bumpRetryGen(key);
		let fired = false;
		const cancel = setTimer(() => {
			if (fired) return;
			fired = true;
			retryTimers.delete(key);
			void runRetry(slug, server, attempt, gen, epoch).catch((error) => {
				process.stderr.write(
					`pi-bot connectors: retry for ${slug}/${server} failed unexpectedly: ${errorText(error)}\n`,
				);
			});
		}, delayMs);
		if (!fired && closeEpoch === epoch && retryGen.get(key) === gen) {
			retryTimers.set(key, cancel);
		} else if (fired && retryTimers.get(key) === cancel) {
			retryTimers.delete(key);
		}
	}

	async function runRetry(
		slug: string,
		server: string,
		attempt: number,
		gen: number,
		epoch: number,
	): Promise<void> {
		const key = statusKey(slug, server);
		if (!harness || closeEpoch !== epoch || retryGen.get(key) !== gen) return;
		try {
			await withBotLock(open(), slug, async () => {
				if (!harness || closeEpoch !== epoch || retryGen.get(key) !== gen) return;
				const current = await botBySlug(open(), slug);
				const named = (current?.connectors ?? []).find((candidate) => candidate.server === server);
				if (!current || !named) {
					await dropExtension(connectorExtensionName(server, slug));
					if (statuses.delete(key)) notifyStatus(slug);
					return;
				}
				await installOrReport(slug, named, { retryAttempt: attempt + 1, generation: gen, epoch });
			});
		} catch (error) {
			if (closeEpoch !== epoch) return;
			process.stderr.write(
				`pi-bot connectors: retry for ${slug}/${server} aborted: ${errorText(error)}\n`,
			);
		}
	}

	/**
	 * Install a bot's connector, reporting rather than throwing: a server that cannot be reached, or an account with no
	 * credential, leaves the tools absent and says so on stderr (a log line, never the secret: the message is redacted
	 * against the account's own entry first). Resolves whether the extension was installed.
	 */
	async function installOrReport(
		slug: string,
		connector: ConnectorRecord,
		retryOptions?: {
			retryAttempt: number;
			generation: number;
			epoch: number;
			lockCommit?: boolean;
		},
	): Promise<boolean> {
		try {
			await installFor(slug, connector, retryOptions);
			return true;
		} catch (error) {
			// The conversation still selects the extension name, so its absence is what keeps the tools unavailable: say
			// so once, on stderr, instead of refusing to open.
			process.stderr.write(
				`pi-bot connectors: ${slug} cannot use ${connector.server}: ${await redactError(connector, error)}\n`,
			);
			return false;
		}
	}

	/**
	 * An error's text with that connector account's secret taken out (it may echo the token it was just sent). Public on
	 * the `Connectors` object for the one caller outside this module: `setBotConnectors`'s rollback log line, whose
	 * `failure` is a thrown message from here (already redacted) or from the registry (review MAJOR 2).
	 */
	async function redactError(connector: ConnectorRecord, error: unknown): Promise<string> {
		return redactFor(connector.server, connectorAccount(connector), errorText(error));
	}
}

/**
 * A Google app's `403 SERVICE_DISABLED` (docs/google-design.md §5), as `ConnectorAppDisabledError`, or `undefined` for any
 * other failure. Only a `static-oauth` app can be one: the row is Google's, and the body is matched by `google-errors.ts`
 * (never shown). Nothing here reads the error's message, which pi-mcp builds from the refused body.
 */
function disabledApp(
	config: ConnectorServerConfig,
	error: unknown,
	presets: readonly ConnectorPreset[],
): ConnectorAppDisabledError | undefined {
	if (config.auth?.kind !== "static-oauth") return undefined;
	if (!(error instanceof McpHttpError)) return undefined;
	const preset = presetByServerName(config.name, presets);
	// The preset is only the label; a server name kept for no app of this install is not an app here.
	if (!preset) return undefined;
	const row = googleApiFailure({ status: error.status, body: error.body, app: preset.label });
	if (row.kind !== "turn-on-app") return undefined;
	return new ConnectorAppDisabledError(row.app, row.activationUrl, row.message);
}

/** The registry entry of an active App Pack (`mcp` or `http-declarative`). */
function appPackServerConfig(pack: LoadedAppPack): ConnectorServerConfig | undefined {
	const m = pack.manifest;
	if (!m) return undefined;
	let auth: ConnectorAuth | undefined;
	if (m.auth.kind === "bearer") auth = { kind: "bearer" };
	else if (m.auth.kind === "apiKey") auth = { kind: "apiKey", header: m.auth.header };
	else if (m.auth.kind === "basic") auth = { kind: "basic" };
	else if (m.auth.kind === "mcp-oauth") auth = { kind: "mcp-oauth" };
	else if (m.auth.kind === "static-oauth") auth = { kind: "static-oauth", issuer: m.auth.issuer };
	if (m.driver === "mcp") {
		return {
			name: presetServerName(m.id),
			url: m.url,
			appPack: m.id,
			...(auth ? { auth } : {}),
		};
	}
	if (m.driver === "http-declarative" || m.driver === "http-script") {
		const primaryOrigin = m.origins[0];
		if (!primaryOrigin) return undefined;
		return {
			name: presetServerName(m.id),
			url: primaryOrigin,
			appPack: m.id,
			...(auth ? { auth } : {}),
		};
	}
	return undefined;
}

/** The registry entry of a catalog app (docs/app-catalog-design.md §2): its own name, its own address, the sign-in as its auth, flagged `preset`. */
function presetServer(preset: ConnectorPreset): ConnectorServerConfig {
	return {
		name: presetServerName(preset.id),
		url: preset.url,
		auth: preset.auth,
		preset: preset.id,
	};
}

/** An error's text, for a log line. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
