// The HTTP server of pi-bot (M2a): routing, auth gate, CSRF checks, API, SSE. Node built-ins only.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { AVATAR_MAX_BYTES } from "../core/avatar-image.ts";
import { BOT_TEMPLATE_MAX_BYTES } from "../core/bot-template.ts";
import type { BotHarness } from "../core/harness.ts";
import type { Rooms } from "../core/rooms.ts";
import {
	createSecureAccess,
	type SecureAccess,
	type SecureAccessReply,
} from "../core/secure-access.ts";
import type { Subscriptions } from "../core/subscriptions.ts";
import type { TailscaleDeps } from "../core/tailscale.ts";
import { VOICE_MAX_BYTES, type VoiceDeps } from "../core/voice.ts";
import type { LiveVoiceBridgeHandle, LiveVoiceDeps } from "../core/voice-live.ts";
import { readWebSourcesMap } from "../core/web.ts";
import {
	type DeviceScope,
	MAX_DEVICE_EXPIRES_DAYS,
	normalizeDeviceScopes,
} from "../shared/device-tokens.ts";
import { VAULT_IMPORT_BODY_LIMIT } from "../shared/vault-login-input.ts";
import type { ApiResult } from "./api.ts";
import {
	abortApi,
	botSpendLimitApi,
	clearBotBrowserDataApi,
	createBotApi,
	createMemoryNoteApi,
	deleteBotApi,
	deleteMemoryNoteApi,
	deleteQueuedApi,
	deleteRoutineApi,
	importMemoryApi,
	listBotsApi,
	locationApi,
	memoryApi,
	messagesApi,
	missedRoutineApi,
	patchBotApi,
	patchMemoryNoteApi,
	patchQuietHoursApi,
	patchRoutineApi,
	quietHoursApi,
	reactionsApi,
	readReactionMap,
	resetApi,
	resolveBot,
	routinesApi,
	routinesPauseApi,
	setBotSpendLimitApi,
	setHostsApi,
	setLocationApi,
	setPrimaryApi,
	setRoutinesPauseApi,
	setSpendLimitApi,
	setTimezoneApi,
	spendLimitApi,
	steerQueuedApi,
	submitApi,
	testRoutineApi,
	timezoneApi,
	usageApi,
	usageReportApi,
} from "./api.ts";
import {
	APP_PACK_BODY_LIMIT,
	approveAppPackApi,
	deleteAppPackApi,
	getAppPackApi,
	importAppPackApi,
	listAppPacksApi,
	reloadAppPacksApi,
	revokeAppPackApi,
} from "./app-packs-api.ts";
import {
	approvalLogApi,
	decideApprovalApi,
	pendingApprovalsApi,
	withApprovalCards,
} from "./approvals-api.ts";
import {
	type Auth,
	clearSessionCookieHeader,
	cookieValue,
	extractSigninToken,
	SESSION_COOKIE,
	sessionCookieHeader,
	sessionLabelFromUserAgent,
} from "./auth.ts";
import { getAvatarApi, putAvatarApi } from "./avatar-api.ts";
import {
	browserControlApi,
	browserForgetSiteApi,
	browserFrameApi,
	browserHandoffApi,
	browserInputApi,
	browserInspectApi,
	browserNavApi,
	browserStatusApi,
	browserStreamApi,
	browserViewportApi,
} from "./browser-api.ts";
import { computerApi, serverApi } from "./computer-api.ts";
import { assertBindAllowed, isLoopbackHost } from "./config.ts";
import { createConnectorOAuthApi } from "./connector-oauth-api.ts";
import {
	addConnectorServerApi,
	CONNECTOR_BODY_LIMIT,
	connectorServersApi,
	connectorToolsApi,
	deleteConnectorCredentialApi,
	putConnectorCredentialApi,
	removeConnectorServerApi,
	retryBotConnectorsApi,
} from "./connectors-api.ts";
import { compactApi, contextApi } from "./context-api.ts";
import {
	type CustomProvidersDeps,
	createCustomProviderApi,
	deleteCustomProviderApi,
	discoverCustomProviderModelsApi,
	listCustomProvidersApi,
	updateCustomProviderApi,
} from "./custom-providers-api.ts";
import { deskApi } from "./desk-api.ts";
import { cleanDeviceLabel, DeviceTokenStore, DeviceTokenStoreError } from "./device-token-store.ts";
import { entryDtos, viewLive } from "./dto.ts";
import { createGoogleClientApi } from "./google-client-api.ts";
import {
	checkOrigin,
	HttpError,
	hostnameOf,
	onlyFields,
	readBody,
	readJsonObject,
	requireJson,
	sendJson,
	setSecurityHeaders,
} from "./http.ts";
import {
	followUpJobApi,
	jobApi,
	jobCountApi,
	jobReceiptApi,
	jobsApi,
	jobTranscriptApi,
	resolveJobStream,
	stopJobApi,
} from "./jobs-api.ts";
import {
	deleteLibraryFileApi,
	getLibraryWidgetDataApi,
	LIBRARY_DOC_BODY_LIMIT,
	LIBRARY_WIDGET_DATA_BODY_LIMIT,
	libraryApi,
	libraryFileApi,
	libraryWidgetApi,
	putLibraryFileApi,
	putLibraryWidgetDataApi,
	putPinsApi,
} from "./library-api.ts";
import {
	availableModelsApi,
	defaultModelApi,
	setBotJobModelApi,
	setBotModelApi,
	setDefaultModelApi,
} from "./models-api.ts";
import { needsYouApi, snoozeNeedsYouApi, unsnoozeNeedsYouApi } from "./needs-you-api.ts";
import {
	HTML_CSP,
	SIGN_IN_FAILED_HTML,
	SIGN_IN_RATE_LIMITED_HTML,
	SIGN_IN_REQUIRED_HTML,
	SIGNED_IN_HTML,
} from "./page.ts";
import { createPasskeyService } from "./passkey.ts";
import { PasskeyStore } from "./passkey-store.ts";
import {
	addPermissionRuleApi,
	permissionsApi,
	removePermissionRuleApi,
	setPermissionsApi,
} from "./permissions-api.ts";
import { pushKeyApi, pushSubscribeApi, pushUnsubscribeApi } from "./push-api.ts";
import {
	AUTH_GLOBAL_RATE_BURST,
	AUTH_GLOBAL_RATE_PER_MINUTE,
	AUTH_RATE_BURST,
	AUTH_RATE_PER_MINUTE,
	clientIp,
	DEVICE_AUTH_GLOBAL_RATE_BURST,
	DEVICE_AUTH_GLOBAL_RATE_PER_MINUTE,
	DEVICE_AUTH_RATE_BURST,
	DEVICE_AUTH_RATE_PER_MINUTE,
	DEVICE_TOKEN_GLOBAL_RATE_BURST,
	DEVICE_TOKEN_GLOBAL_RATE_PER_MINUTE,
	DEVICE_TOKEN_RATE_BURST,
	DEVICE_TOKEN_RATE_PER_MINUTE,
	PerClientLimiter,
} from "./rate-limit.ts";
import {
	createRoomApi,
	deleteRoomApi,
	listRoomsApi,
	patchRoomApi,
	postRoomMessageApi,
	resolveRoom,
	roomDtosFor,
	roomMessagesApi,
	stopRoomApi,
} from "./rooms-api.ts";
import { withRoutineDetails } from "./routine-entries.ts";
import { searchApi } from "./search-api.ts";
import { createSecureAccessApi } from "./secure-access-api.ts";
import { seenApi, unreadApi } from "./seen-api.ts";
import { shareApi } from "./share-api.ts";
import {
	deleteShareApi,
	draftFileApi,
	publishShareApi,
	stageShareApi,
	updateShareApi,
} from "./share-publish.ts";
import {
	botSkillsApi,
	deleteSkillApi,
	getSkillApi,
	putSkillApi,
	sharedSkillsApi,
} from "./skills-api.ts";
import {
	DEFAULT_UI_DIR,
	IMPORT_FILES,
	isImportPath,
	isOAuthCallbackPath,
	isPwaPath,
	isSigninStaticPath,
	isStaticPath,
	loadChunkFiles,
	OAUTH_CALLBACK_FILES,
	PWA_FILES,
	SIGNIN_FILES,
	serveStatic,
	UI_FILES,
} from "./static.ts";
import type { StreamWindow } from "./stream.ts";
import { parseLastEventId, StreamRegistry, serveStream } from "./stream.ts";
import {
	importPiAuthApi,
	listSubscriptionsApi,
	loginAbortApi,
	loginInputApi,
	loginStateApi,
	previewPiAuthImportApi,
	saveKeyApi,
	signOutApi,
	startLoginApi,
} from "./subscriptions-api.ts";
import { createSyncHub, serveSyncStream } from "./sync-stream.ts";
import { importTemplateApi } from "./template-api.ts";
import { setTraceConfigApi, traceConfigApi, traceDetailApi, tracesApi } from "./trace-api.ts";
import { uploadApi } from "./uploads-api.ts";
import {
	addLoginApi,
	addVaultCardApi,
	addVaultContactApi,
	deleteVaultItemApi,
	importVaultLoginsApi,
	listVaultApi,
	putVaultSecretApi,
	updateLoginApi,
	VAULT_BODY_LIMIT,
} from "./vault-api.ts";
import {
	getVoiceApi,
	handleLiveVoiceUpgrade,
	liveVoiceBridgeApi,
	liveVoiceTranscriptApi,
	openaiLiveSdpApi,
	previewLiveVoiceApi,
	putVoiceApi,
	transcribeVoiceApi,
} from "./voice-api.ts";
import { clearWebSearchConfigApi, setWebSearchConfigApi, webSearchConfigApi } from "./web-api.ts";
import { rejectWebSocketUpgrade } from "./ws-frame.ts";

export type WebServerOptions = {
	bot: BotHarness;
	/**
	 * Group chats (core/rooms.ts). The opener must have installed `rooms.extension` and attached the harness before
	 * `resume()` (`beforeResume`); without it the `/api/rooms` routes answer 503.
	 */
	rooms?: Rooms;
	auth: Auth;
	host: string;
	/** 0 = any free port (tests). */
	port: number;
	allowRemote?: boolean;
	/** Extra host names accepted in the `Host` header (reverse proxy names). */
	allowedHosts?: readonly string[];
	/** Optional configured `https:` origin (`PI_BOT_EXTERNAL_URL`) for remote device handoff and `GET /api/server`. */
	externalUrl?: string;
	/** Trust rightmost `X-Forwarded-For` hop from a loopback reverse proxy when rate-limiting auth endpoints. */
	trustProxy?: boolean;
	/** Trust a valid `CF-Connecting-IP` header from a loopback proxy (`cloudflared`) when rate-limiting auth endpoints. */
	trustCfConnectingIp?: boolean;
	/** Optional auth rate-limit overrides for deterministic tests. */
	authRate?: {
		burst?: number;
		perMinute?: number;
		globalBurst?: number;
		globalPerMinute?: number;
	};
	/** Optional rate-limit overrides for failed device Bearer auth (tests). */
	deviceAuthRate?: {
		burst?: number;
		perMinute?: number;
		globalBurst?: number;
		globalPerMinute?: number;
	};
	/** Optional rate-limit overrides for authenticated device Bearer requests (tests). */
	deviceRequestRate?: {
		burst?: number;
		perMinute?: number;
		globalBurst?: number;
		globalPerMinute?: number;
	};
	/** Optional WebAuthn passkey store override (default `<stateDir>/passkeys.json`). */
	passkeyStore?: PasskeyStore;
	/** Optional scoped device Bearer token store override (default `<stateDir>/devices.json`). */
	deviceTokenStore?: DeviceTokenStore;
	/** SSE heartbeat comment interval; default 15 s. */
	heartbeatMs?: number;
	/** Cap of concurrent SSE streams; default 64. */
	maxStreams?: number;
	/** Coalescing window (ms) for `/api/sync/stream` invalidations; default 150. */
	syncDebounceMs?: number;
	/** Stream window size (default 50..500 entries); only tests shrink it. */
	streamWindow?: StreamWindow;
	/** Where the built UI lives (default `dist/ui`, from `npm run build:ui`); tests may point elsewhere. */
	uiDir?: string;
	/**
	 * `PI_BOT_PUBLIC_URL` as `publicBaseUrl` read it (`loadWebConfig().publicUrl`): the address a published link is built
	 * on, and the card's "Publish has an address" flag (docs/share-plan.md D1, D7). Absent = Publish is refused with
	 * `no-public-url`. Serving the link is the public listener (src/web/public-app.ts, slice S4), a separate server.
	 */
	publicUrl?: string;
	/** Connect / sign out subscriptions (M1); absent = the `/api/settings/subscriptions` routes answer 503. */
	subscriptions?: Subscriptions;
	/** User-configured custom AI providers; absent = `/api/settings/models/custom*` routes answer 503. */
	customProviders?: CustomProvidersDeps;
	/**
	 * Secure access (docs/secure-access-design.md S2): how the Tailscale program is found (`binaryPath` from
	 * `PI_BOT_TAILSCALE_PATH`). Absent, or unless the socket is bound on exactly 127.0.0.1 (the address Serve forwards to):
	 * the feature is `unavailable` and no Tailscale program is ever run.
	 */
	tailscale?: TailscaleDeps;
	/** Called whenever Secure access updates its held Tailscale state (e.g. syncing `server.json`). */
	onSecureAccessChange?: (reply: SecureAccessReply) => void;
	/** Optional voice STT dependency overrides (tests). */
	voiceDeps?: VoiceDeps;
	/** Optional Live Voice (Gemini Live) dependency overrides (tests). */
	liveVoiceDeps?: LiveVoiceDeps;
	/** One line of diagnostics (never secrets); default stderr. */
	log?: (line: string) => void;
};

export type WebServer = {
	/** `http://127.0.0.1:<port>` */
	url: string;
	port: number;
	/** A fresh one-time sign-in URL (valid once, 10 minutes). */
	signinUrl(): string;
	/** Secure access (S2): present only when bound on exactly 127.0.0.1; the server reads its state at start and periodically. */
	secureAccess?: SecureAccess;
	/** Every `/api` route (method and path pattern); all of them need a session. */
	routes: readonly { method: string; pattern: RegExp }[];
	/** Open SSE streams and live `conversation.watch()` handles; both 0 when nothing leaks. */
	stats(): { streams: number; watches: number };
	/** Stop accepting, end every stream (stopping its watch), drop connections. Does not close the bot harness. */
	close(): Promise<void>;
};

type Route = {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	pattern: RegExp;
	/** Reads a JSON object body (mutating routes). */
	body?: boolean;
	/** Cap of a JSON body (`body: true` only); default `MAX_BODY_BYTES`. */
	bodyLimit?: number;
	/** A raw (non-JSON) body of at most `limit` bytes, read by the handler through `readRaw`: no JSON type check, no JSON parse. */
	raw?: { limit: number };
	/** A streamed request body read directly from `req` by the handler: no JSON type check, no RAM buffering. */
	stream?: true;
	/** Scopes permitting device Bearer access; absent means strictly cookie-only (403 for Bearer tokens). */
	deviceScopes?: readonly DeviceScope[];
	handler: (call: {
		req: IncomingMessage;
		res: ServerResponse;
		url: URL;
		params: string[];
		body: Record<string, unknown>;
		/** The raw body (a `raw` route only); 413 over the route's limit. */
		readRaw: () => Promise<Buffer>;
		/** Present when authenticated via a scoped device Bearer token (absent for browser cookies). */
		deviceTokenId?: string;
	}) => Promise<ApiResult | undefined>;
};

const SLUG = "([^/]+)";
const BEARER_AUTH_RE = /^Bearer (pot_dev_[A-Za-z0-9_-]{43})$/i;

function parseBearerAuthorization(header: string | string[] | undefined): string | undefined {
	if (typeof header !== "string") return undefined;
	const match = BEARER_AUTH_RE.exec(header);
	return match ? match[1] : undefined;
}

function requiresOriginCheckForBearer(req: IncomingMessage): boolean {
	return (
		req.headers.origin !== undefined ||
		(typeof req.headers["sec-fetch-site"] === "string" && req.headers["sec-fetch-site"] !== "none")
	);
}

export async function startWebServer(options: WebServerOptions): Promise<WebServer> {
	const { bot, auth, host, rooms } = options;
	assertBindAllowed(host, options.allowRemote ?? false);
	const heartbeatMs = options.heartbeatMs ?? 15_000;
	const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const registry = new StreamRegistry(options.maxStreams);
	const authLimiter = new PerClientLimiter(
		{
			burst: options.authRate?.burst ?? AUTH_RATE_BURST,
			perMinute: options.authRate?.perMinute ?? AUTH_RATE_PER_MINUTE,
			globalBurst: options.authRate?.globalBurst ?? AUTH_GLOBAL_RATE_BURST,
			globalPerMinute: options.authRate?.globalPerMinute ?? AUTH_GLOBAL_RATE_PER_MINUTE,
		},
		() => bot.now(),
	);
	const deviceAuthLimiter = new PerClientLimiter(
		{
			burst: options.deviceAuthRate?.burst ?? DEVICE_AUTH_RATE_BURST,
			perMinute: options.deviceAuthRate?.perMinute ?? DEVICE_AUTH_RATE_PER_MINUTE,
			globalBurst: options.deviceAuthRate?.globalBurst ?? DEVICE_AUTH_GLOBAL_RATE_BURST,
			globalPerMinute:
				options.deviceAuthRate?.globalPerMinute ?? DEVICE_AUTH_GLOBAL_RATE_PER_MINUTE,
		},
		() => bot.now(),
	);
	const deviceRequestLimiter = new PerClientLimiter(
		{
			burst: options.deviceRequestRate?.burst ?? DEVICE_TOKEN_RATE_BURST,
			perMinute: options.deviceRequestRate?.perMinute ?? DEVICE_TOKEN_RATE_PER_MINUTE,
			globalBurst: options.deviceRequestRate?.globalBurst ?? DEVICE_TOKEN_GLOBAL_RATE_BURST,
			globalPerMinute:
				options.deviceRequestRate?.globalPerMinute ?? DEVICE_TOKEN_GLOBAL_RATE_PER_MINUTE,
		},
		() => bot.now(),
	);
	const externalHost = options.externalUrl
		? new URL(options.externalUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase()
		: undefined;
	const loopbackBind = isLoopbackHost(host);
	const uiDir = options.uiDir ?? DEFAULT_UI_DIR;
	/** What the share routes need (D1): the address published links point at, or none. */
	const shareOptions = {
		...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
	};

	// Host header names we answer to: loopback names, the bound address, the operator's proxy names and, looked up on
	// every request, the one Tailscale name while Secure access is on (docs/secure-access-design.md §3). Anything else (DNS
	// rebinding, a stray proxy) is refused before any routing.
	const allowedNames = new Set(["127.0.0.1", "localhost", "::1"]);
	if (host !== "0.0.0.0" && host !== "::")
		allowedNames.add(host.replace(/^\[|\]$/g, "").toLowerCase());
	for (const name of options.allowedHosts ?? []) allowedNames.add(name.toLowerCase());

	const server: Server = createServer((req, res) => {
		setSecurityHeaders(res);
		route(req, res).catch((error: unknown) => {
			if (res.headersSent) {
				res.destroy(); // a stream or response already started: nothing sensible left to send
				return;
			}
			if (error instanceof HttpError) {
				if (error.status === 401) res.removeHeader("Set-Cookie");
				sendJson(res, error.status, { error: error.message }, error.headers);
				return;
			}
			if (error instanceof URIError) {
				sendJson(res, 400, { error: "bad URL encoding" });
				return;
			}
			log(
				`pi-bot web: ${req.method} ${req.url?.split("?")[0]}: ${error instanceof Error ? error.message : error}`,
			);
			sendJson(res, 500, { error: "internal error" });
		});
	});
	server.on("clientError", (_error, socket) => {
		if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
	});

	// Listening comes before the routes are built: Secure access is bound to the port pi-bot actually got (0 meant any
	// free port), and the routes ask it. No request is handled in between: nothing below yields, so the rest of this setup
	// has finished before the event loop takes a connection.
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, host.replace(/^\[|\]$/g, ""), () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo;
	// Serve forwards to http://127.0.0.1:<port> (S1's target), so only a socket bound on exactly that address can be reached
	// through it: not ::1, not another loopback address, not `localhost` when it resolves elsewhere. Anywhere else the feature
	// stays unavailable and no Tailscale program is run.
	const secureAccess =
		address.address === "127.0.0.1" && options.tailscale
			? createSecureAccess({
					...options.tailscale,
					port: address.port,
					...(options.onSecureAccessChange ? { onChange: options.onSecureAccessChange } : {}),
				})
			: undefined;
	const oauthApi = createConnectorOAuthApi(bot, auth);
	const googleApi = createGoogleClientApi(bot);
	const secureAccessApi = createSecureAccessApi(secureAccess, auth);
	const passkeys = createPasskeyService({
		auth,
		store: options.passkeyStore ?? new PasskeyStore(bot.stateDir, log),
		boundPort: address.port,
		...(options.externalUrl !== undefined ? { externalUrl: options.externalUrl } : {}),
		...(secureAccess !== undefined ? { secureAccess } : {}),
		now: () => bot.now(),
		log,
	});
	const deviceTokens = options.deviceTokenStore ?? new DeviceTokenStore(bot.stateDir, log);
	const activeLiveVoice = new Map<LiveVoiceBridgeHandle, string | undefined>();
	const offRevokeAll = auth.onRevokeAll(() => {
		passkeys.clearChallenges();
		deviceTokens.clear();
		for (const [bridge, tokenId] of activeLiveVoice) {
			if (tokenId !== undefined) bridge.close("revoked");
		}
	});
	const syncHub = createSyncHub({ bot, debounceMs: options.syncDebounceMs });

	/** The exact names we answer to (no wildcard); the Tailscale name is asked for, never stored, so it follows the last read
	 * (`has` is false in every held state but `on`). */
	const allowedName = (name: string): boolean =>
		allowedNames.has(name) || (secureAccess?.has(name) ?? false);

	const routes: Route[] = [
		{
			// Sign out everywhere (M11): every session, this caller's cookie included, stops working, also after a restart;
			// open streams end at their next heartbeat.
			method: "POST",
			pattern: /^\/api\/sessions\/revoke-all$/,
			handler: ({ req, res }) => {
				auth.revokeAll();
				const secure = secureCookie(req, hostnameOf(req.headers.host ?? "") ?? "");
				sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookieHeader({ secure }) });
				return Promise.resolve(undefined);
			},
		},
		{
			method: "GET",
			pattern: /^\/api\/sessions$/,
			handler: ({ req, res }) => {
				sendJson(res, 200, {
					sessions: auth.listSessions(cookieValue(req.headers.cookie, SESSION_COOKIE)),
				});
				return Promise.resolve(undefined);
			},
		},
		{
			method: "DELETE",
			pattern: /^\/api\/sessions\/([0-9a-f]{64})$/,
			handler: ({ req, res, params }) => {
				const id = params[0] as string;
				const currentId = auth.sessionIdOf(cookieValue(req.headers.cookie, SESSION_COOKIE));
				if (!currentId) {
					throw new HttpError(
						401,
						"not signed in: open the one-time sign-in URL printed at server start",
					);
				}
				if (!auth.revokeSessionById(id)) throw new HttpError(404, "session not found");
				passkeys.clearChallengesForSession(id);
				if (id === currentId) {
					const secure = secureCookie(req, hostnameOf(req.headers.host ?? "") ?? "");
					sendJson(
						res,
						200,
						{ ok: true, signedOut: true },
						{ "Set-Cookie": clearSessionCookieHeader({ secure }) },
					);
				} else {
					sendJson(res, 200, { ok: true, signedOut: false });
				}
				return Promise.resolve(undefined);
			},
		},
		{
			method: "GET",
			pattern: /^\/api\/passkeys$/,
			handler: ({ req }) => Promise.resolve({ status: 200, json: passkeys.list(req) }),
		},
		{
			method: "POST",
			pattern: /^\/api\/passkeys\/register\/options$/,
			body: true,
			bodyLimit: 4096,
			handler: ({ req, body }) => {
				onlyFields(body, []);
				const sessionId = auth.sessionIdOf(cookieValue(req.headers.cookie, SESSION_COOKIE));
				if (!sessionId) throw new HttpError(401, "not signed in");
				return Promise.resolve({ status: 200, json: passkeys.beginRegistration(req, sessionId) });
			},
		},
		{
			method: "POST",
			pattern: /^\/api\/passkeys\/register\/verify$/,
			body: true,
			bodyLimit: 64 * 1024,
			handler: ({ req, body }) => {
				const sessionId = auth.sessionIdOf(cookieValue(req.headers.cookie, SESSION_COOKIE));
				if (!sessionId) throw new HttpError(401, "not signed in");
				return Promise.resolve({
					status: 201,
					json: { passkey: passkeys.verifyRegistration(req, sessionId, body) },
				});
			},
		},
		{
			method: "DELETE",
			pattern: /^\/api\/passkeys\/([0-9a-f]{64})$/,
			handler: ({ params }) => {
				if (!passkeys.remove(params[0] as string)) {
					throw new HttpError(404, "passkey not found");
				}
				return Promise.resolve({ status: 200, json: { ok: true } });
			},
		},
		{
			method: "GET",
			pattern: /^\/api\/devices$/,
			handler: () => {
				try {
					return Promise.resolve({
						status: 200,
						json: { devices: deviceTokens.listStrict(bot.now()) },
					});
				} catch (error) {
					if (error instanceof DeviceTokenStoreError && error.code === "corrupt") {
						throw new HttpError(500, error.message);
					}
					throw error;
				}
			},
		},
		{
			method: "POST",
			pattern: /^\/api\/devices$/,
			body: true,
			bodyLimit: 4096,
			handler: ({ body }) => {
				onlyFields(body, ["label", "scopes", "expiresInDays"]);
				const label = typeof body.label === "string" ? cleanDeviceLabel(body.label) : undefined;
				if (!label) {
					throw new HttpError(400, '"label" must be a non-empty string');
				}
				const scopes = normalizeDeviceScopes(body.scopes);
				if (!scopes) {
					throw new HttpError(400, '"scopes" must be a non-empty list of valid device scopes');
				}
				let expiresAt: number | undefined;
				const now = bot.now();
				if (body.expiresInDays !== undefined) {
					if (
						typeof body.expiresInDays !== "number" ||
						!Number.isInteger(body.expiresInDays) ||
						body.expiresInDays < 1 ||
						body.expiresInDays > MAX_DEVICE_EXPIRES_DAYS
					) {
						throw new HttpError(
							400,
							`"expiresInDays" must be an integer between 1 and ${MAX_DEVICE_EXPIRES_DAYS}`,
						);
					}
					expiresAt = now + body.expiresInDays * 86_400_000;
				}
				try {
					const created = deviceTokens.create({ label, scopes, now, expiresAt });
					return Promise.resolve({ status: 201, json: created });
				} catch (error) {
					if (error instanceof DeviceTokenStoreError) {
						throw new HttpError(error.code === "limit" ? 409 : 500, error.message);
					}
					throw error;
				}
			},
		},
		{
			method: "DELETE",
			pattern: /^\/api\/devices\/([0-9a-f]{64})$/,
			handler: ({ params }) => {
				const id = params[0] as string;
				let removed: boolean;
				try {
					removed = deviceTokens.remove(id);
				} catch (error) {
					if (error instanceof DeviceTokenStoreError && error.code === "corrupt") {
						throw new HttpError(500, error.message);
					}
					throw error;
				}
				if (!removed) throw new HttpError(404, "device token not found");
				for (const [bridge, tokenId] of activeLiveVoice) {
					if (tokenId === id) bridge.close("revoked");
				}
				return Promise.resolve({ status: 200, json: { ok: true } });
			},
		},
		{
			method: "GET",
			pattern: /^\/api\/server$/,
			handler: () => serverApi(bot, url, options.externalUrl),
		},
		{
			method: "POST",
			pattern: /^\/api\/sessions\/handoff$/,
			body: true,
			handler: ({ req, body }) => {
				onlyFields(body, []);
				if (!options.externalUrl || !externalHost) {
					throw new HttpError(404, "external address is not configured");
				}
				const reqHost = hostnameOf(req.headers.host ?? "");
				if (!reqHost || (!isLoopbackHost(reqHost) && reqHost !== externalHost)) {
					throw new HttpError(
						403,
						"this can only be done from this computer or its external address",
					);
				}
				if (!auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE))) {
					throw new HttpError(401, "not signed in");
				}
				// The link is the only place the token exists; it reaches the caller and nothing else (never a log).
				return Promise.resolve({
					status: 200,
					json: {
						url: `${options.externalUrl}/signin?token=${auth.issueSigninToken()}`,
						address: options.externalUrl,
					},
				});
			},
		},
		// Secure access (docs/secure-access-design.md §3, S2): the state, Turn on, Turn off and the hand-off. Session, Origin
		// and JSON are the router's; each POST body must be `{}`; Turn on needs loopback and hand-off needs loopback or Serve.
		{
			method: "GET",
			pattern: /^\/api\/secure-access$/,
			handler: () => secureAccessApi.get(),
		},
		{
			method: "POST",
			pattern: /^\/api\/secure-access\/on$/,
			body: true,
			handler: ({ req, body }) => secureAccessApi.on(req, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/secure-access\/off$/,
			body: true,
			handler: ({ body }) => secureAccessApi.off(body),
		},
		{
			method: "POST",
			pattern: /^\/api\/secure-access\/handoff$/,
			body: true,
			handler: ({ req, body }) => secureAccessApi.handoff(req, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/bots$/,
			deviceScopes: ["share:send", "voice:live", "sync:read"],
			handler: () => listBotsApi(bot),
		},
		{
			method: "GET",
			pattern: /^\/api\/jobs$/,
			deviceScopes: ["sync:read"],
			handler: () => jobCountApi(bot),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs$`),
			handler: ({ params }) => jobsApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}$`),
			handler: ({ params }) => jobApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}/stop$`),
			body: true,
			handler: ({ params }) => stopJobApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}/follow-up$`),
			body: true,
			handler: ({ params, body }) =>
				followUpJobApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}/transcript$`),
			handler: ({ params, url }) =>
				jobTranscriptApi(bot, params[0] as string, params[1] as string, url),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}/stream$`),
			handler: async ({ req, res, params, url }) => {
				const { conversation, connectors } = await resolveJobStream(
					bot,
					params[0] as string,
					params[1] as string,
				);
				if (registry.full) throw new HttpError(503, "too many open streams");
				await serveStream({
					req,
					res,
					conversation,
					registry,
					heartbeatMs,
					signedIn: () => auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE)),
					resumeFrom: parseLastEventId(req, url),
					window: options.streamWindow,
					toLive: (view) => viewLive(view, connectors),
					toDtos: (entries) => entryDtos(entries, undefined, undefined, connectors),
				});
				return undefined;
			},
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/jobs/${SLUG}/receipt$`),
			handler: ({ params }) => jobReceiptApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: /^\/api\/bots$/,
			body: true,
			handler: ({ body }) => createBotApi(bot, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/messages$`),
			handler: ({ params, url }) => messagesApi(bot, params[0] as string, url),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/messages$`),
			body: true,
			deviceScopes: ["share:send"],
			handler: ({ params, body }) => submitApi(bot, params[0] as string, body, "message"),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/steer$`),
			body: true,
			handler: ({ params, body }) => submitApi(bot, params[0] as string, body, "steer"),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}/queue/${SLUG}$`),
			handler: ({ params }) => deleteQueuedApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/queue/${SLUG}/steer$`),
			handler: ({ params }) => steerQueuedApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/abort$`),
			body: true,
			handler: ({ params }) => abortApi(bot, params[0] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/reset$`),
			body: true,
			handler: ({ params, body }) => resetApi(bot, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/data$`),
			handler: ({ params }) => clearBotBrowserDataApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser$`),
			handler: ({ params }) => browserStatusApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/stream$`),
			handler: ({ req, res, params }) => {
				if (registry.full) throw new HttpError(503, "too many open streams");
				const session = cookieValue(req.headers.cookie, SESSION_COOKIE);
				return browserStreamApi(bot, params[0] as string, req, res, {
					registry,
					heartbeatMs,
					signedIn: () => auth.verifySession(session),
				});
			},
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/frame/${SLUG}$`),
			handler: ({ res, params }) =>
				browserFrameApi(bot, params[0] as string, params[1] as string, res),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/control$`),
			body: true,
			handler: ({ params, body }) => browserControlApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/input$`),
			body: true,
			handler: ({ params, body }) => browserInputApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/inspect$`),
			body: true,
			handler: ({ params, body }) => browserInspectApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/nav$`),
			body: true,
			handler: ({ params, body }) => browserNavApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/viewport$`),
			body: true,
			handler: ({ params, body }) => browserViewportApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/handoff$`),
			body: true,
			handler: ({ params, body }) => browserHandoffApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/browser/forget-site$`),
			body: true,
			handler: ({ params, body }) => browserForgetSiteApi(bot, params[0] as string, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/hosts$`),
			body: true,
			handler: ({ params, body }) => setHostsApi(bot, params[0] as string, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/model$`),
			body: true,
			handler: ({ params, body }) =>
				setBotModelApi(bot, options.subscriptions, params[0] as string, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/job-model$`),
			body: true,
			handler: ({ params, body }) =>
				setBotJobModelApi(bot, options.subscriptions, params[0] as string, body),
		},
		{
			method: "PATCH",
			pattern: new RegExp(`^/api/bots/${SLUG}$`),
			body: true,
			handler: ({ params, body }) => patchBotApi(bot, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}$`),
			body: true,
			handler: ({ params }) => deleteBotApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/context$`),
			handler: ({ params }) => contextApi(bot, params[0] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/compact$`),
			body: true,
			handler: ({ params, body }) => compactApi(bot, params[0] as string, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/stream$`),
			handler: async ({ req, res, params, url }) => {
				const { record, conversation } = await resolveBot(bot, params[0] as string);
				if (registry.full) throw new HttpError(503, "too many open streams");
				await serveStream({
					req,
					res,
					conversation,
					registry,
					heartbeatMs,
					signedIn: () => auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE)),
					resumeFrom: parseLastEventId(req, url),
					window: options.streamWindow,
					toLive: (view) => viewLive(view, record.connectors),
					// The snapshot and updates must carry reactions (P3a): without them a fresh page shows the chips from
					// GET /messages for a moment, then this stream's first frame overwrites them and they disappear.
					toDtos: async (entries, contextEntries = entries) => {
						if (entries.length === 0) return [];
						const hasAssistant = entries.some((entry) => entry.model?.[0]?.role === "assistant");
						return withApprovalCards(
							bot,
							record.conversationId,
							entries,
							await withRoutineDetails(
								bot.harness,
								record.conversationId,
								entryDtos(
									entries,
									await readReactionMap(
										bot.harness,
										record.conversationId,
										entries.map((entry) => entry.id as number),
									),
									bot.connectors.servers().map((server) => server.name),
									record.connectors,
									hasAssistant
										? {
												webSourcesByResponseId: await readWebSourcesMap(
													bot.harness,
													record.conversationId,
												),
												contextEntries,
											}
										: undefined,
								),
							),
							true,
						);
					},
				});
				return undefined;
			},
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/computer$`),
			handler: ({ params }) => computerApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/routines$`),
			handler: ({ params }) => routinesApi(bot, params[0] as string),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/avatar$`),
			raw: { limit: AVATAR_MAX_BYTES },
			handler: ({ req, params, readRaw }) => putAvatarApi(bot, params[0] as string, req, readRaw),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/avatar$`),
			handler: ({ req, res, params, url }) => getAvatarApi(bot, params[0] as string, req, res, url),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/library$`),
			handler: ({ params }) => libraryApi(bot, params[0] as string),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/pins$`),
			body: true,
			handler: ({ params, body }) => putPinsApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/uploads$`),
			stream: true,
			deviceScopes: ["share:send"],
			handler: ({ req, params, url }) => uploadApi(bot, params[0] as string, req, url),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/file$`),
			handler: ({ req, res, params, url }) =>
				libraryFileApi(bot, params[0] as string, req, res, url),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/widget$`),
			handler: ({ req, res, params, url }) =>
				libraryWidgetApi(bot, params[0] as string, req, res, url),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/widget/data$`),
			handler: ({ req, res, params, url }) =>
				getLibraryWidgetDataApi(bot, params[0] as string, req, res, url),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/widget/data$`),
			body: true,
			bodyLimit: LIBRARY_WIDGET_DATA_BODY_LIMIT,
			handler: ({ req, res, params, url, body }) =>
				putLibraryWidgetDataApi(bot, params[0] as string, req, res, url, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/file$`),
			body: true,
			bodyLimit: LIBRARY_DOC_BODY_LIMIT,
			handler: ({ req, params, url, body }) =>
				putLibraryFileApi(bot, params[0] as string, req, url, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}/library/file$`),
			handler: ({ params, url }) => deleteLibraryFileApi(bot, params[0] as string, url),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/reactions$`),
			body: true,
			handler: ({ params, body }) => reactionsApi(bot, params[0] as string, body),
		},
		{
			method: "PATCH",
			pattern: new RegExp(`^/api/bots/${SLUG}/routines/${SLUG}$`),
			body: true,
			handler: ({ params, body }) =>
				patchRoutineApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}/routines/${SLUG}$`),
			handler: ({ params }) => deleteRoutineApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/routines/${SLUG}/test$`),
			body: true,
			handler: ({ params }) => testRoutineApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/routines/${SLUG}/missed$`),
			body: true,
			handler: ({ params, body }) =>
				missedRoutineApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/search$/,
			handler: ({ url }) => searchApi(bot, url),
		},
		{
			method: "GET",
			pattern: /^\/api\/rooms$/,
			deviceScopes: ["sync:read"],
			handler: () => listRoomsApi(bot, rooms),
		},
		{
			method: "POST",
			pattern: /^\/api\/rooms$/,
			body: true,
			handler: ({ body }) => createRoomApi(bot, rooms, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/rooms/${SLUG}/messages$`),
			handler: ({ params, url }) => roomMessagesApi(bot, rooms, params[0] as string, url),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/rooms/${SLUG}/messages$`),
			body: true,
			handler: ({ params, body }) => postRoomMessageApi(bot, rooms, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/rooms/${SLUG}/(?:stop|abort)$`),
			body: true,
			handler: ({ params }) => stopRoomApi(bot, rooms, params[0] as string),
		},
		{
			method: "PATCH",
			pattern: new RegExp(`^/api/rooms/${SLUG}$`),
			body: true,
			handler: ({ params, body }) => patchRoomApi(bot, rooms, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/rooms/${SLUG}$`),
			body: true,
			handler: ({ params }) => deleteRoomApi(bot, rooms, params[0] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/rooms/${SLUG}/stream$`),
			handler: async ({ req, res, params, url }) => {
				const { conversation } = await resolveRoom(bot, rooms, params[0] as string);
				if (registry.full) throw new HttpError(503, "too many open streams");
				await serveStream({
					req,
					res,
					conversation,
					registry,
					heartbeatMs,
					signedIn: () => auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE)),
					resumeFrom: parseLastEventId(req, url),
					window: options.streamWindow,
					toDtos: await roomDtosFor(bot, conversation.id, true),
				});
				return undefined;
			},
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/share$`),
			handler: ({ params }) => shareApi(bot, params[0] as string, shareOptions),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/share/stage$`),
			body: true,
			handler: ({ params, body }) => stageShareApi(bot, params[0] as string, body, shareOptions),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/share/publish$`),
			body: true,
			handler: ({ params, body }) => publishShareApi(bot, params[0] as string, body, shareOptions),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/share$`),
			body: true,
			handler: ({ params, body }) => updateShareApi(bot, params[0] as string, body, shareOptions),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/bots/${SLUG}/share$`),
			body: true,
			handler: ({ params }) => deleteShareApi(bot, params[0] as string, shareOptions),
		},
		{
			// The no-public-URL fallback (D1): the staged draft as the template file the owner hands over themselves.
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/share/draft\\.json$`),
			handler: ({ req, res, params, url }) =>
				draftFileApi(bot, params[0] as string, res, url, req.method === "HEAD"),
		},
		{
			method: "POST",
			pattern: /^\/api\/templates\/import$/,
			body: true,
			bodyLimit: BOT_TEMPLATE_MAX_BYTES,
			handler: ({ body }) => importTemplateApi(bot, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/subscriptions$/,
			handler: () => listSubscriptionsApi(options.subscriptions),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/subscriptions\/import-pi$/,
			handler: () => previewPiAuthImportApi(options.subscriptions),
		},
		{
			method: "POST",
			pattern: /^\/api\/settings\/subscriptions\/import-pi$/,
			body: true,
			handler: ({ body }) => importPiAuthApi(options.subscriptions, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)\/login$/,
			body: true,
			handler: ({ params, body }) =>
				startLoginApi(options.subscriptions, params[0] as string, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)\/login\/([^/]+)$/,
			handler: ({ params }) =>
				loginStateApi(options.subscriptions, params[0] as string, params[1] as string),
		},
		{
			method: "POST",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)\/login\/([^/]+)\/input$/,
			body: true,
			handler: ({ params, body }) =>
				loginInputApi(options.subscriptions, params[0] as string, params[1] as string, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)\/login\/([^/]+)$/,
			handler: ({ params }) =>
				loginAbortApi(options.subscriptions, params[0] as string, params[1] as string),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)\/key$/,
			body: true,
			handler: ({ params, body }) => saveKeyApi(options.subscriptions, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/settings\/subscriptions\/([^/]+)$/,
			handler: ({ params }) => signOutApi(options.subscriptions, params[0] as string),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/models\/available$/,
			handler: () => availableModelsApi(options.subscriptions),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/models\/custom$/,
			handler: () => listCustomProvidersApi(options.customProviders),
		},
		{
			method: "POST",
			pattern: /^\/api\/settings\/models\/custom\/discover$/,
			body: true,
			handler: ({ body }) => discoverCustomProviderModelsApi(options.customProviders, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/settings\/models\/custom$/,
			body: true,
			handler: ({ body }) => createCustomProviderApi(bot, options.customProviders, body),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/models\/custom\/([^/]+)$/,
			body: true,
			handler: ({ params, body }) =>
				updateCustomProviderApi(bot, options.customProviders, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/settings\/models\/custom\/([^/]+)$/,
			handler: ({ params }) =>
				deleteCustomProviderApi(bot, options.customProviders, params[0] as string),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/default-model$/,
			handler: () => defaultModelApi(bot),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/default-model$/,
			body: true,
			handler: ({ body }) => setDefaultModelApi(bot, options.subscriptions, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/permissions$/,
			handler: () => permissionsApi(bot),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/permissions$/,
			body: true,
			handler: ({ body }) => setPermissionsApi(bot, body),
		},
		{ method: "GET", pattern: /^\/api\/settings\/timezone$/, handler: () => timezoneApi(bot) },
		{
			method: "POST",
			pattern: /^\/api\/settings\/permissions\/rules$/,
			body: true,
			handler: ({ body }) => addPermissionRuleApi(bot, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/settings\/permissions\/rules\/([^/]+)$/,
			handler: ({ params }) => removePermissionRuleApi(bot, params[0] as string),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/timezone$/,
			body: true,
			handler: ({ body }) => setTimezoneApi(bot, body),
		},
		{ method: "GET", pattern: /^\/api\/settings\/location$/, handler: () => locationApi(bot) },
		{
			method: "PUT",
			pattern: /^\/api\/settings\/location$/,
			body: true,
			handler: ({ body }) => setLocationApi(bot, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/routines$/,
			handler: () => routinesPauseApi(bot),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/routines$/,
			body: true,
			handler: ({ body }) => setRoutinesPauseApi(bot, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/quiet-hours$/,
			handler: () => quietHoursApi(bot),
		},
		{
			method: "PATCH",
			pattern: /^\/api\/settings\/quiet-hours$/,
			body: true,
			handler: ({ body }) => patchQuietHoursApi(bot, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/trace$/,
			handler: () => traceConfigApi(bot),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/trace$/,
			body: true,
			handler: ({ body }) => setTraceConfigApi(bot, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/traces$/,
			handler: ({ url }) => tracesApi(bot, url),
		},
		{
			method: "GET",
			pattern: /^\/api\/traces\/([^/]+)$/,
			handler: ({ params }) => traceDetailApi(bot, params[0] ?? ""),
		},
		{
			method: "GET",
			pattern: /^\/api\/settings\/web-search$/,
			handler: () => webSearchConfigApi(bot),
		},
		{
			method: "PUT",
			pattern: /^\/api\/settings\/web-search$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ body }) => setWebSearchConfigApi(bot, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/settings\/web-search$/,
			handler: () => clearWebSearchConfigApi(bot),
		},
		{
			// Hand the primary role to another bot (swappable primary, 2026-11-19). Session, Origin and JSON rules are
			// the router's, exactly as for every other POST.
			method: "POST",
			pattern: /^\/api\/primary$/,
			body: true,
			handler: ({ body }) => setPrimaryApi(bot, body),
		},
		{
			// Ephemeral control-plane invalidations (Continuity Stage 2): emits { bootId, seq, topics } only, never payloads.
			method: "GET",
			pattern: /^\/api\/sync\/stream$/,
			deviceScopes: ["sync:read"],
			handler: async ({ req, res, url, deviceTokenId }) => {
				if (registry.full) throw new HttpError(503, "too many open streams");
				serveSyncStream({
					req,
					res,
					url,
					hub: syncHub,
					registry,
					heartbeatMs,
					signedIn: () =>
						deviceTokenId !== undefined
							? deviceTokens.isLive(deviceTokenId, bot.now())
							: auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE)),
				});
				return undefined;
			},
		},
		{
			// The owner has seen a chat up to an entry (M7b1): the server's unread marker, for every device.
			method: "POST",
			pattern: /^\/api\/seen$/,
			body: true,
			handler: ({ body }) => seenApi(bot, rooms, body, (target) => syncHub.emitUnread(target)),
		},
		{
			// Cross-device "Mark as unread" override (does not roll back seen_markers or re-trigger pushes/Desk).
			method: "POST",
			pattern: /^\/api\/unread$/,
			body: true,
			handler: ({ body }) => unreadApi(bot, rooms, body, (target) => syncHub.emitUnread(target)),
		},
		{ method: "GET", pattern: /^\/api\/push\/key$/, handler: () => pushKeyApi(bot) },
		{
			// Web Push (M7b2): this browser's subscription. Same session, Origin and JSON rules; small bodies.
			method: "POST",
			pattern: /^\/api\/push\/subscribe$/,
			body: true,
			bodyLimit: 8 * 1024,
			handler: ({ body }) => pushSubscribeApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/push\/unsubscribe$/,
			body: true,
			bodyLimit: 8 * 1024,
			handler: ({ body }) => pushUnsubscribeApi(bot, body),
		},
		{
			// App Packs management API (docs/app-packs-and-extensions-design.md Slice 4).
			method: "GET",
			pattern: /^\/api\/apps$/,
			handler: () => listAppPacksApi(bot),
		},
		{
			method: "POST",
			pattern: /^\/api\/apps\/import$/,
			body: true,
			bodyLimit: APP_PACK_BODY_LIMIT,
			handler: ({ body }) => importAppPackApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/apps\/reload$/,
			handler: () => reloadAppPacksApi(bot),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/apps/${SLUG}$`),
			handler: ({ params }) => getAppPackApi(bot, params[0] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/apps/${SLUG}/approve$`),
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ params, body }) => approveAppPackApi(bot, params[0] as string, body),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/apps/${SLUG}/revoke$`),
			handler: ({ params }) => revokeAppPackApi(bot, params[0] as string),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/apps/${SLUG}$`),
			handler: ({ params }) => deleteAppPackApi(bot, params[0] as string),
		},
		{
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/connectors/retry$`),
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ params, body }) => retryBotConnectorsApi(bot, params[0] as string, body),
		},
		{
			// The owner's MCP servers and what each bot's connectors can do now (docs/connectors-design.md slice 4).
			method: "GET",
			pattern: /^\/api\/connectors\/servers$/,
			handler: () => connectorServersApi(bot),
		},
		{
			// Add a server: a name, an https URL (http only on this machine), and how it authenticates. No secret here.
			method: "POST",
			pattern: /^\/api\/connectors\/servers$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ body }) => addConnectorServerApi(bot, body),
		},
		{
			// Remove a server the owner added, with its credentials in the vault (409 while a bot still uses it).
			method: "DELETE",
			pattern: new RegExp(`^/api/connectors/servers/${SLUG}$`),
			handler: ({ params }) => removeConnectorServerApi(bot, params[0] as string),
		},
		{
			// A server's tools, grouped read/write as a new connector pre-fills them.
			method: "GET",
			pattern: new RegExp(`^/api/connectors/servers/${SLUG}/tools$`),
			handler: ({ params, url }) => connectorToolsApi(bot, params[0] as string, url),
		},
		{
			// The secret for one account of a server: IN only. The answer says which account was stored, never the value,
			// and the connector is rebuilt at once (connectors.refresh).
			method: "PUT",
			pattern: new RegExp(`^/api/connectors/credentials/${SLUG}/${SLUG}$`),
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ params, body }) =>
				putConnectorCredentialApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/connectors/credentials/${SLUG}/${SLUG}$`),
			handler: ({ params }) =>
				deleteConnectorCredentialApi(bot, params[0] as string, params[1] as string),
		},
		{
			// App sign-in (docs/app-catalog-design.md §5). Start: the redirect URL comes from the request's own Origin.
			method: "POST",
			pattern: /^\/api\/connectors\/oauth\/start$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ req, body }) => oauthApi.start(req, body),
		},
		{
			// Finish: the shell at the callback posts what the provider sent; session, Origin and JSON are the router's.
			method: "POST",
			pattern: /^\/api\/connectors\/oauth\/finish$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ req, body }) => oauthApi.finish(req, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/connectors/oauth/accounts/${SLUG}/${SLUG}$`),
			handler: ({ params }) => oauthApi.disconnect(params[0] as string, params[1] as string),
		},
		{
			// Google setup (docs/google-design.md §5, M10 slice B): the owner's one Google client, as `clientId` and the
			// last 4 characters only (D6). Never the secret, never a token.
			method: "GET",
			pattern: /^\/api\/connectors\/google-client$/,
			handler: () => googleApi.read(),
		},
		{
			// The two fields, or Google's downloaded JSON. Every check runs before anything is stored, so a bad paste
			// disconnects nothing; a changed client id disconnects the four apps (see google-client-api.ts).
			method: "PUT",
			pattern: /^\/api\/connectors\/google-client$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ req, body }) => googleApi.save(req, body),
		},
		{
			method: "DELETE",
			pattern: /^\/api\/connectors\/google-client$/,
			handler: () => googleApi.clear(),
		},
		{
			// Test connection: the one setup check (google-setup.ts) the doctor script answers with too. It takes no body field
			// (`google-client-api.ts` refuses one), so the request's own address is the only input.
			method: "POST",
			pattern: /^\/api\/connectors\/google-client\/check$/,
			body: true,
			bodyLimit: CONNECTOR_BODY_LIMIT,
			handler: ({ req, body }) => googleApi.check(req, body),
		},
		{ method: "GET", pattern: /^\/api\/vault$/, handler: () => listVaultApi(bot) },
		{
			method: "POST",
			pattern: /^\/api\/vault\/cards$/,
			body: true,
			bodyLimit: VAULT_BODY_LIMIT,
			handler: ({ body }) => addVaultCardApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/vault\/contacts$/,
			body: true,
			bodyLimit: VAULT_BODY_LIMIT,
			handler: ({ body }) => addVaultContactApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/vault\/logins\/import$/,
			body: true,
			bodyLimit: VAULT_IMPORT_BODY_LIMIT,
			handler: ({ body }) => importVaultLoginsApi(bot, body),
		},
		{
			// Settings › Vault: a password or value goes IN only; every answer is a view without it.
			method: "POST",
			pattern: /^\/api\/vault\/logins$/,
			body: true,
			bodyLimit: VAULT_BODY_LIMIT,
			handler: ({ body }) => addLoginApi(bot, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/vault/logins/${SLUG}$`),
			body: true,
			bodyLimit: VAULT_BODY_LIMIT,
			handler: ({ params, body }) => updateLoginApi(bot, params[0] as string, body),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/vault/secrets/${SLUG}$`),
			body: true,
			bodyLimit: VAULT_BODY_LIMIT,
			handler: ({ params, body }) => putVaultSecretApi(bot, params[0] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/vault/items/${SLUG}$`),
			handler: ({ params }) => deleteVaultItemApi(bot, params[0] as string),
		},
		{
			method: "GET",
			pattern: /^\/api\/approvals$/,
			deviceScopes: ["approval:decide"],
			handler: () => pendingApprovalsApi(bot),
		},
		// The "Needs you" inbox (issue 29): every pending ask of every bot, oldest first.
		{
			method: "GET",
			pattern: /^\/api\/needs-you$/,
			deviceScopes: ["approval:decide", "sync:read"],
			handler: () => needsYouApi(bot),
		},
		// "Done while you were away": finished background jobs and scheduled routines the owner has not seen yet.
		{
			method: "GET",
			pattern: /^\/api\/desk$/,
			deviceScopes: ["sync:read"],
			handler: () => deskApi(bot),
		},
		// Needs you v2 (issue 31): snooze one item until a time or until unsnoozed; unsnooze brings it back now.
		{
			method: "POST",
			pattern: /^\/api\/needs-you\/snooze$/,
			body: true,
			handler: ({ body }) => snoozeNeedsYouApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/needs-you\/unsnooze$/,
			body: true,
			handler: ({ body }) => unsnoozeNeedsYouApi(bot, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/approvals$`),
			handler: ({ params }) => approvalLogApi(bot, params[0] as string),
		},
		{
			// An answer to an egress card (M3b): Allow once / Deny. Session, Origin and JSON rules are the router's.
			method: "POST",
			pattern: new RegExp(`^/api/bots/${SLUG}/approvals/${SLUG}$`),
			body: true,
			deviceScopes: ["approval:decide"],
			handler: ({ params, body }) =>
				decideApprovalApi(bot, params[0] as string, params[1] as string, body),
		},
		{ method: "GET", pattern: /^\/api\/memory$/, handler: () => memoryApi(bot) },
		{
			method: "POST",
			pattern: /^\/api\/memory$/,
			body: true,
			handler: ({ body }) => importMemoryApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/memory\/notes$/,
			body: true,
			handler: ({ body }) => createMemoryNoteApi(bot, body),
		},
		{
			method: "PATCH",
			pattern: new RegExp(`^/api/memory/notes/${SLUG}/${SLUG}$`),
			body: true,
			handler: ({ params, body }) =>
				patchMemoryNoteApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/memory/notes/${SLUG}/${SLUG}$`),
			handler: ({ params }) => deleteMemoryNoteApi(bot, params[0] as string, params[1] as string),
		},
		{ method: "GET", pattern: /^\/api\/skills$/, handler: ({ url }) => sharedSkillsApi(bot, url) },
		{
			method: "GET",
			pattern: new RegExp(`^/api/skills/${SLUG}/${SLUG}$`),
			handler: ({ params }) => getSkillApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/skills/${SLUG}/${SLUG}$`),
			body: true,
			bodyLimit: 64 * 1024,
			handler: ({ params, body }) =>
				putSkillApi(bot, params[0] as string, params[1] as string, body),
		},
		{
			method: "DELETE",
			pattern: new RegExp(`^/api/skills/${SLUG}/${SLUG}$`),
			handler: ({ params }) => deleteSkillApi(bot, params[0] as string, params[1] as string),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/skills$`),
			handler: ({ params }) => botSkillsApi(bot, params[0] as string),
		},
		{ method: "GET", pattern: /^\/api\/usage$/, handler: () => usageApi(bot) },
		{
			method: "GET",
			pattern: /^\/api\/usage\/report$/,
			handler: ({ url }) => usageReportApi(bot, url),
		},
		{ method: "GET", pattern: /^\/api\/settings\/spend-limit$/, handler: () => spendLimitApi(bot) },
		{
			method: "PUT",
			pattern: /^\/api\/settings\/spend-limit$/,
			body: true,
			handler: ({ body }) => setSpendLimitApi(bot, body),
		},
		{
			method: "GET",
			pattern: new RegExp(`^/api/bots/${SLUG}/spend-limit$`),
			handler: ({ params }) => botSpendLimitApi(bot, params[0] as string),
		},
		{
			method: "PUT",
			pattern: new RegExp(`^/api/bots/${SLUG}/spend-limit$`),
			body: true,
			handler: ({ params, body }) => setBotSpendLimitApi(bot, params[0] as string, body),
		},
		{
			method: "GET",
			pattern: /^\/api\/voice$/,
			deviceScopes: ["voice:live"],
			handler: () => getVoiceApi(bot, options.voiceDeps, options.liveVoiceDeps),
		},
		{
			method: "PUT",
			pattern: /^\/api\/voice$/,
			body: true,
			handler: ({ body }) => putVoiceApi(bot, body, options.voiceDeps, options.liveVoiceDeps),
		},
		{
			method: "POST",
			pattern: /^\/api\/voice\/transcribe$/,
			raw: { limit: VOICE_MAX_BYTES },
			handler: ({ url, readRaw }) => transcribeVoiceApi(bot, url, readRaw, options.voiceDeps),
		},
		{
			method: "POST",
			pattern: /^\/api\/voice\/live\/preview$/,
			body: true,
			handler: ({ body }) => previewLiveVoiceApi(bot, body, options.liveVoiceDeps),
		},
		{
			method: "POST",
			pattern: /^\/api\/voice\/live\/openai\/sdp$/,
			body: true,
			bodyLimit: 64 * 1024,
			handler: ({ body }) => openaiLiveSdpApi(bot, body, options.liveVoiceDeps),
		},
		{
			method: "POST",
			pattern: /^\/api\/voice\/live\/bridge$/,
			body: true,
			bodyLimit: 16 * 1024,
			handler: ({ body }) => liveVoiceBridgeApi(bot, body),
		},
		{
			method: "POST",
			pattern: /^\/api\/voice\/live\/transcript$/,
			body: true,
			bodyLimit: 64 * 1024,
			handler: ({ body }) => liveVoiceTranscriptApi(bot, body),
		},
	];

	server.on("upgrade", (req, socket, head) => {
		if (secureAccess && "tailscale-funnel-request" in req.headers) {
			rejectWebSocketUpgrade(socket, 403, "requests through Tailscale Funnel are refused");
			return;
		}
		const hostname = hostnameOf(req.headers.host ?? "");
		if (!hostname || !allowedName(hostname)) {
			rejectWebSocketUpgrade(socket, 403, "host not allowed");
			return;
		}
		if ((req.url ?? "/").startsWith("//")) {
			rejectWebSocketUpgrade(socket, 400, "malformed request path");
			return;
		}
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://localhost");
		} catch {
			rejectWebSocketUpgrade(socket, 400, "malformed request path");
			return;
		}
		if (url.pathname !== "/api/voice/live/ws") {
			rejectWebSocketUpgrade(socket, 404, "not found");
			return;
		}
		let deviceTokenId: string | undefined;
		let deviceTokenExpiresAt: number | undefined;
		let isStillAuthorized: (() => boolean) | undefined;
		if (req.headers.authorization !== undefined) {
			if (requiresOriginCheckForBearer(req)) {
				try {
					checkOrigin(req);
				} catch (error) {
					const status = error instanceof HttpError ? error.status : 403;
					const message = error instanceof Error ? error.message : "forbidden origin";
					rejectWebSocketUpgrade(socket, status, message);
					return;
				}
			}
			const bearer = parseBearerAuthorization(req.headers.authorization);
			const principal = bearer ? deviceTokens.verify(bearer, bot.now()) : undefined;
			if (!principal) {
				const clientKey = clientIp(req, {
					trustProxy: options.trustProxy === true,
					trustCfConnectingIp: options.trustCfConnectingIp === true,
					requireLoopbackPeer: true,
				});
				const retryAfter = deviceAuthLimiter.take(clientKey);
				if (retryAfter !== undefined) {
					rejectWebSocketUpgrade(
						socket,
						429,
						"too many authentication attempts; wait a minute and try again",
						{ "Retry-After": String(retryAfter) },
					);
					return;
				}
				rejectWebSocketUpgrade(socket, 401, "invalid or revoked device token", {
					"WWW-Authenticate": "Bearer",
				});
				return;
			}
			if (!principal.scopes.includes("voice:live")) {
				rejectWebSocketUpgrade(socket, 403, "device token lacks required scope");
				return;
			}
			const tokenWait = deviceRequestLimiter.take(principal.id);
			if (tokenWait !== undefined) {
				rejectWebSocketUpgrade(socket, 429, "too many requests for this device token", {
					"Retry-After": String(tokenWait),
				});
				return;
			}
			deviceTokenId = principal.id;
			deviceTokenExpiresAt = principal.expiresAt;
			isStillAuthorized = () => deviceTokens.isLive(principal.id, bot.now());
		} else {
			try {
				checkOrigin(req);
			} catch (error) {
				const status = error instanceof HttpError ? error.status : 403;
				const message = error instanceof Error ? error.message : "forbidden origin";
				rejectWebSocketUpgrade(socket, status, message);
				return;
			}
			if (!auth.verifySession(cookieValue(req.headers.cookie, SESSION_COOKIE))) {
				rejectWebSocketUpgrade(socket, 401, "not signed in");
				return;
			}
		}
		void handleLiveVoiceUpgrade({
			bot,
			req,
			socket,
			head,
			url,
			activeBridges: activeLiveVoice,
			deviceTokenId,
			deviceTokenExpiresAt,
			isStillAuthorized,
			liveDeps: options.liveVoiceDeps,
		}).catch((error: unknown) => {
			log(
				`pi-bot web: upgrade /api/voice/live/ws: ${error instanceof Error ? error.message : error}`,
			);
			rejectWebSocketUpgrade(socket, 500, "internal error");
		});
	});

	// Secure when the request came in on https behind the owner's proxy, when pi-bot is not on loopback (the cookie would
	// cross a network), when the Host is not a loopback name (a proxy that sends no `X-Forwarded-Proto` still fronts a
	// public name), and when its Host is pi-bot's Tailscale name: such a request came through Serve, which is https.
	// Serve's `X-Forwarded-Proto` is undocumented, so it is not relied on (docs/secure-access-design.md §4).
	const secureCookie = (req: IncomingMessage, hostname: string): boolean =>
		req.headers["x-forwarded-proto"] === "https" ||
		!loopbackBind ||
		!isLoopbackHost(hostname) ||
		(secureAccess?.has(hostname) ?? false);

	async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
		// Belt and braces (docs/secure-access-design.md §3): tailscaled marks what came through Funnel, i.e. from the whole
		// internet. Such a request is refused whatever its Host says, before any routing.
		if (secureAccess && "tailscale-funnel-request" in req.headers) {
			throw new HttpError(403, "requests through Tailscale Funnel are refused");
		}
		const hostname = hostnameOf(req.headers.host ?? "");
		if (!hostname || !allowedName(hostname)) throw new HttpError(403, "host not allowed");
		const method = req.method ?? "GET";
		// `//x` would parse as a protocol-relative URL (host `x`, path `/`): refuse it rather than route it.
		if ((req.url ?? "/").startsWith("//")) throw new HttpError(400, "malformed request path");
		let url: URL;
		try {
			url = new URL(req.url ?? "/", "http://localhost");
		} catch {
			throw new HttpError(400, "malformed request path");
		}
		const pathname = url.pathname;
		const isRead = method === "GET" || method === "HEAD";

		if (isImportPath(pathname)) {
			// The recipient's way in (docs/share-plan.md D5, slice S5): the app's own shell, served WITHOUT the session
			// cookie, because a link on another site is a cross-site top-level navigation and the browser drops a
			// SameSite=Strict cookie for it. Nothing rides in the request — the payload is in the URL fragment, which no
			// server ever sees — and the query is ignored: it is never read, never echoed, never redirected to. The
			// shell's script strips the fragment, keeps the payload in sessionStorage and hops same-site to `/`, where
			// the cookie is sent again and the ordinary import dialog opens.
			await serveStatic(req, res, pathname, uiDir, IMPORT_FILES);
			return;
		}
		if (isOAuthCallbackPath(pathname)) {
			// The provider's redirect back (§5): the shell again, WITHOUT the cookie, `no-store`; the query is never read.
			await serveStatic(req, res, pathname, uiDir, OAUTH_CALLBACK_FILES);
			return;
		}
		if (isPwaPath(pathname)) {
			// M7a: manifest, icons, service worker, offline page. No cookie needed, no data in them (docs/m7-design.md D1).
			await serveStatic(req, res, pathname, uiDir, PWA_FILES);
			return;
		}
		if (isSigninStaticPath(pathname)) {
			await serveStatic(req, res, pathname, uiDir, SIGNIN_FILES);
			return;
		}
		if (isStaticPath(pathname) || pathname.startsWith("/chunks/")) {
			// The UI is for the signed-in owner only. `/` explains how to sign in; the assets just answer 401.
			const verified = auth.verifyAndRefreshSession(
				cookieValue(req.headers.cookie, SESSION_COOKIE),
			);
			if (!verified.valid) {
				if (pathname === "/" && isRead) {
					res.writeHead(401, {
						"Content-Type": "text/html; charset=utf-8",
						"Content-Security-Policy": HTML_CSP,
						"Cache-Control": "no-store",
						// `same-origin` (not `no-referrer`): browsers send `Origin: null` on POST forms from `no-referrer` pages.
						"Referrer-Policy": "same-origin",
					});
					res.end(method === "HEAD" ? undefined : SIGN_IN_REQUIRED_HTML);
					return;
				}
				throw new HttpError(
					401,
					"not signed in: open the one-time sign-in URL printed at server start",
				);
			}
			if (verified.refreshedCookie) {
				res.setHeader(
					"Set-Cookie",
					sessionCookieHeader(verified.refreshedCookie, { secure: secureCookie(req, hostname) }),
				);
			}
			const files = isStaticPath(pathname) ? UI_FILES : await loadChunkFiles(uiDir);
			await serveStatic(req, res, pathname, uiDir, files);
			return;
		}
		if (pathname === "/api/logout") {
			// Before the auth gate on purpose: a stale or expired cookie must still be clearable. Same CSRF rules as
			// every mutation (Origin = Host, JSON). Clears the cookie and revokes this session; its open streams end at
			// their next heartbeat.
			if (method !== "POST") throw new HttpError(405, "method not allowed", { Allow: "POST" });
			checkOrigin(req);
			requireJson(req);
			await readJsonObject(req);
			const logoutCookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
			const logoutSessionId = auth.sessionIdOf(logoutCookie);
			auth.revokeSession(logoutCookie);
			if (logoutSessionId) passkeys.clearChallengesForSession(logoutSessionId);
			sendJson(
				res,
				200,
				{ ok: true },
				{ "Set-Cookie": clearSessionCookieHeader({ secure: secureCookie(req, hostname) }) },
			);
			return;
		}
		if (pathname === "/api/auth/passkey/options" || pathname === "/api/auth/passkey/verify") {
			// Before the `/api/` auth gate (and outside `routes[]`): these are the unauthenticated passkey sign-in endpoints.
			if (method !== "POST") throw new HttpError(405, "method not allowed", { Allow: "POST" });
			const clientKey = clientIp(req, {
				trustProxy: options.trustProxy === true,
				trustCfConnectingIp: options.trustCfConnectingIp === true,
				requireLoopbackPeer: true,
			});
			const retryAfter = authLimiter.take(clientKey);
			if (retryAfter !== undefined) {
				throw new HttpError(429, "too many sign-in attempts; wait a minute and try again", {
					"Retry-After": String(retryAfter),
				});
			}
			checkOrigin(req);
			requireJson(req);
			if (pathname === "/api/auth/passkey/options") {
				const body = await readJsonObject(req, 4096);
				onlyFields(body, []);
				sendJson(res, 200, passkeys.beginAuthentication(req, clientKey));
				return;
			}
			const body = await readJsonObject(req, 16 * 1024);
			const session = passkeys.verifyAuthentication(req, body);
			sendJson(
				res,
				200,
				{ ok: true },
				{ "Set-Cookie": sessionCookieHeader(session, { secure: secureCookie(req, hostname) }) },
			);
			return;
		}
		if (pathname === "/signin") {
			if (method !== "GET" && method !== "POST") {
				throw new HttpError(405, "method not allowed", { Allow: "GET, POST" });
			}
			const retryAfter = authLimiter.take(
				clientIp(req, {
					trustProxy: options.trustProxy === true,
					trustCfConnectingIp: options.trustCfConnectingIp === true,
					requireLoopbackPeer: true,
				}),
			);
			if (retryAfter !== undefined) {
				res.writeHead(429, {
					"Content-Type": "text/html; charset=utf-8",
					"Content-Security-Policy": HTML_CSP,
					"Cache-Control": "no-store",
					// No form on this page, only /icon-192.png and <a href="/">: never leak ?token= via Referer.
					"Referrer-Policy": "no-referrer",
					"Retry-After": String(retryAfter),
				});
				res.end(SIGN_IN_RATE_LIMITED_HTML);
				return;
			}
			let token: string | null = null;
			if (method === "GET") {
				token = url.searchParams.get("token");
			} else {
				checkOrigin(req);
				const mediaType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
				if (mediaType !== "application/x-www-form-urlencoded") {
					throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
				}
				const raw = await readBody(req, 1024);
				const submitted = new URLSearchParams(raw.toString("utf8")).get("token");
				token = submitted ? (extractSigninToken(submitted) ?? null) : null;
			}
			const session =
				token && token.length <= 200
					? auth.signIn(token, { label: sessionLabelFromUserAgent(req.headers["user-agent"]) })
					: undefined;
			if (session === undefined) {
				res.writeHead(401, {
					"Content-Type": "text/html; charset=utf-8",
					"Content-Security-Policy": HTML_CSP,
					"Cache-Control": "no-store",
					"Referrer-Policy": "same-origin",
				});
				res.end(SIGN_IN_FAILED_HTML);
				return;
			}
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": HTML_CSP,
				"Cache-Control": "no-store",
				"Referrer-Policy": "no-referrer",
				"Set-Cookie": sessionCookieHeader(session, {
					secure: secureCookie(req, hostname),
				}),
			});
			res.end(SIGNED_IN_HTML);
			return;
		}
		if (!pathname.startsWith("/api/")) throw new HttpError(404, "not found");

		let devicePrincipal: { id: string; scopes: readonly DeviceScope[] } | undefined;
		if (req.headers.authorization !== undefined) {
			const bearer = parseBearerAuthorization(req.headers.authorization);
			const verifiedDevice = bearer ? deviceTokens.verify(bearer, bot.now()) : undefined;
			if (!verifiedDevice) {
				const clientKey = clientIp(req, {
					trustProxy: options.trustProxy === true,
					trustCfConnectingIp: options.trustCfConnectingIp === true,
					requireLoopbackPeer: true,
				});
				const retryAfter = deviceAuthLimiter.take(clientKey);
				if (retryAfter !== undefined) {
					throw new HttpError(
						429,
						"too many authentication attempts; wait a minute and try again",
						{
							"Retry-After": String(retryAfter),
						},
					);
				}
				throw new HttpError(401, "invalid or revoked device token", {
					"WWW-Authenticate": "Bearer",
				});
			}
			const tokenWait = deviceRequestLimiter.take(verifiedDevice.id);
			if (tokenWait !== undefined) {
				throw new HttpError(429, "too many requests for this device token", {
					"Retry-After": String(tokenWait),
				});
			}
			devicePrincipal = verifiedDevice;
		} else {
			const skipSessionRefresh =
				pathname === "/api/sessions/revoke-all" ||
				pathname === "/api/sync/stream" ||
				(method === "DELETE" && /^\/api\/sessions\/[0-9a-f]{64}$/.test(pathname)) ||
				/^\/api\/(?:bots\/[^/]+\/(?:stream|browser\/stream|jobs\/[^/]+\/stream)|rooms\/[^/]+\/stream)$/.test(
					pathname,
				);
			const cookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
			const verified = skipSessionRefresh
				? { valid: auth.verifySession(cookie) }
				: auth.verifyAndRefreshSession(cookie);
			if (!verified.valid) {
				throw new HttpError(
					401,
					"not signed in: open the one-time sign-in URL printed at server start",
				);
			}
			if (verified.refreshedCookie) {
				res.setHeader(
					"Set-Cookie",
					sessionCookieHeader(verified.refreshedCookie, { secure: secureCookie(req, hostname) }),
				);
			}
		}
		let matched: Route | undefined;
		let pathMatched = false;
		let params: string[] = [];
		for (const candidate of routes) {
			const found = candidate.pattern.exec(pathname);
			if (!found) continue;
			pathMatched = true;
			// HEAD maps to GET, except on the SSE route: a HEAD must not open a stream and a watch.
			const headAsGet =
				method === "HEAD" &&
				candidate.method === "GET" &&
				!candidate.pattern.source.endsWith("/stream$");
			if (candidate.method === method || headAsGet) {
				matched = candidate;
				params = found.slice(1).map((part) => decodeURIComponent(part));
				break;
			}
		}
		if (!matched) {
			if (pathMatched) throw new HttpError(405, "method not allowed");
			throw new HttpError(404, "not found");
		}
		if (
			devicePrincipal &&
			!matched.deviceScopes?.some((scope) => devicePrincipal.scopes.includes(scope))
		) {
			throw new HttpError(403, "device token lacks required scope");
		}
		// State-changing request: same-origin (Origin/Host) and JSON-typed before the body is even read. Native Bearer
		// clients sending no Origin (and absent/`none` Sec-Fetch-Site) bypass checkOrigin; any browser headers still run it.
		let body: Record<string, unknown> = {};
		const limit = matched.raw?.limit;
		if (matched.method !== "GET") {
			if (!devicePrincipal || requiresOriginCheckForBearer(req)) {
				checkOrigin(req);
			}
			if (limit === undefined && matched.stream !== true) {
				requireJson(req);
				body = await readJsonObject(req, matched.bodyLimit);
			}
		}
		const readRaw = (): Promise<Buffer> => {
			if (limit === undefined) throw new Error("not a raw route");
			return readBody(req, limit);
		};
		const result = await matched.handler({
			req,
			res,
			url,
			params,
			body,
			readRaw,
			...(devicePrincipal ? { deviceTokenId: devicePrincipal.id } : {}),
		});
		if (result) sendJson(res, result.status, result.json);
	}

	// A wildcard bind is reached through loopback from this machine; remote users know the public name themselves.
	const shown =
		address.address === "0.0.0.0"
			? "127.0.0.1"
			: address.address === "::"
				? "::1"
				: address.address;
	const display = address.family === "IPv6" ? `[${shown}]` : shown;
	const url = `http://${display}:${address.port}`;

	let closing: Promise<void> | undefined;
	return {
		url,
		port: address.port,
		signinUrl: () => `${url}/signin?token=${auth.issueSigninToken()}`,
		routes: routes.map(({ method, pattern }) => ({ method, pattern })),
		stats: () => registry.stats(),
		...(secureAccess ? { secureAccess } : {}),
		close: () => {
			closing ??= (async () => {
				offRevokeAll();
				syncHub.close();
				passkeys.clearChallenges();
				const closed = new Promise<void>((resolve) => server.close(() => resolve()));
				for (const bridge of activeLiveVoice.keys()) bridge.close("shutdown");
				activeLiveVoice.clear();
				await registry.closeAll("shutdown"); // ends every response and stops every watch
				server.closeIdleConnections();
				const force = setTimeout(() => server.closeAllConnections(), 2000);
				force.unref();
				await closed;
				clearTimeout(force);
			})();
			return closing;
		},
	};
}
