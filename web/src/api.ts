// Browser client of the pi-bot JSON API. Same origin; the session cookie is HttpOnly (the page never sees it).
// Every POST sends `Content-Type: application/json` and a JSON body (`{}` when there is nothing to send): the server's
// CSRF guard refuses anything else. A 401 means the session is gone: `UnauthorizedError`.

import type {
	PiAuthImportItem,
	PiAuthImportPreview,
	PiAuthImportResult,
} from "../../src/core/pi-auth-import.ts";
import type { ProviderQuotaSnapshot } from "../../src/core/provider-quota.ts";
import type { SearchMessageHit, SearchMessagesResponse } from "../../src/shared/search.ts";

export type {
	PiAuthImportItem,
	PiAuthImportPreview,
	PiAuthImportResult,
	SearchMessageHit,
	SearchMessagesResponse,
};

import type { RunReceipt } from "../../src/core/run-receipt.ts";
import type { VaultItemView } from "../../src/core/vault-items.ts";
import type {
	ConnectorPresetCategory,
	ConnectorPresetIcon,
} from "../../src/shared/connector-presets.ts";
import type {
	CustomProviderApi,
	CustomProviderModel,
	CustomProviderView,
} from "../../src/shared/custom-providers.ts";

export type { CustomProviderApi, CustomProviderModel, CustomProviderView };

import type { LoginDraft as VaultLoginDraft } from "../../src/shared/vault-login-input.ts";
import type { CardFields, ContactFields } from "../../src/shared/vault-private-fields.ts";
import type { RoomInfo, RoomMessagesPage } from "./rooms.ts";
import type { SharePublishBody, ShareState } from "./share-state.ts";
import type { EntryDto, MessagesPage, ReactionDto } from "./state.ts";
import type { StopSummary } from "./stop-line.ts";

/** A connected app's nested call, projected to plain display data on the server. */
export type AppCallDto = {
	id: string;
	parentCallId: string;
	server: string;
	app: string;
	tool: string;
	verb: "read" | "create" | "update" | "complete" | "delete" | "move" | "duplicate" | "use";
	object: string;
	count?: number;
	subject?: string;
	status: "running" | "done" | "error" | "asked";
};

export class UnauthorizedError extends Error {
	constructor() {
		super("not signed in");
		this.name = "UnauthorizedError";
	}
}

export class ApiError extends Error {
	readonly status: number;
	/** The server's machine-readable reason, when it sends one (a share 409: `no-public-url`, `already-published`, …). */
	readonly reason: string | undefined;
	constructor(status: number, message: string, reason?: string) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.reason = reason;
	}
}

export type BotInfo = {
	slug: string;
	name: string;
	role: string;
	responsibility?: { goal: string; successCheck?: string; mayDo?: string; mustAsk?: string };
	/** The role each applied role card replaced, by the card's entry id: the card's "What it did before". */
	roleBefore?: Record<string, string>;
	/** A run is active (the server's view; the open bot's chat knows it live). */
	busy: boolean;
	/** The newest run ended without an answer (not a Stop): the sidebar's "Didn't finish". */
	failed: boolean;
	/** Epoch ms of the newest message (the bot's creation time when it has none). */
	lastActivityAt: number;
	/** Entry id corresponding to `lastActivityAt` (`0` when none). */
	lastActivityEntryId?: number;
	/** Server-persisted seen marker (`null` when never opened on any device yet). */
	seenEntryId?: number | null;
	/** True when explicitly marked unread across devices. */
	markedUnread?: boolean;
	/** Plain-text start (≤ 80 characters) of the newest answer, "" when none. Model output: shown as text only. */
	preview: string;
	/** The egress allowlist the bot's VM gets (empty = no network). */
	hosts: string[];
	/** `"bot"` = its own list, `"global"` = inherited from the server's `PI_BOT_ALLOW_HOSTS`. */
	hostsSource: "bot" | "global";
	/** False when the server runs with the sandbox off: the list is stored but not enforced. */
	sandboxed: boolean;
	/** Holds the primary (main bot) role: exactly one bot in the list. The sidebar star, menu and delete rule follow it, never the slug. */
	primary: boolean;
	/** Pinned to the top of the sidebar by the user (the primary bot is never pinned). */
	pinned: boolean;
	/** Epoch ms of the pin (pinned bots are listed in this order); null when not pinned. */
	pinnedAt: number | null;
	/** Index in the sidebar's manual order (the server's `position`); null for the primary bot. The array order of the list is creation order: sort by this. */
	position?: number | null;
	/** Hidden from the sidebar (it still works; the Hidden group holds it); never true for the primary bot. */
	hidden: boolean;
	/** The bot's notification switch (M7b1): off unless the user turned it on. */
	notify?: boolean;
	/** The soonest enabled routine's next run in plain words ("tomorrow at 7:00"), null when none is planned. */
	nextRun: string | null;
	/** The blob and colour chosen in New bot; absent = derived from the address (`storedAvatar` checks it). */
	avatar?: { shape: string; color: number };
	/** The version of the picture the user uploaded for it; absent = none. Shown from `avatarImageUrl` (avatar.ts). */
	avatarImage?: string;
	/**
	 * The MCP connectors the owner turned on for it (docs/connectors-design.md slice 4), with what each can do now. Absent
	 * only in a DTO written before slice 4 (a cached `BotInfo` the UI holds); the server always sends it, `[]` included.
	 */
	connectors?: BotConnectorInfo[];
	/** Real tool names offered to this bot (from `conversation.agent().tools`). */
	tools?: readonly string[];
	/** The model it runs on (M3); null when it has none. */
	model?: ModelRef | null;
	/** Optional default model for future background jobs and routines; absent = same as bot model. */
	jobModel?: ModelRef;
	/**
	 * Set only when a template import made the bot (tighten-only import): how the file arrived, the http(s) origin a
	 * link came through when known, when, and `verified` always false — the dialog's "Unverified template".
	 */
	provenance?: { source: "link" | "file"; origin?: string; importedAt: number; verified: boolean };
	/**
	 * The bot's own Computer rule (bash/write/edit): the stricter of this and the global rule applies, and "ask" is a
	 * floor `allow-all` cannot lift — the import's guarantee for an unverified bot. Absent = follow the global rule.
	 */
	computer?: ComputerRule;
	/**
	 * The plain lines the import tightened ("permissionNotes"), sent only on the import response — the dialog shows
	 * them before Add bot; later reads leave the field absent.
	 */
	permissionNotes?: string[];
};

/** The server's reading of Tailscale Serve (docs/secure-access-design.md §1, §3). */
export type SecureAccessState =
	| "unavailable"
	| "not-installed"
	| "not-running"
	| "signed-out"
	| "needs-approval"
	| "paused"
	| "too-old"
	| "https-off"
	| "needs-permission"
	| "address-in-use"
	| "ready-off"
	| "on"
	| "exposed"
	| "error";

/** `GET /api/secure-access` and `POST /api/secure-access/{on,off}` answer. */
export type SecureAccessInfo = {
	state: SecureAccessState;
	address?: string;
	canTurnOff: boolean;
};

export type ModelRef = { provider: string; modelId: string };
/** `GET /api/settings/models/available`: the models the connected providers allow, grouped by provider. */
export type ModelGroup = {
	provider: string;
	providerLabel: string;
	models: { id: string; name: string; reasoning?: boolean; contextWindow?: number }[];
};

/** The saved per-tool permission; only read tools have safe replay. */
export type ConnectorToolMode = "read" | "allow" | "review" | "write" | "off";

/** Owner-wide review mode, independent of each app's tool permissions. */
export type ApprovalMode = "ask" | "auto" | "allow-all";
/** Permission for commands and file changes, never file reads. */
export type ComputerRule = "allow" | "ask" | "never";
/** The current saved permissions returned by the server. */
export type PermissionsInfo = {
	mode: ApprovalMode;
	computer: ComputerRule;
	askRules: PermissionRuleInfo[];
	allowRules: PermissionRuleInfo[];
};
/** One saved owner rule. */
export type PermissionRuleInfo = { id: string; text: string; createdAt: number };
/** The main app's own address and installed version, and the global egress allowlist. */
export type ServerInfo = {
	online: true;
	address: string;
	/** Configured `PI_BOT_EXTERNAL_URL` origin, present only when set on the server. */
	externalUrl?: string;
	version: string;
	/** The server's `PI_BOT_ALLOW_HOSTS`: the ceiling a template's websites are clamped to on import. */
	hosts: string[];
};

/**
 * One of a bot's connectors (`src/web/connectors-api.ts`), as `botDto` reports it: the server it uses, the account (an id;
 * the secret lives in pi-bot's vault and never reaches the browser), the per-tool setting, and the state right now —
 * `ready`, `needs-credential` (the account has no usable secret, or the server refused it: `detail` says which) or
 * `unavailable` (the server could not be reached).
 */
export type BotConnectorInfo = {
	server: string;
	account: string;
	tools: Record<string, ConnectorToolMode>;
	status: "ready" | "needs-credential" | "reconnect" | "needs-setup" | "unavailable";
	/** One line for the owner; never a secret. */
	detail?: string;
};

/** One entry sent to `PATCH /api/bots/:slug { connectors }`: list-replaces semantics. */
export type BotConnectorPatch = {
	server: string;
	account?: string;
	tools?: Record<string, ConnectorToolMode>;
};

/** One configured MCP server: where it is and how it authenticates. Never a secret, and never a header value. */
export type ConnectorServerInfo = {
	name: string;
	/** The server's origin (https, or http on this computer). */
	origin: string;
	requiresCredential: boolean;
	/** `bearer` = `Authorization: Bearer <secret>`; `api-key` = the secret goes in `header`; `mcp-oauth` = the app catalog's
	 * sign-in (docs/app-catalog-design.md); null = no credential. */
	kind: "bearer" | "api-key" | "mcp-oauth" | null;
	/** `api-key` only: the NAME of the header the secret is sent in. */
	header?: string;
};

/** One tool of a server, as its catalog lists it. */
export type ConnectorToolInfo = { name: string; title?: string; description?: string };

/**
 * What one bot's connector can do now, as `GET /api/connectors/servers` reports it (`statuses`: per bot slug, only for bots
 * that have connectors). The Connect apps dialog does not read it — it asks a server for its tools instead, so a server no
 * bot uses still has a state — but the shape is here because the route answers with it.
 */
export type ConnectorStatusInfo = {
	server: string;
	account: string;
	state: "ready" | "needs-credential" | "reconnect" | "needs-setup" | "unavailable";
	detail?: string;
	/**
	 * A Google service that is off for the owner's project (docs/google-design.md §5): Google's own activation URL, https on a
	 * Google host only, which the app page's "Turn on <app> in Google" button opens. The one thing of a refused call's body
	 * that ever leaves the server.
	 */
	activationUrl?: string;
};

/**
 * One app of the catalog (docs/app-catalog-design.md §2): Todoist, Notion or Linear, as `GET /api/connectors/servers`
 * lists it under `presets`. Never a URL or an origin: the browser cannot be pointed at the app's server from here.
 */
export type ConnectorPresetInfo = {
	id: string;
	label: string;
	/** What the user can do, in one line. */
	description: string;
	/** Who publishes the app (shown in the Information card). */
	developer: string;
	/** Closed category label (shown in the Information card). */
	category: ConnectorPresetCategory;
	/** Bare product host (e.g. "todoist.com"): never an MCP url or OAuth origin. */
	website: string;
	/** The key of the app's own logo in the local set (`app-logos.ts`); never the globe a custom server draws. */
	icon: ConnectorPresetIcon;
	/** Whether the app's grant allows writes (the honest note depends on it). */
	allowWrite: boolean;
	/** Whether the app's sign-in asks for a read scope only (docs/google-design.md D4): Google refuses a change even where
	 * the server has a write tool, so the honest note says what the grant allows. */
	readOnlyGrant: boolean;
	/** The names of the app's read tools, from the catalog; absent when the catalog lists none (the tools are known after sign-in). */
	readTools?: readonly string[];
	/** "unavailable" = its name is taken by a server the install already holds; `reason` says so. */
	state: "not-connected" | "unavailable";
	reason?: string;
	/** A grant for the app is stored on this install (the fact only, never what it holds). */
	connected: boolean;
	/** Connected OAuth account ids stored on this install (default first, then ASCII). */
	accounts?: string[];
};

/** `POST /api/connectors/oauth/start`: where to send the tab, or why it cannot be done from here. */
export type ConnectorOAuthStart =
	| { kind: "redirect"; authorizeUrl: string; expiresAt: number }
	/** `message` (docs/google-design.md §5, slice B) is pi-bot's own sentence when it has one: the refused address of the
	 * pre-check, or "Set up Google first". The app's page shows it as React text (`presetView`), so a Connect that cannot go
	 * anywhere says why instead of "We couldn't reach …". */
	| { kind: "unavailable"; message?: string }
	| { kind: "failed"; reason: string; message?: string };

/** `GET /api/connectors/servers` (slice 4): every configured server, what each bot's connectors can do now, and the app catalog. */
export type ConnectorServersInfo = {
	servers: ConnectorServerInfo[];
	statuses: Record<string, ConnectorStatusInfo[]>;
	presets: ConnectorPresetInfo[];
};

/**
 * The owner's one Google client as `GET /api/connectors/google-client` answers it (docs/google-design.md D6, §5): the id
 * and the last 4 characters of the secret, never the secret. `error` is a vault that could not be read (not the owner's
 * mistake), and `missing` is a setup nobody did yet.
 */
export type GoogleClientInfo =
	| { state: "present"; clientId: string; secretLast4: string; disconnected?: readonly string[] }
	| { state: "missing"; disconnected?: readonly string[] }
	| { state: "error" };

/** One step of `POST /api/connectors/google-client/check` (core `google-setup.ts`): ok, or what to fix in plain words. */
export type GoogleSetupStep = {
	id: "address" | "client" | "app";
	/** The step's name as the page shows it (an app step carries the app's label). */
	title: string;
	ok: boolean;
	/** What is wrong and what to do; absent when `ok`. */
	fix?: string;
	/** An app step only: the catalog app it is about (`app-<id>`), never a URL. */
	app?: string;
	/** An app step whose last sign-in or refresh worked: when, or null when only the stored grant proves it. */
	workedAt?: number | null;
};

/** The whole check: every step, and whether all of them are ok. */
export type GoogleSetupCheck = { ok: boolean; steps: readonly GoogleSetupStep[] };

/** A server's tools, grouped as a new connector pre-fills them (`GET …/servers/:server/tools`). */
export type ConnectorCatalog = {
	server: string;
	account: string;
	read: ConnectorToolInfo[];
	write: ConnectorToolInfo[];
};

/** One past run of a routine (`atText` is the moment in the owner's time zone, already in plain words). */
export type RoutineRun = {
	at: number;
	atText: string;
	status: "done" | "quiet" | "skipped" | "failed" | "test";
	note: string;
	review?: string;
	receipt?: RunReceipt;
};

/** One background job visible to the owner. */
export type JobInfo = {
	id: string;
	title: string;
	status: "queued" | "running" | "needs-you" | "done" | "failed" | "cancelled";
	createdAt: number;
	startedAt: number;
	endedAt: number;
	checkIns: readonly { at: number; note: string }[];
	cardEntry?: number;
	hasTranscript: boolean;
	summary: string;
	quiet: boolean;
	/** Model override used by this job when it differs from the bot's main model. */
	model?: ModelRef;
};

/** One queued or running task in the sidebar's "Running now" list. */
export type RunningTask = {
	bot: string;
	id: string;
	title: string;
	kind: "user" | "routine" | "delegated";
	status: "queued" | "running";
	startedAt: number;
	entry?: number;
	note?: string;
};

/** `GET /api/jobs`: every active task counted, up to 20 listed, `more` = how many did not fit. */
export type RunningNow = { active: number; running: RunningTask[]; more?: number };

/** One page of the read-only job transcript. */
export type JobTranscript = { entries: EntryDto[]; nextBefore?: number };

/** One routine's one-shot outcome: when it was due and how its one run ended. */
export type RoutineDone = { at: number; atText: string; status: RoutineRun["status"] };

/** An owner-approved safe read permission for a routine. */
export type RoutinePreauth =
	{ kind: "computer"; command: string } | { kind: "web-get"; host: string };

/** Owner-visible schedule and its saved settings. */
export type RoutineInfo = {
	canEnable?: boolean;
	preauth?: RoutinePreauth[];
	missedPolicy?: "catch-up" | "skip" | "ask";
	missed?: { at: number } | null;
	id: string;
	name: string;
	/** What the routine runs each time it fires. */
	prompt?: string;
	/** Notification mode: "on_change" (default), "always", or "silent". */
	notify?: "on_change" | "always" | "silent";
	/** Optional skill name attached to this routine. */
	skill?: string;
	/** "Every weekday at 7:00", "Once, Tue 17 Nov at 15:00". */
	schedule: string;
	enabled: boolean;
	nextRunAt: number | null;
	/** "tomorrow at 7:00" (null while paused, or once a one-shot is over). */
	nextRun: string | null;
	/** Why the app paused it; "" when the user paused it or it is on. */
	pausedNote: string;
	/** A test of this routine is queued or running (one at a time). */
	testing: boolean;
	/** A one-shot that is over: how its one run ended (null or absent while it is still pending). */
	done?: RoutineDone | null;
	/** Newest last, at most 5. */
	lastRuns: RoutineRun[];
};

export type QuietHoursInfo = {
	enabled: boolean;
	start: string;
	end: string;
	timezone: string;
};

export type RoutinesPauseInfo = {
	paused: boolean;
	pausedAt: number | null;
	reason?: string;
};

export type RoutinesInfo = {
	/** The owner's time zone: every time above is already in it. */
	timezone: string;
	/** Nobody has chosen one: it is the server's own zone. */
	autoDetected: boolean;
	/** Whether the owner has globally paused all routines across every bot. */
	allPaused?: boolean;
	/** Epoch ms when global routine pause was enabled, or null when active. */
	allPausedAt?: number | null;
	/** The server clock the next-run sentences were made against. */
	now: number;
	routines: RoutineInfo[];
};

export type TimezoneInfo = {
	timezone: string;
	/** Nobody has chosen one: it is the server's own zone. */
	autoDetected: boolean;
	/** The server's own zone: what "Auto-detect" means (routines run on the server, which may be another computer). */
	detected: string;
};
export type LocationInfo = {
	city: string | null;
	country: string | null;
};
/** `GET /api/settings/web-search`: the search provider set in Settings, or none (`builtIn`: Anthropic models use their own). */
export type WebSearchInfo = {
	provider: "searxng" | "brave" | "tavily" | null;
	searxngUrl: string | null;
	hasKey: boolean;
	builtIn: boolean;
};
export type Note = { id: string; text: string; at: number; by?: string; until?: string };
export type MemoryInfo = { user: Note[]; bots: Record<string, Note[]> };
export type SkillSummaryInfo = {
	name: string;
	description: string;
	scope: "bundled" | "shared" | "bot";
};
export type SkillsLibraryInfo = {
	bundled: SkillSummaryInfo[];
	shared: SkillSummaryInfo[];
	bots: Record<string, SkillSummaryInfo[]>;
};
export type SkillDetailInfo = {
	name: string;
	description: string;
	body: string;
	scope: string;
	readOnly: boolean;
	content: string;
};
export type UsageInfo = {
	total: UsageState;
	bots: Record<string, UsageState>;
};
/** One available server-side voice transcription engine (M8, GET /api/voice). */
export type VoiceEngineInfo = {
	id: "whisper-cli" | "hex" | "handy" | "groq" | "openai" | "google";
	label: string;
	kind: "local" | "cloud";
	model: string;
};

/** `GET /api/voice` / `PUT /api/voice`: owner's preference, server STT engines, and Live Voice state. */
export type VoiceStatusInfo = {
	engine: "auto" | "whisper-cli" | "hex" | "handy" | "groq" | "openai" | "google" | "browser";
	available: VoiceEngineInfo[];
	recommended: VoiceEngineInfo["id"] | "browser";
	maxBytes: number;
	live?: {
		available: boolean;
		provider?: "openai" | "google";
		activeProvider?: "openai" | "google" | null;
		providers?: { openai: boolean; google: boolean };
		voice: string;
		chosen: boolean;
		voicesByBot: Record<string, string>;
		model: string;
		openaiVoice?: string;
		openaiChosen?: boolean;
		openaiVoicesByBot?: Record<string, string>;
		openaiModel?: string;
	};
};

/** `POST /api/voice/live/preview`: synthesized short voice greeting sample. */
export type VoicePreviewResult = {
	audioBase64: string;
	mimeType: string;
	voice: string;
};

/** `POST /api/voice/transcribe`: transcript text and engine metadata. */
export type VoiceTranscribeResult = {
	text: string;
	engine: VoiceEngineInfo["id"];
	model: string;
	durationMs: number;
};

/** `GET /api/settings/spend-limit` (core usage.ts `LimitState`): `monthlyUsd: null` = Off. Days are `YYYY-MM-DD`. */
export type SpendLimitInfo = {
	monthlyUsd: number | null;
	spent: number;
	month: string;
	resetsOn: string;
	warned?: boolean;
	reached: boolean;
};
/** `GET /api/bots/:slug/spend-limit` (core usage.ts `BotLimitState`): `weeklyUsd: null` = Off. Days are `YYYY-MM-DD`. */
export type BotSpendLimitInfo = {
	weeklyUsd: number | null;
	spent: number;
	week: string;
	resetsOn: string;
	warned: boolean;
	reached: boolean;
};
/** Tokens and dollars of a group of calls; `costKnown` false = some calls had tokens but no price. */
export type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tokens: number;
	cost: number;
	calls: number;
	costKnown: boolean;
	/**
	 * Ledger records that got no cache benefit (core usage.ts `isCacheMiss`): a prompt of at least 2048 tokens with less
	 * than half read from the cache. A provider without prompt caching reports every large call here; a folded past
	 * month counts once.
	 */
	cacheMisses: number;
	/** This group's `cacheRead / (input + cacheRead + cacheWrite)`; derived from its tokens, never summed. */
	cacheShare: number;
};
/** `GET /api/usage/report`: one week (Monday to Sunday, the owner's time zone) of the usage ledger (core usage.ts). */
export type UsageReport = {
	timezone: string;
	from: string;
	to: string;
	today: string;
	total: UsageTotals;
	apiCost: number;
	days: {
		day: string;
		cost: number;
		tokens: number;
		bySource: Record<
			"chat" | "routine" | "room" | "helper" | "job",
			{ cost: number; tokens: number }
		>;
		byBot: Record<string, { cost: number; tokens: number }>;
	}[];
	byBot: ({
		slug: string;
		bySource: Record<"chat" | "routine" | "room" | "helper" | "job", UsageTotals>;
	} & UsageTotals)[];
	byModel: ({ provider: string; model: string; billing: "api" | "plan" } & UsageTotals)[];
	bySource: Record<"chat" | "routine" | "room" | "helper" | "job", UsageTotals>;
	plans: ({ provider: string } & UsageTotals)[];
	limit: SpendLimitInfo;
	/** This week's per-bot spend limits, keyed by bot address. */
	botLimits?: Record<string, BotSpendLimitInfo>;
	/** Display names of the bots that exist now. */
	names: Record<string, string>;
};
export type UsageState = {
	models: Record<string, import("./format.ts").UsageBucket>;
	tools: Record<string, import("./format.ts").UsageBucket>;
};

/**
 * One egress approval card (M3b, `src/web/approvals-api.ts` `ApprovalDto`): a bot tried to send data (a method other than
 * GET/HEAD) to a website on its list and was stopped until the user answers. `conversation` is where it was raised (the
 * bot's chat or one of its group chats); `pathPreview` is the shortened path and query; `decidedAt` / `expiresAt` are
 * `null` while undecided / for a card that never expires (the user's own chat).
 */
export type ApprovalInfo = {
	rule?: { kind: "matched"; text: string } | { kind: "failed" };
	reason?: {
		kind:
			| "secret"
			| "outbound-pii"
			| "outbound-money"
			| "browser-sensitive-input"
			| "browser-mutating";
		detail: string;
	};
	id: string;
	bot: string;
	conversation: number;
	origin: "chat" | "routine" | "bot";
	/** `egress`: a send from bash (M3b). `tool`: one call of an MCP connector tool (docs/connectors-design.md D3), where
	 * `host` is the server, `method` the tool and `pathPreview` an existing redaction notice, if any (the decision log
	 * can include the vetted preview). `skill`: a skill the bot
	 * proposes to save. `web`: one `web_fetch` of a URL that did not come from the user or
	 * `web_search` (P0-6), where `host` is the website and `pathPreview` is the FULL URL. */
	kind: "egress" | "tool" | "computer" | "skill" | "web" | "login" | "bot" | "app" | "memory";
	/** The app step that raised a tool card. */
	toolCallId?: string;
	method: string;
	host: string;
	pathPreview: string;
	/** Server-generated words about a connected-app request. */
	appApproval?: { action: string; summary?: string };
	/** `skill` cards: the full skill body to be written (`host` = "shared" or the bot's slug, `method` = name, `pathPreview` = description). */
	body?: string;
	/** `bot` cards: the name and the FULL role the user reads before the bot is made. */
	botProposal?: { name: string; role: string };
	status: "pending" | "allowed" | "auto-allowed" | "denied" | "expired" | "cancelled";
	grantScope?: "once" | "chat";
	autoDenied?: boolean;
	note?: string;
	decidedBy: string;
	decidedAt: number | null;
	createdAt: number;
	expiresAt: number | null;
	/** Jobs S3: when the card came from a background job, its id and title (for the card's context line). */
	jobId?: string;
	jobTitle?: string;
	/** G4 S2: the group chat (room id) the card was raised in. */
	room?: string;
};

/** A job paused at `needs-you` with no pending card to answer (`GET /api/needs-you`, issue 29). */
export type NeedsYouJob = {
	bot: string;
	id: string;
	title: string;
	createdAt: number;
	startedAt: number;
	cardEntry?: number;
};

/** One "Needs you" inbox row: an approval card (`room` = raised in a group chat), or a needs-you job with no card. */
export type NeedsYouItem =
	| { kind: "approval"; at: number; approval: ApprovalInfo; room?: boolean }
	| { kind: "job"; at: number; job: NeedsYouJob };

/** A pending item the owner snoozed (issue 31): `until` epoch ms, or null = until the owner unsnoozes. */
export type SnoozedNeedsYou = { item: NeedsYouItem; until: number | null };

/** A card that left the pending list (issue 31): `at` = when it was decided, expired or raised; the card says outcome and who/where. */
/** A resolved card as the sidebar's one line needs it (issue 31): the heavy fields — a skill's `body`, a card's
 * `pathPreview` — are stripped server-side; the row never shows them. */
export type ResolvedApprovalInfo = Omit<ApprovalInfo, "body" | "pathPreview">;
export type ResolvedNeedsYou = { at: number; approval: ResolvedApprovalInfo };

/** `GET /api/needs-you` payload (issue 31): what waits now, what is snoozed, and what was resolved lately. */
export type NeedsYouList = {
	items: NeedsYouItem[];
	snoozed: SnoozedNeedsYou[];
	resolved: ResolvedNeedsYou[];
};

/** One finished job or scheduled routine run shown under "Done while you were away". */
export type DeskItem = {
	bot: string;
	jobId: string;
	kind: "user" | "routine";
	status: "done" | "failed";
	title: string;
	summary: string;
	endedAt: number;
	entry: number;
	fallbackEntry: number;
};

/** `GET /api/desk` response payload. */
export type DeskList = {
	items: DeskItem[];
};

/** `GET /api/settings/subscriptions` rows: one per provider and kind (a provider with both has two). */
export type ProviderRow = {
	id: string;
	label: string;
	kind: "subscription" | "api_key";
	connected: boolean;
	models: number;
	providerName: string;
	usesSubscription?: boolean;
	saved: boolean;
};
/** A sign-in in progress, as the server reports it (never carries a credential). */
export type LoginState = {
	id: string;
	providerId: string;
	kind: "subscription" | "api_key";
	status: "pending" | "needs_input" | "done" | "failed";
	url?: string;
	instructions?: string;
	userCode?: string;
	verificationUri?: string;
	message?: string;
	links?: { url: string; label?: string }[];
	prompt?: {
		type: "text" | "secret" | "select" | "manual_code";
		message: string;
		placeholder?: string;
		options?: { id: string; label: string; description?: string }[];
	};
	error?: string;
};

/** A Vault item as the page sees it, with private fields excluded. */
export type VaultItem = VaultItemView;

/** A login as the owner fills the form. */
export type LoginDraft = VaultLoginDraft;

/** The result of saving the selected CSV logins. */
export type VaultImportResult = { imported: number; duplicates: number };

async function call<T>(
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
	path: string,
	body?: unknown,
	signal?: AbortSignal,
): Promise<T> {
	const init: RequestInit = { method, credentials: "same-origin", headers: {} };
	if (signal) init.signal = signal;
	if (method !== "GET") {
		init.headers = { "Content-Type": "application/json" };
		init.body = JSON.stringify(body ?? {});
	}
	return settle<T>(await fetch(path, init));
}

/** Shared JSON fetch helper exported for lazy-only API modules so they stay out of the first-load bundle. */
export { call as apiCall };

/** The JSON of an answer; a 401 is `UnauthorizedError`, any other failure an `ApiError` with the server's `error` sentence. */
async function settle<T>(res: Response): Promise<T> {
	if (res.status === 401) throw new UnauthorizedError();
	let json: unknown;
	try {
		json = await res.json();
	} catch {
		json = undefined;
	}
	if (!res.ok) {
		const message =
			json && typeof json === "object" && "error" in json
				? String(json.error)
				: `HTTP ${res.status}`;
		const reason =
			json && typeof json === "object" && "reason" in json ? String(json.reason) : undefined;
		throw new ApiError(res.status, message, reason);
	}
	return json as T;
}

const bot = (slug: string): string => `/api/bots/${encodeURIComponent(slug)}`;
const job = (slug: string, id: string): string => `${bot(slug)}/jobs/${encodeURIComponent(id)}`;
const room = (id: string): string => `/api/rooms/${encodeURIComponent(id)}`;

/** A request id the server accepts (`A-Za-z0-9._:-`, ≤ 100 chars); `randomUUID` needs a secure context, so fall back. */
export function newRequestId(): string {
	if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Honest context measurement and compaction status for one bot (GET /api/bots/:slug/context). */
export type BotContextInfo = {
	state: "measured" | "not-measured" | "unknown-window";
	tokens?: number;
	contextWindow?: number;
	autoAt?: number;
	blockingAt?: number;
	messages: number;
	canCompact: boolean;
	compacting: boolean;
	lastCompactedAt?: number;
	compactionError?: string;
	model?: { provider: string; modelId: string };
	computerStatus?: "awake" | "asleep" | "none";
	billing?: "plan" | "api";
	providerLabel?: string;
	planLabel?: string;
	quota?: ProviderQuotaSnapshot;
	planUsage?: { tokens: number; calls: number };
	spend?: { monthly: SpendLimitInfo; botWeekly: BotSpendLimitInfo };
};

/** Reply of POST /api/bots/:slug/compact. */
export type CompactResponse =
	{ status: "started" | "running" | "done"; taskId: string } | { status: "nothing-to-compact" };

export type SessionInfo = {
	id: string;
	label: string;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
	current: boolean;
};

/** Safe passkey summary returned by `GET /api/passkeys`. */
export type PasskeyInfo = {
	id: string;
	label: string;
	rpId: string;
	createdAt: number;
	lastUsedAt?: number;
};

/** Reply of `GET /api/passkeys`. */
export type PasskeysResponse = {
	passkeys: PasskeyInfo[];
	supported: boolean;
	rpId?: string;
};

/** Reply of `POST /api/passkeys/register/options`. */
export type PasskeyRegisterOptionsResponse = {
	ceremonyId: string;
	publicKey: {
		challenge: string;
		rp: { name: string; id: string };
		user: { id: string; name: string; displayName: string };
		pubKeyCredParams: { type: "public-key"; alg: number }[];
		attestation: "none" | "indirect" | "direct" | "enterprise";
		timeout: number;
		excludeCredentials: {
			type: "public-key";
			id: string;
			transports?: ("usb" | "nfc" | "ble" | "smart-card" | "hybrid" | "internal")[];
		}[];
		authenticatorSelection: {
			residentKey?: "required" | "preferred" | "discouraged";
			requireResidentKey?: boolean;
			userVerification?: "required" | "preferred" | "discouraged";
		};
	};
};

export const api = {
	/** M7b1: the owner has seen chat `target` (a bot address or `room:<id>`) up to entry `entryId`; the server never moves the marker back. */
	seen: (target: string, entryId: number): Promise<{ target: string; entryId: number }> =>
		call("POST", "/api/seen", { target, entryId }),
	/** Set or clear the persisted cross-device unread override for `target` without moving `seen_markers`. */
	setUnread: (
		target: string,
		unread: boolean,
	): Promise<{ target: string; markedUnread: boolean }> =>
		call("POST", "/api/unread", { target, unread }),
	bots: async (): Promise<BotInfo[]> => (await call<{ bots: BotInfo[] }>("GET", "/api/bots")).bots,
	/** Just an address, a name and a look: the server gives the bot its starter role and default websites. */
	createBot: (name: string, avatar?: { shape: string; color: number }): Promise<{ bot: BotInfo }> =>
		call("POST", "/api/bots", {
			name,
			...(avatar ? { avatar } : {}),
		}),
	/**
	 * Make a bot from a template file (docs/share-plan.md D12, D13): the file's JSON and, when the person typed another
	 * name in the dialog, that name. 400 carries the server's `error` and `reason`; 409 a name in use. The bot comes back
	 * with no websites, no routines and exactly the file's notes.
	 */
	importTemplate: (
		template: unknown,
		name?: string,
		/** How the file reached this computer — "link" (a published link) or "file" (a chosen file), and the
		 * http(s) origin the link page sat on when the browser saw one. Stored as the bot's `provenance`. */
		from?: { source: "link" | "file"; origin?: string },
	): Promise<{ bot: BotInfo }> =>
		call("POST", "/api/templates/import", {
			template,
			...(name ? { name } : {}),
			...(from?.source ? { source: from.source } : {}),
			...(from?.origin ? { origin: from.origin } : {}),
		}),
	messages: (slug: string, before?: number): Promise<MessagesPage> =>
		call("GET", `${bot(slug)}/messages${before !== undefined ? `?before=${before}` : ""}`),
	searchMessages: (
		query: string,
		options?: { limit?: number; scope?: string; signal?: AbortSignal },
	): Promise<SearchMessagesResponse> => {
		const params = new URLSearchParams({ q: query });
		if (options?.limit !== undefined) params.set("limit", String(options.limit));
		if (options?.scope) params.set("scope", options.scope);
		return call("GET", `/api/search?${params.toString()}`, undefined, options?.signal);
	},
	/** `answers` = the id of the bot's answer whose choices this message picks from (the chat then shows that card as answered). */
	send: (
		slug: string,
		text: string,
		requestId: string,
		mode: "messages" | "steer",
		answers?: number,
		/** Workspace-relative paths the uploads route returned (≤ 5); the text may then be empty. */
		attachments?: readonly string[],
	) =>
		call<{ submissionId: number; requestId: string; status: string; cancelled: number }>(
			"POST",
			`${bot(slug)}/${mode}`,
			{
				text,
				requestId,
				...(answers !== undefined ? { answers } : {}),
				...(attachments && attachments.length > 0 ? { attachments } : {}),
			},
		),
	deleteQueued: (slug: string, id: number) =>
		call<{ ok: true; id: number; outcome: string }>("DELETE", `${bot(slug)}/queue/${id}`),
	steerQueued: (slug: string, id: number) =>
		call<{ ok: true; id: number; outcome: string }>("POST", `${bot(slug)}/queue/${id}/steer`),
	reviewRoutineSuggestion: (slug: string, id: number, requestId: string) =>
		call("POST", `${bot(slug)}/messages`, {
			text: "Review this suggested skill change with me.",
			requestId,
			reviewSuggestion: id,
		}),
	/**
	 * Put one file into the bot's workspace (the composer's "+"): the raw bytes of `file`, its name in `?name=`. The server picks
	 * the final name and answers 201 `{ path, name, size }` (path relative to the workspace); 413 / 400 carry plain words.
	 */
	upload: async (
		slug: string,
		file: Blob & { name: string },
	): Promise<{ path: string; name: string; size: number }> =>
		settle(
			await fetch(`${bot(slug)}/uploads?name=${encodeURIComponent(file.name)}`, {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": file.type || "application/octet-stream" },
				body: file,
			}),
		),
	/**
	 * Put a file the bot already made (a Library image, the lightbox's own) into `uploads/`, the one folder a message may
	 * carry files from (slice 9: Send with the lightbox open attaches its image). The bytes come from the strict file route;
	 * the server picks the stored name, as it does for a picked file.
	 */
	/** `null` = inherit the server's list; `[]` = no egress. The bot must be idle (409 otherwise). */
	setHosts: (slug: string, hosts: string[] | null): Promise<{ bot: BotInfo }> =>
		call("PUT", `${bot(slug)}/hosts`, { hosts }),
	/** Rename, change what it does (About), pin/unpin, hide/show, or change the avatar (`null` = back to the derived look). 409 = the name is taken, 403 = the primary bot can't be pinned or hidden. */
	patchBot: (
		slug: string,
		change: {
			name?: string;
			role?: string;
			responsibility?: BotInfo["responsibility"] | null;
			/** With `role`: the entry id of the role card being applied (the server keeps the old role for it). */
			roleCard?: number;
			pinned?: boolean;
			hidden?: boolean;
			/** M7b1: the notification switch. */
			notify?: boolean;
			/** P4: in front of this bot of the target group; `null` = the end of the group. */
			before?: string | null;
			avatar?: { shape: string; color: number } | null;
			/** Slice 4/5b: the bot's MCP connectors (list-replaces semantics). */
			connectors?: BotConnectorPatch[];
			/** The bot's own Computer rule; `null` = back to following the global rule (lifts an import's floor). */
			computer?: ComputerRule | null;
		},
	): Promise<{ bot: BotInfo }> => call("PATCH", bot(slug), change),
	/**
	 * Save the picture as the bot's avatar: the raw bytes of `image` (a prepared WebP or PNG, `prepareAvatarImage`), typed by its own
	 * `type`. The browser adds `Origin` itself (the CSRF guard). 413 / 415 / 400 carry plain words.
	 */
	uploadAvatar: async (slug: string, image: Blob): Promise<{ bot: BotInfo }> => {
		const answer = await settle<BotInfo | { bot: BotInfo }>(
			await fetch(`${bot(slug)}/avatar`, {
				method: "PUT",
				credentials: "same-origin",
				headers: { "Content-Type": image.type },
				body: image,
			}),
		);
		// The other bot-returning routes answer `{ bot }`; the contract for this one says "the bot entry": take either.
		return "bot" in answer ? answer : { bot: answer };
	},
	/** Whether the bot's VM is running (`none` = the sandbox is off: it works directly on this computer). A read: it never starts a VM. */
	computer: (slug: string): Promise<{ status: string }> => call("GET", `${bot(slug)}/computer`),
	/** The files the bot made in its workspace, newest first (`truncated` when there are more than the server lists). */
	library: (
		slug: string,
	): Promise<{
		files: { path: string; size: number; mtime: string; pinned?: true }[];
		truncated?: boolean;
	}> => call("GET", `${bot(slug)}/library`),
	/**
	 * Pin or unpin one library file (info pane slice 7a): the reply is the bot's whole pin list, which is the state the
	 * panel keeps once it is confirmed. Pinning needs the file to exist; unpinning is idempotent.
	 */
	setPin: (slug: string, path: string, pinned: boolean): Promise<{ pins: string[] }> =>
		call("PUT", `${bot(slug)}/pins`, { path, pinned }),
	/** Permanently delete one regular workspace file and clean up its pin (`DELETE /api/bots/:slug/library/file`). */
	deleteLibraryFile: (slug: string, path: string): Promise<{ ok: true; path: string }> =>
		call("DELETE", `${bot(slug)}/library/file?path=${encodeURIComponent(path)}`),
	/** Hands the primary role to `slug` (`POST /api/primary`). 409 = either bot works (the sentence names it), 404 = unknown bot. The reply is the new primary's slug; the flags move on the refetched list. */
	setPrimary: (slug: string): Promise<{ primary: string }> =>
		call("POST", "/api/primary", { slug }),
	/** Removes the bot (409 while it works, 403 for the primary bot); its files go to the trash folder. */
	deleteBot: (slug: string): Promise<{ ok: true }> => call("DELETE", bot(slug)),
	/** Stops the turn and the bot's background work (ask_bot replies, running routine runs); says what stopped (`POST …/abort`). */
	abort: (slug: string) => call<{ ok: true } & StopSummary>("POST", `${bot(slug)}/abort`),
	reset: (slug: string) => call("POST", `${bot(slug)}/reset`),
	/**
	 * Toggle one of the five fixed reactions on message `id` (P3a). The reply carries the message's list after the change.
	 * A reaction is a document, not an entry, so the SSE stream does not carry it: the caller applies this reply, and the
	 * next timeline load (`GET …/messages`, which embeds the reactions) agrees — also after a server restart.
	 */
	react: (
		slug: string,
		id: number,
		emoji: string,
	): Promise<{ id: number; reactions: ReactionDto[] }> =>
		call("PUT", `${bot(slug)}/reactions`, { id, emoji }),
	routines: (slug: string): Promise<RoutinesInfo> => call("GET", `${bot(slug)}/routines`),
	/** The active count and the queued/running tasks for "Running now" (`GET /api/jobs`). */
	runningNow: (): Promise<RunningNow> => call("GET", "/api/jobs"),
	jobs: async (slug: string): Promise<JobInfo[]> =>
		(await call<{ jobs: JobInfo[] }>("GET", `${bot(slug)}/jobs`)).jobs,
	job: async (slug: string, id: string): Promise<JobInfo> =>
		(await call<{ job: JobInfo }>("GET", job(slug, id))).job,
	stopJob: async (slug: string, id: string): Promise<JobInfo> =>
		(await call<{ job: JobInfo }>("POST", `${job(slug, id)}/stop`, {})).job,
	followUpJob: (
		slug: string,
		id: string,
		message: string,
		requestId: string,
	): Promise<{ ok: true }> => call("POST", `${job(slug, id)}/follow-up`, { message, requestId }),
	jobTranscript: (slug: string, id: string, before?: number): Promise<JobTranscript> =>
		call("GET", `${job(slug, id)}/transcript${before === undefined ? "" : `?before=${before}`}`),
	jobReceipt: async (slug: string, id: string): Promise<RunReceipt> =>
		(await call<{ receipt: RunReceipt }>("GET", `${job(slug, id)}/receipt`)).receipt,
	/** Save the owner's routine permissions or missed-run policy. */
	setRoutineSettings: (
		slug: string,
		id: string,
		patch: { preauth?: RoutinePreauth[]; missedPolicy?: "catch-up" | "skip" | "ask" },
	): Promise<{ routine: RoutineInfo }> =>
		call("PATCH", `${bot(slug)}/routines/${encodeURIComponent(id)}`, patch),
	/** Resolve the pending missed run once. */
	resolveMissedRoutine: (slug: string, id: string, run: boolean): Promise<{ ok: true }> =>
		call("POST", `${bot(slug)}/routines/${encodeURIComponent(id)}/missed`, { run }),
	/** The panel's switch: on resumes the schedule, off pauses it (the same operations the `routine` tool uses). */
	setRoutineEnabled: (
		slug: string,
		id: string,
		enabled: boolean,
	): Promise<{ routine: RoutineInfo }> =>
		call("PATCH", `${bot(slug)}/routines/${encodeURIComponent(id)}`, { enabled }),
	/** Start a test run now; its prompt and answer appear in the chat. */
	testRoutine: (slug: string, id: string): Promise<{ ok: true; text: string }> =>
		call("POST", `${bot(slug)}/routines/${encodeURIComponent(id)}/test`),
	/** Permanently delete a routine and cancel any scheduled tasks. */
	deleteRoutine: (slug: string, id: string): Promise<{ ok: true }> =>
		call("DELETE", `${bot(slug)}/routines/${encodeURIComponent(id)}`),
	/** Read the owner's saved approval mode and Computer rule. */
	permissions: (): Promise<PermissionsInfo> => call("GET", "/api/settings/permissions"),
	/** Add a rule to one list. */
	addPermissionRule: (list: "ask" | "allow", text: string): Promise<PermissionsInfo> =>
		call("POST", "/api/settings/permissions/rules", { list, text }),
	/** Remove a saved rule. */
	removePermissionRule: (id: string): Promise<PermissionsInfo> =>
		call("DELETE", `/api/settings/permissions/rules/${encodeURIComponent(id)}`),
	/** Save only the supplied fields; the response is the saved value, not an optimistic guess. */
	setPermissions: (patch: Partial<PermissionsInfo>): Promise<PermissionsInfo> =>
		call("PUT", "/api/settings/permissions", patch),
	/** This app's server, not the public template listener or a sign-in link. */
	server: (): Promise<ServerInfo> => call("GET", "/api/server"),
	/** Every card still waiting, of every bot and conversation, oldest first ("Needs you", "Waiting for your OK"). */
	pendingApprovals: async (): Promise<ApprovalInfo[]> =>
		(await call<{ approvals: ApprovalInfo[] }>("GET", "/api/approvals")).approvals,
	/** The "Needs you" inbox (issue 29, v2 issue 31): pending asks, snoozed asks and recently resolved cards of every bot. */
	needsYou: async (): Promise<NeedsYouList> => call("GET", "/api/needs-you"),
	/** Finished jobs and scheduled routines the owner has not seen yet ("Done while you were away"). */
	desk: (): Promise<DeskList> => call("GET", "/api/desk"),
	/** Snooze one pending item until `until` (epoch ms) or, when null, until the owner unsnoozes it (issue 31). */
	snoozeNeedsYou: (key: string, until: number | null): Promise<{ ok: true }> =>
		call("POST", "/api/needs-you/snooze", { key, until }),
	/** Bring a snoozed item back now (issue 31); a missing snooze is harmless. */
	unsnoozeNeedsYou: (key: string): Promise<{ ok: true }> =>
		call("POST", "/api/needs-you/unsnooze", { key }),
	/** One bot's decision log, newest first, at most 200 cards (Settings › Permissions). */
	approvalLog: async (slug: string): Promise<ApprovalInfo[]> =>
		(await call<{ approvals: ApprovalInfo[] }>("GET", `${bot(slug)}/approvals`)).approvals,
	/**
	 * The user's answer to a card: Allow once or Deny. Idempotent; a card that was already decided, cancelled or expired
	 * comes back as it is, so the caller shows the returned status, not the one it asked for.
	 */
	decideApproval: (
		slug: string,
		conversation: number,
		id: string,
		decision: "allow" | "deny",
		scope?: "once" | "chat",
	): Promise<ApprovalInfo> =>
		call("POST", `${bot(slug)}/approvals/${encodeURIComponent(id)}`, {
			conversation,
			decision,
			...(scope !== undefined ? { scope } : {}),
		}),
	/** Group chats (G1), oldest first. A server without rooms answers 503: the caller treats it as none. */
	rooms: async (): Promise<RoomInfo[]> =>
		(await call<{ rooms: RoomInfo[] }>("GET", "/api/rooms")).rooms,
	/** 2 to 6 different bots, and an optional name (the server's field is `title`). 400 / 409 (20 rooms) carry plain words. */
	createRoom: (members: string[], title?: string): Promise<{ room: RoomInfo }> =>
		call("POST", "/api/rooms", { members, ...(title ? { title } : {}) }),
	/** Rename a group chat or add/remove active members (keeping 1..6 active members). */
	patchRoom: (
		id: string,
		patch: { title?: string; addMembers?: string[]; removeMembers?: string[] },
	): Promise<{ room: RoomInfo }> => call("PATCH", room(id), patch),
	roomMessages: (id: string, before?: number): Promise<RoomMessagesPage> =>
		call("GET", `${room(id)}/messages${before !== undefined ? `?before=${before}` : ""}`),
	/** The user's message: 202; 409 while 3 already wait ("The bots are still working…") or when no bot is left. */
	sendRoom: (id: string, text: string, requestId: string) =>
		call("POST", `${room(id)}/messages`, { text, requestId }),
	/** Stop the running answer and the ones waiting; the bots' own chats are left alone. */
	stopRoom: (id: string) => call("POST", `${room(id)}/stop`),
	/** Delete the group chat; the bots and their own chats stay. */
	deleteRoom: (id: string): Promise<{ ok: true }> => call("DELETE", room(id)),
	timezone: (): Promise<TimezoneInfo> => call("GET", "/api/settings/timezone"),
	webSearch: (): Promise<WebSearchInfo> => call("GET", "/api/settings/web-search"),
	/** Set a search provider; a supplied key is write-only. */
	setWebSearch: (config: {
		provider: NonNullable<WebSearchInfo["provider"]>;
		searxngUrl?: string;
		apiKey?: string;
	}): Promise<WebSearchInfo> => call("PUT", "/api/settings/web-search", config),
	/** Return to built-in search and remove saved provider keys. */
	clearWebSearch: (): Promise<WebSearchInfo> => call("DELETE", "/api/settings/web-search"),
	/** Set the owner's time zone (an IANA name); every enabled routine moves to it. 400 for an unknown name. */
	setTimezone: (timezone: string): Promise<TimezoneInfo> =>
		call("PUT", "/api/settings/timezone", { timezone }),
	/** Back to auto-detect: routines follow this computer's time zone again. */
	autoTimezone: (): Promise<TimezoneInfo> => call("PUT", "/api/settings/timezone", { auto: true }),
	/** Approximate location used in chat prompts and search localization. */
	location: (): Promise<LocationInfo> => call("GET", "/api/settings/location"),
	/** Save or clear the owner's approximate location. */
	setLocation: (patch: { city?: string | null; country?: string | null }): Promise<LocationInfo> =>
		call("PUT", "/api/settings/location", patch),
	/** Quiet hours setting (OFF by default; defers external phone alerts). */
	quietHours: (): Promise<QuietHoursInfo> => call("GET", "/api/settings/quiet-hours"),
	/** Global routine kill switch state across all bots. */
	routinesPause: (): Promise<RoutinesPauseInfo> => call("GET", "/api/settings/routines"),
	/** Toggle global routine pause across all bots without modifying individual switches. */
	setRoutinesPause: (paused: boolean): Promise<RoutinesPauseInfo> =>
		call("PUT", "/api/settings/routines", { paused }),
	/** Save quiet hours toggle or HH:MM window. */
	setQuietHours: (patch: {
		enabled?: boolean;
		start?: string;
		end?: string;
	}): Promise<QuietHoursInfo> => call("PATCH", "/api/settings/quiet-hours", patch),
	/**
	 * What the bot staged for sharing, what is published under a link, whether a public address exists, and the server's
	 * "might be personal" lint (docs/share-plan.md D7, D10, slice S3). The card and View Details read this and nothing else.
	 */
	shareState: (slug: string): Promise<ShareState> => call("GET", `${bot(slug)}/share`),
	/** Stage a fresh shareable template draft directly from the bot's server state (never publishes). */
	stageShare: (slug: string, body?: Record<string, unknown>): Promise<ShareState> =>
		call("POST", `${bot(slug)}/share/stage`, body ?? {}),
	/**
	 * Publish the draft (the user's own action, D8): exactly the memories to leave out, the hash the owner reviewed, and an
	 * optional author. 409 carries a `reason` — no public address, already published, or a draft that changed meanwhile.
	 */
	publishShare: (slug: string, body: SharePublishBody): Promise<ShareState> =>
		call("POST", `${bot(slug)}/share/publish`, body),
	/** Update the live link to this draft (it keeps the same id, D4). */
	updateShare: (slug: string, body: SharePublishBody): Promise<ShareState> =>
		call("PUT", `${bot(slug)}/share`, body),
	/** Turn the public link off (publishing again later makes a new one). */
	deleteShare: (slug: string): Promise<ShareState> => call("DELETE", `${bot(slug)}/share`),
	/** The owner's MCP servers, and each bot's connector states (docs/connectors-design.md slice 4). */
	connectorServers: (): Promise<ConnectorServersInfo> => call("GET", "/api/connectors/servers"),
	/** Retry one unavailable connector (`server`) or all unavailable connectors of bot `slug`. */
	retryConnectors: (slug: string, server?: string): Promise<{ statuses: ConnectorStatusInfo[] }> =>
		call("POST", `${bot(slug)}/connectors/retry`, server === undefined ? {} : { server }),
	/** The owner's one Google client (docs/google-design.md D6): the id and the last 4 characters, never the secret. */
	googleClient: (): Promise<GoogleClientInfo> => call("GET", "/api/connectors/google-client"),
	/**
	 * Save it: the two fields, or Google's downloaded file as it was parsed (`{ web: { … } }`). Every check runs on the
	 * server before anything is stored, so a refused value disconnects nothing; a changed client id disconnects the four
	 * apps. The answer is `googleClient()`'s shape plus which apps were disconnected.
	 */
	saveGoogleClient: (
		body: { clientId: string; clientSecret: string } | { web: unknown } | { installed: unknown },
	): Promise<GoogleClientInfo> => call("PUT", "/api/connectors/google-client", body),
	/** Forget the client and disconnect the four apps (their refresh tokens belong to the old client). */
	clearGoogleClient: (): Promise<GoogleClientInfo> =>
		call("DELETE", "/api/connectors/google-client"),
	/** Test connection: the one setup check (`google-setup.ts`) the doctor script answers with too. */
	googleSetupCheck: (): Promise<GoogleSetupCheck> =>
		call("POST", "/api/connectors/google-client/check", {}),
	/**
	 * Add a server (nothing is contacted): `url` is https, or http on this computer; `kind` is how the secret is sent.
	 * `allowPrivate` is the owner's own acceptance of an IP-literal address, and is only ever sent after that refusal.
	 */
	addConnectorServer: (body: {
		name: string;
		url: string;
		kind: "bearer" | "api-key";
		header?: string;
		allowPrivate?: true;
	}): Promise<{ server: ConnectorServerInfo }> => call("POST", "/api/connectors/servers", body),
	/** Remove a server the owner added, with its stored secrets (409 while a bot still uses it). */
	removeConnectorServer: (server: string): Promise<{ removed: string }> =>
		call("DELETE", `/api/connectors/servers/${encodeURIComponent(server)}`),
	/** A server's tools for one account: 409 when the account has no usable credential, 502 when it cannot be reached. */
	connectorTools: (server: string, account: string): Promise<ConnectorCatalog> =>
		call(
			"GET",
			`/api/connectors/servers/${encodeURIComponent(server)}/tools?account=${encodeURIComponent(account)}`,
		),
	/** Store the secret for one account: the answer says which account, and never the value. */
	putConnectorCredential: (
		server: string,
		account: string,
		secret: string,
	): Promise<{ server: string; account: string; stored: true }> =>
		call(
			"PUT",
			`/api/connectors/credentials/${encodeURIComponent(server)}/${encodeURIComponent(account)}`,
			{ secret },
		),
	/** Forget one account's secret (404 when nothing is stored). */
	deleteConnectorCredential: (
		server: string,
		account: string,
	): Promise<{ server: string; account: string; removed: true }> =>
		call(
			"DELETE",
			`/api/connectors/credentials/${encodeURIComponent(server)}/${encodeURIComponent(account)}`,
		),
	/** Begin signing in to a catalog app: the answer says where to send this tab. */
	startConnectorOAuth: (presetId: string, account?: string): Promise<ConnectorOAuthStart> =>
		call("POST", "/api/connectors/oauth/start", {
			presetId,
			...(account !== undefined && account !== "default" ? { account } : {}),
		}),
	/** Forget an app account's sign-in (the bots' own choices are kept). */
	disconnectConnectorOAuth: (
		presetId: string,
		account = "default",
	): Promise<{ disconnected: true }> =>
		call(
			"DELETE",
			`/api/connectors/oauth/accounts/${encodeURIComponent(presetId)}/${encodeURIComponent(account)}`,
		),
	availableModels: (): Promise<{ groups: ModelGroup[] }> =>
		call("GET", "/api/settings/models/available"),
	listCustomProviders: (): Promise<{ providers: CustomProviderView[] }> =>
		call("GET", "/api/settings/models/custom"),
	createCustomProvider: (input: {
		id?: string;
		name: string;
		api: CustomProviderApi;
		baseUrl: string;
		apiKey?: string;
		models: CustomProviderModel[];
	}): Promise<{ provider: CustomProviderView }> =>
		call("POST", "/api/settings/models/custom", input),
	updateCustomProvider: (
		id: string,
		input: {
			name: string;
			api: CustomProviderApi;
			baseUrl: string;
			apiKey?: string;
			clearKey?: boolean;
			models: CustomProviderModel[];
		},
	): Promise<{ provider: CustomProviderView }> =>
		call("PUT", `/api/settings/models/custom/${encodeURIComponent(id)}`, input),
	deleteCustomProvider: (id: string): Promise<{ ok: true }> =>
		call("DELETE", `/api/settings/models/custom/${encodeURIComponent(id)}`),
	discoverCustomProviderModels: (input: {
		api: CustomProviderApi;
		baseUrl: string;
		apiKey?: string;
		providerId?: string;
	}): Promise<{ models: CustomProviderModel[] }> =>
		call("POST", "/api/settings/models/custom/discover", input),
	defaultModel: (): Promise<{ model: ModelRef | null }> =>
		call("GET", "/api/settings/default-model"),
	setDefaultModel: (model: ModelRef): Promise<{ model: ModelRef }> =>
		call("PUT", "/api/settings/default-model", model),
	/** 400 = not available, 409 = the bot is busy. */
	setBotModel: (slug: string, model: ModelRef): Promise<{ bot: BotInfo }> =>
		call("PUT", `${bot(slug)}/model`, model),
	/** Set or clear (`null`) the bot's default model for future background jobs and routines. */
	setBotJobModel: (slug: string, model: ModelRef | null): Promise<{ bot: BotInfo }> =>
		call("PUT", `${bot(slug)}/job-model`, model === null ? { model: null } : model),
	subscriptions: (): Promise<{ providers: ProviderRow[] }> =>
		call("GET", "/api/settings/subscriptions"),
	startLogin: (
		id: string,
		kind: "subscription" | "api_key" = "subscription",
	): Promise<LoginState> =>
		call("POST", `/api/settings/subscriptions/${encodeURIComponent(id)}/login`, { kind }),
	loginState: (id: string, loginId: string): Promise<LoginState> =>
		call(
			"GET",
			`/api/settings/subscriptions/${encodeURIComponent(id)}/login/${encodeURIComponent(loginId)}`,
		),
	loginInput: (id: string, loginId: string, value: string): Promise<LoginState> =>
		call(
			"POST",
			`/api/settings/subscriptions/${encodeURIComponent(id)}/login/${encodeURIComponent(loginId)}/input`,
			{ value },
		),
	cancelLogin: (id: string, loginId: string): Promise<LoginState> =>
		call(
			"DELETE",
			`/api/settings/subscriptions/${encodeURIComponent(id)}/login/${encodeURIComponent(loginId)}`,
		),
	saveProviderKey: (id: string, key: string, replace?: boolean): Promise<{ ok: true }> =>
		call<{ ok: true }>("PUT", `/api/settings/subscriptions/${encodeURIComponent(id)}/key`, {
			key,
			...(replace ? { replace: true } : {}),
		}).then((res) => {
			clearVoiceStatusCache();
			return res;
		}),
	signOutProvider: (id: string): Promise<{ ok: true }> =>
		call<{ ok: true }>("DELETE", `/api/settings/subscriptions/${encodeURIComponent(id)}`).then(
			(res) => {
				clearVoiceStatusCache();
				return res;
			},
		),
	/** Read-only preview of providers found in ~/.pi/agent/auth.json (no secrets). */
	previewPiAuthImport: (): Promise<PiAuthImportPreview> =>
		call("GET", "/api/settings/subscriptions/import-pi"),
	/** Import selected literal API keys from ~/.pi/agent/auth.json (read-only on source). */
	importPiAuth: (providerIds: readonly string[]): Promise<PiAuthImportResult> =>
		call<PiAuthImportResult>("POST", "/api/settings/subscriptions/import-pi", {
			providerIds,
		}).then((res) => {
			clearVoiceStatusCache();
			return res;
		}),
	/** Settings › Vault: every item, never a password or a value. */
	vault: (): Promise<{ items: VaultItem[] }> => call("GET", "/api/vault"),
	/** Add a login (the password goes in only). */
	addLogin: (login: LoginDraft): Promise<{ item: VaultItem }> =>
		call("POST", "/api/vault/logins", login),
	/** Change a login; an empty password keeps the stored one. */
	updateLogin: (id: string, login: LoginDraft): Promise<{ item: VaultItem }> =>
		call("PUT", `/api/vault/logins/${encodeURIComponent(id)}`, login),
	/** Save (or replace) an "Other" secret by name. */
	putSecret: (name: string, value: string): Promise<{ item: VaultItem }> =>
		call("PUT", `/api/vault/secrets/${encodeURIComponent(name)}`, { value }),
	/** Save a payment card. Only masked metadata comes back. */
	addVaultCard: (card: CardFields): Promise<{ item: VaultItem }> =>
		call("POST", "/api/vault/cards", card),
	/** Save contact info. Only its label and item metadata come back. */
	addVaultContact: (contact: ContactFields): Promise<{ item: VaultItem }> =>
		call("POST", "/api/vault/contacts", contact),
	/** Save the chosen login fields from a local CSV preview. */
	importVaultLogins: (logins: Omit<LoginDraft, "hints">[]): Promise<VaultImportResult> =>
		call("POST", "/api/vault/logins/import", { logins }),
	/** Forget a Vault item. */
	deleteVaultItem: (id: string): Promise<{ id: string; removed: true }> =>
		call("DELETE", `/api/vault/items/${encodeURIComponent(id)}`),
	memory: (): Promise<MemoryInfo> => call("GET", "/api/memory"),
	/** Add pasted notes to shared memory, after server-side validation. */
	importMemory: (text: string): Promise<{ added: number }> => call("POST", "/api/memory", { text }),
	/** Add one memory note in `"shared"` or `<botSlug>` scope. */
	createMemoryNote: (scope: string, text: string, until?: string | null): Promise<{ note: Note }> =>
		call("POST", "/api/memory/notes", {
			scope,
			text,
			...(until !== undefined ? { until } : {}),
		}),
	/** Update an existing memory note's text and/or `until` (`null` or `""` clears expiry). */
	updateMemoryNote: (
		scope: string,
		id: string,
		patch: { text?: string; until?: string | null },
	): Promise<{ note: Note }> =>
		call(
			"PATCH",
			`/api/memory/notes/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`,
			patch,
		),
	/** Permanently delete a memory note from durable storage. */
	deleteMemoryNote: (scope: string, id: string): Promise<{ ok: true }> =>
		call("DELETE", `/api/memory/notes/${encodeURIComponent(scope)}/${encodeURIComponent(id)}`),
	/** List all bundled, shared, and per-bot skills. */
	skillsLibrary: (): Promise<SkillsLibraryInfo> => call("GET", "/api/skills?include=all"),
	/** Read one skill's metadata and raw `SKILL.md` content for a specific scope. */
	skillDetail: (scope: string, name: string): Promise<SkillDetailInfo> =>
		call("GET", `/api/skills/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`),
	/** Create or update a shared or per-bot skill. */
	saveSkill: (
		scope: string,
		name: string,
		payload: { content: string } | { description: string; body: string },
	): Promise<SkillDetailInfo> =>
		call("PUT", `/api/skills/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`, payload),
	/** Delete a shared or per-bot skill. */
	deleteSkill: (scope: string, name: string): Promise<{ ok: true }> =>
		call("DELETE", `/api/skills/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`),
	usage: (): Promise<UsageInfo> => call("GET", "/api/usage"),
	usageReport: (from?: string): Promise<UsageReport> =>
		call(
			"GET",
			from === undefined
				? "/api/usage/report"
				: `/api/usage/report?from=${encodeURIComponent(from)}`,
		),
	spendLimit: (): Promise<SpendLimitInfo> => call("GET", "/api/settings/spend-limit"),
	setSpendLimit: (monthlyUsd: number | null): Promise<SpendLimitInfo> =>
		call("PUT", "/api/settings/spend-limit", { monthlyUsd }),
	botSpendLimit: (slug: string): Promise<BotSpendLimitInfo> =>
		call("GET", `/api/bots/${encodeURIComponent(slug)}/spend-limit`),
	setBotSpendLimit: (slug: string, weeklyUsd: number | null): Promise<BotSpendLimitInfo> =>
		call("PUT", `/api/bots/${encodeURIComponent(slug)}/spend-limit`, { weeklyUsd }),
	botContext: (slug: string): Promise<BotContextInfo> => call("GET", `${bot(slug)}/context`),
	compactBot: (slug: string, requestId: string): Promise<CompactResponse> =>
		call("POST", `${bot(slug)}/compact`, { requestId }),
	secureAccess: (): Promise<SecureAccessInfo> => call("GET", "/api/secure-access"),
	secureAccessOn: (): Promise<SecureAccessInfo> => call("POST", "/api/secure-access/on", {}),
	secureAccessOff: (): Promise<SecureAccessInfo> => call("POST", "/api/secure-access/off", {}),
	secureAccessHandoff: (): Promise<{ url: string }> =>
		call("POST", "/api/secure-access/handoff", {}),
	/** Voice (M8): current preference and available server transcription engines. */
	voiceStatus: (): Promise<VoiceStatusInfo> => {
		if (voiceStatusInflight) return voiceStatusInflight;
		const epoch = voiceStatusEpoch;
		const req = call<VoiceStatusInfo>("GET", "/api/voice")
			.then((info) => (epoch === voiceStatusEpoch ? rememberVoiceStatus(info) : info))
			.finally(() => {
				if (voiceStatusInflight === req) voiceStatusInflight = undefined;
			});
		voiceStatusInflight = req;
		return req;
	},
	/** Save the preferred voice engine (`auto`, local, cloud, or `browser`). */
	setVoiceEngine: (engine: VoiceStatusInfo["engine"]): Promise<VoiceStatusInfo> =>
		call<VoiceStatusInfo>("PUT", "/api/voice", { engine }).then(rememberVoiceStatus),
	/** Save the owner's preferred Live Voice provider (`openai` or `google`). */
	setLiveProvider: (liveProvider: "openai" | "google"): Promise<VoiceStatusInfo> =>
		call<VoiceStatusInfo>("PUT", "/api/voice", { liveProvider }).then(rememberVoiceStatus),
	/** Save the owner's chosen Live voice (global default and optional per-bot override). */
	setLiveVoice: (
		voice: string,
		botSlug?: string,
		provider?: "openai" | "google",
	): Promise<VoiceStatusInfo> =>
		call<VoiceStatusInfo>("PUT", "/api/voice", {
			...(provider === "openai" ? { openaiLiveVoice: voice } : { liveVoice: voice }),
			...(botSlug ? { botSlug } : {}),
		}).then(rememberVoiceStatus),
	/** Synthesize a short audio sample of one prebuilt Live voice. */
	previewLiveVoice: (
		voice: string,
		lang?: string,
		signal?: AbortSignal,
		provider?: "openai" | "google",
	): Promise<VoicePreviewResult> =>
		call(
			"POST",
			"/api/voice/live/preview",
			{ voice, ...(lang ? { lang } : {}), ...(provider ? { provider } : {}) },
			signal,
		),
	/** Transcribe a recorded audio clip on the server (`POST /api/voice/transcribe`). */
	transcribeVoice: async (
		audio: Blob,
		opts: { lang?: string; engine?: string; signal?: AbortSignal } = {},
	): Promise<VoiceTranscribeResult> => {
		const params = new URLSearchParams();
		if (opts.lang) params.set("lang", opts.lang);
		if (opts.engine) params.set("engine", opts.engine);
		const qs = params.toString();
		return settle(
			await fetch(`/api/voice/transcribe${qs ? `?${qs}` : ""}`, {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": audio.type || "audio/webm" },
				body: audio,
				...(opts.signal ? { signal: opts.signal } : {}),
			}),
		);
	},
	logout: () =>
		call("POST", "/api/logout").finally(() => {
			clearVoiceStatusCache();
		}),
	/** Sign out everywhere: every session on the server ends, this browser's included. */
	revokeAllSessions: () =>
		call("POST", "/api/sessions/revoke-all").finally(() => {
			clearVoiceStatusCache();
		}),
	/** Live signed-in devices (safe summaries only; never contains cookies or nonces). */
	listSessions: () => call<{ sessions: SessionInfo[] }>("GET", "/api/sessions"),
	/** Issue a fresh one-time sign-in link on the configured external HTTPS address. */
	sessionHandoff: (): Promise<{ url: string; address: string }> =>
		call("POST", "/api/sessions/handoff", {}),
	/** Sign out one device session by its SHA-256 id. */
	revokeSession: (id: string) =>
		call<{ ok: boolean; signedOut: boolean }>(
			"DELETE",
			`/api/sessions/${encodeURIComponent(id)}`,
		).then((result) => {
			if (result.signedOut) clearVoiceStatusCache();
			return result;
		}),
	/** List saved WebAuthn passkeys and whether this address supports passkeys. */
	listPasskeys: () => call<PasskeysResponse>("GET", "/api/passkeys"),
	/** Request WebAuthn registration options bound to the current session and address. */
	passkeyRegisterOptions: () =>
		call<PasskeyRegisterOptionsResponse>("POST", "/api/passkeys/register/options", {}),
	/** Verify and store a newly created WebAuthn passkey. */
	passkeyRegisterVerify: (payload: Record<string, unknown>) =>
		call<{ passkey: PasskeyInfo }>("POST", "/api/passkeys/register/verify", payload),
	/** Remove one saved WebAuthn passkey by its SHA-256 id. */
	deletePasskey: (id: string) =>
		call<{ ok: boolean }>("DELETE", `/api/passkeys/${encodeURIComponent(id)}`),
};

const VOICE_STATUS_TTL_MS = 30_000;
let voiceStatusEpoch = 0;
let voiceStatusCache: { info: VoiceStatusInfo; at: number } | undefined;
let voiceStatusInflight: Promise<VoiceStatusInfo> | undefined;

function rememberVoiceStatus(info: VoiceStatusInfo): VoiceStatusInfo {
	voiceStatusCache = { info, at: Date.now() };
	return info;
}

/** Return the last cached `GET /api/voice` status and whether it is older than the 30s TTL. */
export function peekVoiceStatus(
	now = Date.now(),
): { info: VoiceStatusInfo; stale: boolean } | undefined {
	if (!voiceStatusCache) return undefined;
	return { info: voiceStatusCache.info, stale: now - voiceStatusCache.at >= VOICE_STATUS_TTL_MS };
}

/** Clear the in-memory voice status cache (used on sign-out, provider changes, and tests). */
export function clearVoiceStatusCache(): void {
	voiceStatusEpoch += 1;
	voiceStatusCache = undefined;
	voiceStatusInflight = undefined;
}

/** Best-effort background prefetch of `GET /api/voice` so the first mic click never waits on a round-trip. */
export function prefetchVoiceStatus(): void {
	if (typeof fetch !== "function") return;
	const hit = peekVoiceStatus();
	if (hit && !hit.stale) return;
	if (voiceStatusInflight) return;
	void api.voiceStatus().catch(() => {});
}
