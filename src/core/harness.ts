// Opening the durable Harness on SQLite with pi-bot's registry and environment.
import { lookup } from "node:dns/promises";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type {
	Conversation,
	ConversationId,
	ConversationRetryPolicy,
	ConversationStreamOptions,
	Extension,
	Harness as HarnessType,
	SetTimer,
} from "@earendil-works/pi-durable";
import { configure, createRegistry, Harness } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createBashTool, createCodingTools } from "@earendil-works/pi-durable/tools";
import { assertSandboxSupported, parseAllowHosts } from "../sandbox/env.ts";
import { acquireDiskLock, guestEnv } from "../sandbox/lib.ts";
import { prepareRunFolder, runDirectory, runFiles, sealRunFolder } from "../sandbox/run-folders.ts";
import { createAppDesigner } from "./app-designer.ts";
import { type AppPackStore, createAppPackStore } from "./app-packs.ts";
import { type Approvals, createApprovals } from "./approvals.ts";
import { createBotBashMutex } from "./bot-bash-mutex.ts";
import { createBotDesigner } from "./bot-designer.ts";
import { BotEnvs, type ComputerStatus, DEFAULT_MAX_RUNNING_VMS } from "./bot-envs.ts";
import {
	botBySlug,
	ensurePrimaryBot,
	primarySlug,
	registerImageToolAvailability,
	setBotModel,
	syncAllBotToolsIn,
} from "./bots.ts";
import { type Browser, type BrowserOptions, createBrowser } from "./browser.ts";
import { createBrowserSessionStore } from "./browser-sessions.ts";
import { ChatRecall } from "./chat-recall.ts";
import { createConnectorVault } from "./connector-vault.ts";
import { type Connectors, type ConnectorsOptions, createConnectors } from "./connectors.ts";
import { DEFAULT_BOT_COMPACTION } from "./context-info.ts";
import { type CookieJar, createCookieJar } from "./cookie-jar.ts";
import { watchTurnFailures } from "./failure-log.ts";
import { Identity } from "./identity.ts";
import { createImageGen, type ImageGenOptions } from "./image-gen.ts";
import { createJobs, type Jobs } from "./jobs.ts";
import { Lead } from "./lead.ts";
import type { LibraryRoots } from "./library.ts";
import {
	approveQuarantinedMemory,
	createMemoryExtension,
	rejectQuarantinedMemory,
} from "./memory.ts";
import { createMessageSearch, type MessageSearch } from "./message-search.ts";
import type { ModelChoice } from "./models.ts";
import { pickModel } from "./models.ts";
import { createNativeSearch } from "./native-search.ts";
import { createNotifications, type Notifications, roomTarget } from "./notify.ts";
import { type Notifier, parseApprovalNotifyDelayMs, parseNotifyDelayMs } from "./notify-policy.ts";
import { registerPermissionsSync } from "./permissions-store.ts";
import { createProviderQuota, type ProviderQuota, withQuotaObserver } from "./provider-quota.ts";
import {
	createPush,
	type Push,
	type PushOptions,
	parsePushHosts,
	parsePushSubject,
} from "./push.ts";
import { Reactions } from "./reactions.ts";
import { logHarnessReports } from "./report-log.ts";
import { Responsibility } from "./responsibility.ts";
import type { RoutinesPausedState } from "./routine-store.ts";
import { getDefaultModel } from "./routine-store.ts";
import type { Routines } from "./routines.ts";
import { createRoutines } from "./routines.ts";
import { createRuleJudge } from "./rule-judge.ts";
import { withCommandReceipt } from "./run-receipt.ts";
import { openRunTrace, pruneTrace, type RunTrace, traceEnabled } from "./run-trace.ts";
import { createSkills, type Skills } from "./skills.ts";
import { registerStopApprovals } from "./stop-all.ts";
import { createTeam } from "./team.ts";
import { createUsage, type Usage } from "./usage.ts";
import { UsageLedger } from "./usage-ledger.ts";
import { createVaultItems, type VaultItems } from "./vault-items.ts";
import { createVaultLogin } from "./vault-login.ts";
import { createWeb, type Web, type WebOptions } from "./web.ts";
import { createWorkspaceMediaExtension } from "./workspace-media.ts";

const ctx = BACKGROUND_CONTEXT;

export type BotHarness = {
	harness: HarnessType;
	/** The FIRST bot's conversation: the reserved root, owned by slug `pi` forever (bots.ts `ROOT_SLUG`). */
	root: Conversation;
	/**
	 * Make `extension` available to conversations that select it, without changing what any bot is offered: the default
	 * selection is pinned to the baseline (`Settings.extensions`), so a later MCP connector or codemode extension reaches
	 * no bot until it is added to that bot's conversations (docs/connectors-design.md, decision A).
	 */
	addExtension(extension: Extension): void;
	/**
	 * The bot that held the primary role when the harness opened (`pibot.primary`, bots.ts `primarySlug`) and its own
	 * conversation: where the CLI starts. Never the root after the role moved on (and the root may belong to a deleted
	 * bot). Not updated by a swap: callers that need the current pointer read `primarySlug(harness)`.
	 */
	initialPrimary: { slug: string; conversation: Conversation };
	dataDir: string;
	stateDir: string;
	/** Parent of the per-bot workspaces: bot `<slug>` works in `<workspace>/<slug>` (`workspaceFor`). */
	workspace: string;
	/** Whether the coding tools run in per-bot Gondolin sandbox VMs. */
	sandboxed: boolean;
	/** Host directory behind `/workspace` of bot `slug`. */
	workspaceFor(slug: string): string;
	/** The bot's workspace and run mount as seen by owner-facing file APIs. */
	libraryRootsFor(slug: string): LibraryRoots;
	/** The global egress allowlist (`PI_BOT_ALLOW_HOSTS`): what a bot without its own `allowHosts` gets. */
	allowHosts: readonly string[];
	/**
	 * Close the bot's cached environment (waits until its VM launcher is gone) so the next tool call builds a new one
	 * — with the bot's current allowlist. Use `setBotAllowHosts` (bots.ts), which also writes the registry.
	 */
	invalidateEnv(slug: string): Promise<void>;
	/** Whether bot `slug`'s computer is running (`BotEnvs.status`): never creates or boots an environment. */
	computerStatus(slug: string): ComputerStatus;
	/** The execution environment `conversationId` runs in (its bot's); throws for an unbound conversation. */
	envFor(conversationId: ConversationId): Promise<ExecutionEnv>;
	/** The harness clock (epoch ms): the time stamped on every user message (user-input.ts). */
	now(): number;
	/** Routine operations for callers other than the `routine` tool (a UI later, tests): see routines.ts. */
	routines: Routines;
	/** Isolated background job operations (Jobs S2). */
	jobs: Jobs;
	/** M5 skills: shared + per-bot SKILL.md library, on-demand reading, and owner-approved proposals. */
	skills: Skills;
	/** P0-6 web tools: server-side `web_search` and `web_fetch` with SSRF, provenance, and vault-backed search config. */
	web: Web;
	/** P2-2 browser tool: server-side headless Chrome via Raw CDP + in-process DNS-pinned SSRF proxy. */
	browser: Browser;
	/** The owner's Vault (Settings › Vault); views contain only display metadata. */
	vault: VaultItems;
	/** Session cookies of Vault sign-ins (memory only): dropped for a site when its login is changed or removed. */
	cookies: CookieJar;
	/**
	 * M3b approvals: the egress cards, the one-shot grants the sandbox launcher reads, and the user's decision
	 * (approvals.ts), and since slice 2 the connector tool cards and their own one-shot grants (connector-grants.ts). No UI
	 * or route uses the connector cards yet.
	 */
	approvals: Approvals;
	/** Disk-backed App Pack registry (bundled `apps/` + custom `<dataDir>/apps/` with SHA-256 approval pins). */
	appPacks: AppPackStore;
	/**
	 * MCP connectors (docs/connectors-design.md slice 2, connectors.ts): the code mode extension, the per-bot tool
	 * extensions that carry the gate hook, the MCP clients, and `catalog`/`restore`. A bot gets one through
	 * `setBotConnectors` (bots.ts), which selects it per conversation.
	 */
	connectors: Connectors;
	/** M7b1: the owner's seen markers and the "needs you" decision (notify.ts). Events go to `notifier` (no-op until M7b2). */
	notifications: Notifications;
	/** M7b2: the Web Push key, subscriptions and sender (push.ts); it is the notifier unless one is given. */
	push: Push;
	/** Derived FTS5 cross-bot and group-chat message search index (`<stateDir>/search.sqlite`, excluded from backup). */
	search: MessageSearch;
	/** Usage & Billing: the usage ledger, the weekly report and the monthly spend limit for API keys (usage.ts). */
	usage: Usage;
	/** Passive per-provider rate-limit quota snapshots captured from HTTP response headers (provider-quota.ts). */
	quota: ProviderQuota;
	/** Billing mode and display labels for a model provider (never returns credentials). */
	providerBilling(provider: string): Promise<{
		billing: "plan" | "api";
		providerLabel?: string;
		planLabel?: string;
	}>;
	/** Change the owner's time zone (IANA name); every enabled routine of every bot is rescheduled in it (routines.ts). */
	setOwnerTimezone(zone: string): Promise<string>;
	/** Pause all routines across all bots without modifying individual `enabled` flags. */
	pauseAllRoutines(reason?: string): Promise<RoutinesPausedState>;
	/** Resume all routines that remain individually enabled across all bots. */
	resumeAllRoutines(): Promise<number>;
	/** Whether this run records a trace right now (run-trace.ts): false when the switch is off, and false again once a write failure stopped the recorder mid-run. */
	traceActive(): boolean;
	/** True when the switch was on at startup and the recorder failed to open or stopped due to a write failure. */
	traceStopped(): boolean;
	/** Closed baseline tool names registered at startup (before connectors); used as the Layer-2 allowlist when reading traces. */
	traceTools: ReadonlySet<string>;
	/** Read-only model limits for a configured model reference (never returns credentials). */
	modelInfo(ref: {
		provider: string;
		modelId: string;
	}): { contextWindow?: number; maxTokens?: number } | undefined;
	/** Re-check image provider availability and update `generate_image` tool gating across all bots. */
	refreshImageTools(): Promise<boolean>;
	/** Closes the harness, then every bot's environment (VM + launcher); idempotent like `harness.close`. */
	close(): Promise<void>;
};

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** State directory: `$PI_BOT_DATA`, else `./data`. */
export function botDataDir(): string {
	return process.env.PI_BOT_DATA || path.join(process.cwd(), "data");
}

/** Provider-level stream retry defaults (`pi-durable/dist/harness/types.d.ts:608-624`): enables `pi-ai` `Retry-After` waits up to 60s on 429/529/5xx. */
export const DEFAULT_BOT_STREAM_OPTIONS: ConversationStreamOptions = {
	maxRetries: 2,
	maxRetryDelayMs: 60_000,
};

/** Durable generation retry defaults (`pi-durable/dist/harness/types.d.ts:626-631`): 5 attempts (4s→8s→16s→32s→60s = 120s durable backoff). */
export const DEFAULT_BOT_RETRY_POLICY: Partial<ConversationRetryPolicy> = {
	maxRetries: 5,
	baseDelayMs: 4_000,
	maxAgentDelayMs: 60_000,
};

/** The only environment variables the bash tool passes to commands (no inheritance of the host env). */
const SHELL_ENV_ALLOW_LIST = ["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TMPDIR", "USER", "SHELL"];

function shellEnvAllowList(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of SHELL_ENV_ALLOW_LIST) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/**
 * The coding tools with a bash tool that does not inherit the host environment. Sandboxed tools
 * run with the guest's fixed environment (a host-derived allow-list would leak host PATH/HOME/
 * TMPDIR/... into the guest and break commands like mktemp); host tools get the host allow-list.
 */
function hardenedCodingTools(sandboxed: boolean, images?: ImageProcessor): Extension {
	// `images`: the read tool then turns a photo upright and shrinks it to the model's 2000×2000 limit instead of
	// refusing it (pi-images WASM, ~18 MiB peak with idle release; pi-durable's processor).
	const coding = createCodingTools({ images });
	return {
		...coding,
		tools: (coding.tools ?? []).map((tool) =>
			withCommandReceipt(
				tool.name === "bash"
					? createBashTool({
							prepare: (execution) => {
								execution.inheritEnv = false; // ShellExecOptions.inheritEnv, honored by the environment's exec()
								execution.env = sandboxed ? guestEnv() : shellEnvAllowList();
							},
						})
					: tool,
			),
		),
	};
}

/**
 * Open the Harness over `<dataDir>/state/pibot.sqlite` with CodingTools + the memory/team extensions; ensure the root
 * conversation has a model (`root()` applies `agent` only on first creation, so a restart configures here); then
 * `harness.resume()`. `beforeResume` runs between the model check and `resume()`, so a caller can attach its watch
 * before interrupted work continues.
 *
 * The first bot (slug `pi`, the root conversation) is registered before `beforeResume`/`resume()`; the primary ROLE
 * (`pibot.primary`, bots.ts) is a pointer that may name another bot since 2026-11-19. Every
 * conversation runs in its bot's environment (`HarnessOptions.env` → binding → one cached env per bot, bots.ts /
 * bot-envs.ts).
 *
 * Tools run sandboxed by default: one Gondolin Linux VM per bot (`<dataDir>/state/vm/<slug>.raw`, booted lazily),
 * reached through a pi-env daemon, /workspace mounted from `<dataDir>/workspace/<slug>`, HTTP(S) egress restricted
 * to the bot's own `allowHosts` (registry, `setBotAllowHosts`) or, when it has none, the global `allowHosts` option
 * (default: `PI_BOT_ALLOW_HOSTS`, empty = no egress). `PI_BOT_SANDBOX=off` (or `sandbox: false`)
 * runs the tools directly on this machine with one `NodeExecutionEnv` per bot (cwd `<dataDir>/workspace/<slug>`)
 * instead; the env-var path prints one stderr warning. A sandbox that cannot be created (unsupported platform,
 * missing runner or guest image) throws at open — no silent fallback.
 *
 * `dataDir` and `stateDir` are created with mode 0700: the SQLite state must not be reachable through the
 * workspace tree the agent's tools run in.
 */
export async function openBotHarness(options: {
	models: Models;
	dataDir?: string;
	/** Model to configure when the root conversation has none; default `pickModel()`. */
	model?: ModelChoice;
	/** Extra extensions (tests; the lead's memory/team extensions); CodingTools, Identity, Lead, Memory and Team are always installed. */
	extraExtensions?: readonly Extension[];
	/** Force the sandbox on/off; default follows `PI_BOT_SANDBOX` (on unless it is `off`). */
	sandbox?: boolean;
	/** Sandbox HTTP(S) allowlist; default parses `PI_BOT_ALLOW_HOSTS` (empty = no egress). */
	allowHosts?: readonly string[];
	/** Called after the model check, before `resume()`. */
	beforeResume?: (bot: BotHarness) => void | Promise<void>;
	/**
	 * Take the single-writer lock `<dataDir>/state/pibot.sqlite.lock` (pid + start time, stale after a crash) before
	 * opening the storage and hold it until `close()`; throws when another live process holds it. Off by default (tests);
	 * the CLI (`src/cli.ts`) and the web server (`src/server.ts`) turn it on, so they exclude each other.
	 */
	exclusive?: boolean;
	/** The harness clock (epoch ms; default `Date.now`). Sleeping routine tasks store their times on it: tests pass a controllable one. */
	now?: () => number;
	/** Permission judge timeout and cancellable timer (tests may use a fake clock). */
	ruleJudge?: { timeoutMs?: number; setTimer?: (callback: () => void, ms: number) => () => void };
	/** A routine run longer than this is stopped and recorded as failed (default 10 minutes, routines.ts). */
	routineRunCapMs?: number;
	/** Maximum running bot VMs; jobs reserve one slot for interactive work. */
	maxRunningVms?: number;
	/** Job deadline, check-in interval and queue pacing overrides (Jobs S2). */
	jobDeadlineMs?: number;
	jobCheckInMs?: number;
	jobQueuePollMs?: number;
	/** Harness and task timers, paired with now for deterministic tests. */
	setTimer?: SetTimer;
	/** Per-routine runs-per-hour cap (default DEFAULT_MAX_RUNS_PER_HOUR). */
	routineMaxRunsPerHour?: number;
	/** Event coalescing window in ms for routine triggers (default DEFAULT_COALESCE_MS). */
	routineCoalesceMs?: number;
	/** Where "needs you" events go (default: nowhere; M7b2 = web push). */
	notifier?: Notifier;
	/** Wait before an unseen reply or card notifies; default `PI_BOT_NOTIFY_DELAY_MS`, else 3 minutes. */
	notifyDelayMs?: number;
	/** Wait before an unseen approval card notifies; default `PI_BOT_APPROVAL_NOTIFY_DELAY_MS`, else min(delayMs, 15 s). */
	approvalNotifyDelayMs?: number;
	/** Injectable timer for the wait (tests: a fake clock); returns a cancel function. */
	notifySetTimer?: (fn: () => void, ms: number) => () => void;
	/**
	 * MCP connector servers this install knows (docs/connectors-design.md slice 2): a bot's record may only name one of
	 * these. `vault` is where a server account's secret lives (default `<dataDir>/state/vault.json`), `fetch`/`sandbox`/
	 * `requestTimeoutMs` let a test reach a local fake server without a VM or a worker thread.
	 */
	connectors?: Pick<
		ConnectorsOptions,
		| "servers"
		| "vault"
		| "fetch"
		| "sandbox"
		| "requestTimeoutMs"
		| "oauthFetch"
		| "presets"
		| "metadata"
		| "retryDelaysMs"
		| "setTimer"
	>;
	/** Web Push transport overrides (tests: fake fetch, a local endpoint via `testAllowEndpoint`). */
	push?: Partial<
		Pick<
			PushOptions,
			"fetch" | "testAllowEndpoint" | "timeoutMs" | "log" | "retryDelaysMs" | "setTimer"
		>
	>;
	/** Web search/fetch overrides (tests: fake fetch and DNS resolver). */
	web?: Partial<
		Pick<
			WebOptions,
			"fetch" | "resolveDns" | "timeoutMs" | "maxResponseBytes" | "maxOutputChars" | "vault"
		>
	>;
	/** Browser automation overrides (tests: injectable mock engine, sessionStore, and snapshot cap). */
	browser?: Partial<Pick<BrowserOptions, "engine" | "sessionStore" | "maxSnapshotChars">>;
	/** Image generation overrides (tests: fake fetch, timeoutMs, rand, and afterOpen hook). */
	imageGen?: Partial<Pick<ImageGenOptions, "fetch" | "timeoutMs" | "rand" | "afterOpen">>;
	/** One stderr line per failed turn (never user aborts); default writes to `process.stderr`. */
	log?: (line: string) => void;
	/** Called when the `pi-images` WASM instance is released after idle timeout (`NodePiImagesOptions.onDropped`). */
	onImagesDropped?: () => void;
	/**
	 * Optional cap in ms to wait for `connectors.restore()` during startup before resuming and continuing remaining
	 * slow MCP handshakes in the background (with `ToolNamespace.pending: true` + `withBotLock`). Omitted = await all
	 * connectors synchronously (default for tests and CLI).
	 */
	connectorRestoreWaitMs?: number;
}): Promise<BotHarness> {
	const dir = path.resolve(options.dataDir ?? botDataDir());
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	chmodSync(stateDir, 0o700);
	const workspace = path.join(dir, "workspace");
	mkdirSync(workspace, { recursive: true });

	// Sandbox by default; `PI_BOT_SANDBOX=off` (or `sandbox: false` for tests) keeps tools on the host.
	const sandboxOffByEnv = process.env.PI_BOT_SANDBOX === "off";
	const useSandbox = options.sandbox ?? !sandboxOffByEnv;

	const registry = createRegistry();
	// The baseline: every extension pi-bot itself installs, in install order. It is the harness's default selection
	// (`HarnessSettings.extensions` below), so an extension installed LATER — an MCP connector, codemode, a test's
	// dummy — reaches no bot until that bot's conversations add it (docs/connectors-design.md, decision A).
	const baseline: Extension[] = [];
	const install = (extension: Extension): void => {
		registry.install(extension);
		baseline.push(extension);
	};
	// A broken pi-images install must not keep the harness from opening: without the processor the read tool keeps
	// its fallback behavior (large photos are refused). Defaults to `worker: true` so WASM image resizing runs off the
	// main event loop (`node_modules/@earendil-works/pi-durable/dist/images/pi-images/node.d.ts:3-16`, ~18 MiB peak vs
	// Photon ~229 MiB). Only uses `worker: false` when a test explicitly passes `onImagesDropped`.
	const images = await createNodePiImages(
		options.onImagesDropped
			? { worker: false, idleMs: 1_000, onDropped: options.onImagesDropped }
			: { worker: true, idleMs: 30_000 },
	).catch(() => undefined);
	install(hardenedCodingTools(useSandbox, images));
	install(Identity); // before Lead/Memory/Team: the bot's name leads the system prompt sections
	install(Responsibility);
	install(Lead); // primary bot only: built-in lead guidance, before memory/team (instructions render last)
	let openedHarness: HarnessType | undefined;
	install(createMemoryExtension({ approvals: () => approvals, harness: () => openedHarness }));
	// ── M1 EXTENSION POINT ────────────────────────────────────────────────────────────────────────────────
	// Team (M1c, async asks A1): the `ask_bot` tool, the `pibot.ask-reply-deliver` task and the `afterRun` hook that
	// asks for it; they need the bot registry, which `ensurePrimaryBot` below fills before resume().
	const team = createTeam({
		cancelApprovalsForAsk: (tx, conversation, askRequest) =>
			approvals.cancelForAsk(tx, conversation, askRequest),
		dropApprovalGrants: (slug, conversation, ids) => {
			approvals.dropGrants(slug, conversation, ids);
			approvals.dropToolGrants(slug, conversation, ids);
			approvals.dropWebGrants(slug, conversation, ids);
		},
	});
	install(team.extension);
	// Chat recall (P1-9, docs/chat-recall-design.md): the `search_chat` tool — a read-only scan of this
	// conversation's raw history, so old messages stay findable after a compaction summary or a reset.
	install(ChatRecall);
	// Reactions (P3a follow-up): the `reactions` section — the owner's acknowledgements for the bot's next turn.
	install(Reactions);
	// Passive provider quota capture + native-search provenance capture: wraps `options.models` via `onResponse` & `onProviderStreamEvent`.
	const providerQuota = createProviderQuota({ stateDir, now: options.now });
	const nativeSearch = createNativeSearch({ dataDir: dir });
	const observedModels = withQuotaObserver(
		options.models,
		providerQuota.observeResponse,
		nativeSearch.createStreamObserver,
	);
	// Usage (Settings › Usage): records every model call and holds API-key spend to the monthly limit (usage.ts).
	const usage = createUsage({
		models: observedModels,
		now: options.now,
		openLedger: (month) => new UsageLedger(path.join(stateDir, "usage"), month),
	});
	// Routines (M3a): the `routine` tool, the fire task and the floor hook; it needs the open harness to abort tasks.
	const routines = createRoutines({
		jobs: () => jobs,
		blocked: (conversationId) => usage.blocks(conversationId),
		blockNote: (conversationId) => usage.blockNote(conversationId),
		blockNoteForProvider: (provider, conversationId) =>
			usage.blockNoteForProvider(provider, conversationId),
		runCapMs: options.routineRunCapMs,
		maxRunsPerHour: options.routineMaxRunsPerHour,
		coalesceMs: options.routineCoalesceMs,
		now: options.now,
		dataDir: dir,
	});
	install(routines.extension);
	const jobs = createJobs({
		prepareOutput(job) {
			const storage = envs.runStorageFor(job.bot);
			const group = job.routineId ?? job.id;
			const previous = prepareRunFolder(storage, group, job.id);
			return {
				cwd: runDirectory(storage, group, job.id, useSandbox),
				previous:
					previous === undefined ? undefined : runDirectory(storage, group, previous, useSandbox),
			};
		},
		sealOutput(job) {
			sealRunFolder(envs.runStorageFor(job.bot), job.routineId ?? job.id, job.id);
		},
		models: observedModels,
		blocked: (conversation) => usage.blocks(conversation),
		blockNote: (conversation) => usage.blockNote(conversation),
		blockNoteForProvider: (provider, conversation) =>
			usage.blockNoteForProvider(provider, conversation),
		noteLimit: (conversation, providerOverride) => usage.noteLimit(conversation, providerOverride),
		now: options.now,
		deadlineMs: options.jobDeadlineMs,
		checkInMs: options.jobCheckInMs,
		queuePollMs: options.jobQueuePollMs,
		cancelApprovals: (tx, conversation) => approvals.cancelIn(tx, conversation),
		expireApprovals: (tx, conversation) => approvals.expireIn(tx, conversation),
		dropApprovalGrants: (slug, conversation, ids) => {
			approvals.dropGrants(slug, conversation, ids);
			approvals.dropToolGrants(slug, conversation, ids);
			approvals.dropWebGrants(slug, conversation, ids);
		},
		globalCap: Math.max(1, (options.maxRunningVms ?? DEFAULT_MAX_RUNNING_VMS) - 1),
	});
	install(jobs.extension);
	// Approvals (M3b): wraps bash so a refused send becomes a card (docs/m3-design.md "M3b — approvals"). No tool.
	// Notifications (M7b1) and Web Push (M7b2) open after `acquireDiskLock` so a failing or contending process
	// never touches `notify.sqlite`/`push-outbox.sqlite` or arms retry timers.
	let notifications: Notifications;
	// One judge for every gate, so its short verdict cache spans Computer, connector and poll checks.
	const ruleJudge = createRuleJudge({
		models: observedModels,
		usage,
		model: options.model,
		now: options.now,
		...options.ruleJudge,
	});
	const approvals = createApprovals({
		judge: ruleJudge,
		dataDir: dir,
		now: options.now,
		// A card in a group chat notifies as a reply there: its target is the room, and the entry the owner's unread
		// marker counts is the card's pointer in the room's log (G4 S4, docs/group-chat-design.md §19).
		onRaised: (approval, raised) =>
			notifications.approval(
				raised.room === undefined ? approval.bot : roomTarget(raised.room),
				raised.entryId,
				{
					conversation: approval.conversation,
					id: approval.id,
				},
				approval.kind === "login" ? "auth" : "permission",
			),
	});
	install(approvals.extension);
	// Skills (M5, P0-4): shared + per-bot SKILL.md library, on-demand reading, and owner-approved proposals.
	const skills = createSkills({ dataDir: dir, approvals });
	install(skills.extension);
	// Bot designer (P1-3): the `propose_bot` tool; a made bot needs the user to allow its card.
	const botDesigner = createBotDesigner({ dataDir: dir, approvals });
	install(botDesigner.extension);
	// ONE vault file, ONE writer queue: `createWeb` and `createConnectors` share it, so a search-key write and a connector
	// write can never interleave their read-modify-write on `vault.json` and silently drop an entry (connector-vault.ts).
	const vault =
		options.connectors?.vault ?? createConnectorVault(path.join(stateDir, "vault.json"));
	// Web (P0-6) + Vault login (D1, folded into conditional `web_fetch.login`): server-side, never in VM.
	let hasVaultLogins = false;
	const syncVaultWebTools = (next: boolean): void => {
		if (next === hasVaultLogins) return;
		hasVaultLogins = next;
		registry.install(web.buildExtension(next));
	};
	const vaultItems = createVaultItems(
		path.join(stateDir, "vault-items.json"),
		options.now,
		syncVaultWebTools,
	);
	const cookies = createCookieJar(options.now);
	const vaultLogin = createVaultLogin({
		dataDir: dir,
		items: vaultItems,
		cookies,
		approvals,
		resolveDns: options.web?.resolveDns ?? ((hostname) => lookup(hostname, { all: true })),
		...(options.web?.fetch ? { fetch: options.web.fetch } : {}),
		...(options.web?.timeoutMs ? { timeoutMs: options.web.timeoutMs } : {}),
	});
	const web = createWeb({
		dataDir: dir,
		now: options.now,
		vault,
		approvals,
		cookies,
		vaultItems,
		vaultLogin,
		...options.web,
	});
	install(web.extension);
	const browser = createBrowser({
		dataDir: dir,
		now: options.now,
		approvals,
		vaultItems,
		workspaceFor: (slug) => envs.workspaceFor(slug),
		sessionStore: options.browser?.sessionStore ?? createBrowserSessionStore(dir, options.now),
		...(options.web?.resolveDns ? { resolveDns: options.web.resolveDns } : {}),
		...options.browser,
	});
	install(browser.extension);
	const appPacks = createAppPackStore({ dataDir: dir, now: options.now });
	// Connectors (docs/connectors-design.md slice 2): the code mode tool here, and one extension per (bot, server) that
	// carries that bot's tools AND the gate hook (connectors.ts `build`). Both are selected only by a conversation that has
	// a connector (setBotConnectors), so the baseline pin keeps every other bot exactly as it was.
	const connectors = createConnectors({
		judge: ruleJudge,
		dataDir: dir,
		now: options.now,
		servers: options.connectors?.servers,
		vault,
		appPacks,
		fetch: options.connectors?.fetch,
		sandbox: options.connectors?.sandbox,
		requestTimeoutMs: options.connectors?.requestTimeoutMs,
		oauthFetch: options.connectors?.oauthFetch,
		...(options.connectors?.presets ? { presets: options.connectors.presets } : {}),
		...(options.connectors?.metadata ? { metadata: options.connectors.metadata } : {}),
		...(options.connectors?.retryDelaysMs !== undefined
			? { retryDelaysMs: options.connectors.retryDelaysMs }
			: {}),
		...(options.connectors?.setTimer ? { setTimer: options.connectors.setTimer } : {}),
		approvals,
	});
	// Installed, NOT part of the baseline: `install()` also adds to the pinned default selection, and adding `codemode`
	// there would offer a new tool to every existing bot. A conversation selects it (setBotConnectors, bots.ts).
	registry.install(connectors.codemode);
	// App designer (App Packs Slice 4): `propose_app` tool, context-gated to 1:1 owner chats.
	const appDesigner = createAppDesigner({
		dataDir: dir,
		approvals,
		appPacks,
		connectors,
		...(options.connectors?.fetch ? { fetch: options.connectors.fetch as never } : {}),
		...(options.web?.resolveDns ? { resolveDns: options.web.resolveDns } : {}),
	});
	install(appDesigner.extension);
	// Image generation (`generate_image`): installed in the baseline, dynamically gated per bot by provider availability.
	const imageGen = createImageGen({
		models: observedModels,
		usage,
		workspaceFor: (slug) => envs.workspaceFor(slug),
		now: options.now,
		...options.imageGen,
	});
	install(imageGen.extension);
	for (const extension of options.extraExtensions ?? []) install(extension);
	// Record newly created/updated workspace images and videos inside the bot's exclusive bash window.
	install(
		createWorkspaceMediaExtension({
			rootsFor: (slug) => {
				const storage = envs.runStorageFor(slug);
				return {
					workspace: envs.workspaceFor(slug),
					runs: runFiles(storage),
					runStorage: storage,
				};
			},
		}),
	);
	// Last bash wrapper: approval-log collection stays inside the bot's exclusive command window.
	install(createBotBashMutex());
	// Fit model-visible tool images (MCP tools, codemode `image()`, browser screenshots) before commit
	// (`node_modules/@earendil-works/pi-durable/dist/images/fit.d.ts:34-40`). Installed after other `afterTool` hooks.
	if (images) install(createFitImagesExtension(images));
	// Last of the hook holders, so its `afterResponse` reads the message after every other extension saw it.
	install(usage.extension);
	// ──────────────────────────────────────────────────────────────────────────────────────────────────────

	if (useSandbox) {
		assertSandboxSupported(); // fail at start, not at the first tool call (VMs themselves boot lazily)
	} else if (sandboxOffByEnv) {
		process.stderr.write(
			"pi-bot: PI_BOT_SANDBOX=off — coding tools run unsandboxed on this host\n",
		);
	}
	const globalAllowHosts = options.allowHosts ?? parseAllowHosts(process.env.PI_BOT_ALLOW_HOSTS);
	const envs = new BotEnvs({
		dataDir: dir,
		sandbox: useSandbox,
		allowHosts: globalAllowHosts,
		maxRunningVms: options.maxRunningVms,
	});
	// Built-in web search for Anthropic models (native-search.ts); in the baseline like the web tools it stands in for.
	install(nativeSearch.extension);

	let releaseLock: (() => void) | undefined;
	if (options.exclusive) {
		try {
			// waitMs 0: a live holder is an immediate refusal, a dead one (crash) is taken over.
			releaseLock = await acquireDiskLock(path.join(stateDir, "pibot.sqlite"), { waitMs: 0 });
		} catch (error) {
			await envs.close();
			const cause = errorText(error);
			const held = /held by ([^—]+?) —/.exec(cause)?.[1]; // acquireDiskLock: "… is held by live pid N — …"
			throw new Error(
				held
					? `another pi-bot process is using ${stateDir} (storage has one writer): lock held by ${held}; stop it first`
					: `cannot take the storage lock in ${stateDir}: ${cause}`,
			);
		}
	}

	let push: ReturnType<typeof createPush>;
	let messageSearch: MessageSearch | undefined;
	try {
		push = createPush({
			stateDir,
			extraHosts: parsePushHosts(process.env.PI_BOT_PUSH_HOSTS),
			subject: parsePushSubject(process.env.PI_BOT_PUSH_SUBJECT),
			...options.push,
		});
		try {
			const rawApprovalDelay = process.env.PI_BOT_APPROVAL_NOTIFY_DELAY_MS?.trim();
			const approvalNotifyDelayMs =
				options.approvalNotifyDelayMs !== undefined
					? options.approvalNotifyDelayMs
					: rawApprovalDelay
						? parseApprovalNotifyDelayMs(rawApprovalDelay)
						: undefined;
			notifications = createNotifications({
				stateDir,
				notifier: push.notifier,
				onForget: (target) => {
					push.forgetTarget(target);
					messageSearch?.forget(target);
				},
				delayMs: options.notifyDelayMs ?? parseNotifyDelayMs(process.env.PI_BOT_NOTIFY_DELAY_MS),
				...(approvalNotifyDelayMs !== undefined ? { approvalDelayMs: approvalNotifyDelayMs } : {}),
				...(options.now ? { now: options.now } : {}),
				...(options.notifier ? { notifier: options.notifier } : {}),
				...(options.notifySetTimer ? { setTimer: options.notifySetTimer } : {}),
			});
			try {
				messageSearch = createMessageSearch({ stateDir });
			} catch (error) {
				notifications.close();
				throw error;
			}
		} catch (error) {
			await push.close().catch(() => {});
			throw error;
		}
	} catch (error) {
		releaseLock?.();
		await envs.close().catch(() => {});
		throw error;
	}

	let harness: HarnessType;
	// Rows age out even while the switch is off: the recorder's own cleanup only runs in its flushes, so a trace that
	// is never opened would keep them forever (run-trace.ts). One best-effort pass, before anything opens the file.
	pruneTrace(stateDir, options.now);
	// Per-run observability, slice S1 (run-trace.ts): only when the owner turned it on, and only then is a file opened
	// and an extension installed — off means the adapter is undefined and a turn costs exactly what it did before.
	// Capture baseline tool names even when trace is off so previously recorded trace rows stay readable under Layer 2.
	const initialRegistry = registry.snapshot();
	const traceTools: ReadonlySet<string> = new Set(
		initialRegistry.tools().map(({ tool }) => tool.name),
	);
	const traceEnabledAtStart = traceEnabled(stateDir);
	let runTrace: RunTrace | undefined;
	if (traceEnabledAtStart) {
		try {
			// The closed local names the redaction boundary checks against (run-trace.ts): every tool, extension and
			// task the registry holds at open. Connector tools installed later are absent on purpose — their names are
			// an MCP server's bytes, and the boundary drops what it does not know.
			runTrace = await openRunTrace({
				stateDir,
				names: {
					tools: traceTools,
					extensions: new Set(initialRegistry.installed().map((extension) => extension.name)),
					tasks: new Set(initialRegistry.tasks().map((task) => task.definition.name)),
				},
			});
			install(runTrace.extension);
		} catch (error) {
			// A trace that cannot be written must not keep the bots from running: one plain line, then no trace.
			process.stderr.write(`pi-bot trace: off for this run (${errorText(error)})\n`);
			runTrace = undefined;
		}
	}
	try {
		// Upgrade only after an exclusive open holds the writer lock. An older running process needs its own format.
		await vaultItems.migrate(vault).catch(() => {
			process.stderr.write("pi-bot vault: could not upgrade the Vault\n");
		});
		hasVaultLogins = (await vaultItems.logins()).length > 0;
		if (hasVaultLogins) registry.install(web.buildExtension(true));
		harness = await Harness.open(
			await openNodeSqliteStorage(path.join(stateDir, "pibot.sqlite")),
			{
				models: observedModels,
				registry,
				// The pin: the default extension selection is the baseline, never "every installed extension".
				settings: {
					extensions: baseline,
					compaction: DEFAULT_BOT_COMPACTION,
					stream: DEFAULT_BOT_STREAM_OPTIONS,
					retry: DEFAULT_BOT_RETRY_POLICY,
				},
				// Conversation → bot (binding doc) → that bot's cached env; unbound conversations throw.
				env: (target) => envs.resolve(target),
				...(runTrace ? { telemetry: runTrace.telemetry } : {}),
				...(options.now ? { now: options.now } : {}),
				...(options.setTimer ? { setTimer: options.setTimer } : {}),
				// pi-durable reports (types.d.ts:776): a task whose state cannot be migrated, or that keeps running under an
				// older definition, fails no user turn, so it is logged here instead of vanishing (report-log.ts).
				onReport: logHarnessReports(options.log),
			},
			ctx,
		);
	} catch (error) {
		notifications.close();
		await messageSearch?.close().catch(() => {});
		await push.close().catch(() => {});
		await runTrace?.close().catch(() => {});
		releaseLock?.();
		await envs.close();
		throw error;
	}
	routines.attach(harness, connectors);
	openedHarness = harness;
	approvals.onAllowMemory(async (approval) => {
		const res = await approveQuarantinedMemory(
			harness,
			approval.conversation as unknown as ConversationId,
			approval.argsHash,
			(options.now ?? Date.now)(),
		);
		if (!res.ok) throw new Error(res.message);
	});
	approvals.onDenyMemory(async (approval) => {
		await rejectQuarantinedMemory(
			harness,
			approval.conversation as unknown as ConversationId,
			approval.argsHash,
			(options.now ?? Date.now)(),
		);
	});
	jobs.attach(harness);
	team.attach(harness);
	approvals.attach(harness);
	registerStopApprovals(harness, {
		cancelApprovalsForAsk: (tx, conversation, askRequest) =>
			approvals.cancelForAsk(tx, conversation, askRequest),
		dropApprovalGrants: (slug, conversation, ids) => {
			approvals.dropGrants(slug, conversation, ids);
			approvals.dropToolGrants(slug, conversation, ids);
			approvals.dropWebGrants(slug, conversation, ids);
		},
	});
	skills.attach(harness);
	botDesigner.attach(harness);
	appDesigner.attach(harness);
	approvals.onAllowApp(appDesigner.onAllowed);
	web.attach(harness);
	browser.attach(harness);
	imageGen.attach(harness);
	nativeSearch.attach(harness);
	vaultLogin.attach(harness);
	connectors.attach(harness, {
		install: (extension) => registry.install(extension),
		uninstall: (name) => {
			const installed = registry.snapshot().extension(name);
			if (installed) registry.uninstall(installed);
		},
	});
	let failureLog: { close(): Promise<void> } | undefined;
	const close = async (): Promise<void> => {
		notifications.close();
		const searchClosed = messageSearch?.close().catch(() => {}) ?? Promise.resolve();
		const pushClosed = push.close().catch(() => {});
		await failureLog?.close().catch(() => {});
		try {
			await usage.close().catch(() => {});
			await browser.close().catch(() => {});
			await connectors.close().catch(() => {}); // its MCP clients and the code mode sandbox; never masks a close error
			await harness.close(ctx);
		} finally {
			try {
				await envs.close().catch(() => {}); // must not mask a harness close error
			} finally {
				await providerQuota.idle().catch(() => {});
				await searchClosed;
				await pushClosed;
				// Last: every span of the run has settled before the recorder's final flush, and its file closes either way.
				await runTrace?.close().catch(() => {});
				releaseLock?.(); // idempotent
			}
		}
	};
	try {
		await usage.attach(harness);
		registerImageToolAvailability(harness, () => imageGen.isAvailableCached());
		registerPermissionsSync(harness, (tx) => syncAllBotToolsIn(tx, harness));
		const { conversation: root } = await ensurePrimaryBot(harness);
		await imageGen.refreshAvailability();
		await harness.commit((tx) => syncAllBotToolsIn(tx, harness), ctx);
		// The CLI's starting point: the primary bot's OWN conversation, else the root (no bot holds the role any more).
		const primarySlugAtStart = await primarySlug(harness);
		const primaryBotAtStart = await botBySlug(harness, primarySlugAtStart);
		const primaryConversation = primaryBotAtStart
			? await harness.conversation(primaryBotAtStart.conversationId, ctx)
			: undefined;
		const initialPrimary = primaryBotAtStart
			? { slug: primarySlugAtStart, conversation: (primaryConversation ?? root) as Conversation }
			: { slug: "", conversation: root };
		const bot: BotHarness = {
			harness,
			addExtension: (extension) => registry.install(extension),
			root,
			initialPrimary,
			dataDir: dir,
			stateDir,
			workspace,
			sandboxed: useSandbox,
			allowHosts: globalAllowHosts,
			invalidateEnv: (slug) => envs.invalidate(slug),
			workspaceFor: (slug) => envs.workspaceFor(slug),
			libraryRootsFor: (slug) => ({
				workspace: envs.workspaceFor(slug),
				runs: runFiles(envs.runStorageFor(slug)),
			}),
			computerStatus: (slug) => envs.status(slug),
			now: options.now ?? Date.now,
			routines,
			jobs,
			usage,
			quota: providerQuota,
			providerBilling: async (provider) => {
				const check = await options.models.checkAuth(provider).catch(() => undefined);
				const billing: "plan" | "api" = check?.type === "oauth" ? "plan" : "api";
				const registered = options.models.getProvider(provider);
				const providerLabel = registered?.name || provider;
				const planLabel =
					billing === "plan" ? registered?.auth?.oauth?.name || providerLabel : undefined;
				return {
					billing,
					providerLabel,
					...(planLabel ? { planLabel } : {}),
				};
			},
			skills,
			web,
			browser,
			vault: vaultItems,
			cookies,
			approvals,
			appPacks,
			connectors,
			notifications,
			push,
			search: messageSearch,
			setOwnerTimezone: (zone) => routines.setOwnerTimezone(zone),
			pauseAllRoutines: (reason) => routines.pauseAllRoutines(reason),
			resumeAllRoutines: () => routines.resumeAllRoutines(),
			traceActive: () => runTrace?.active() ?? false,
			traceStopped: () => traceEnabledAtStart && !(runTrace?.active() ?? false),
			traceTools,
			modelInfo: (ref) => {
				const model = options.models.getModel(ref.provider, ref.modelId);
				if (!model) return undefined;
				return {
					...(typeof model.contextWindow === "number" && model.contextWindow > 0
						? { contextWindow: model.contextWindow }
						: {}),
					...(typeof model.maxTokens === "number" && model.maxTokens > 0
						? { maxTokens: model.maxTokens }
						: {}),
				};
			},
			envFor: async (conversationId) => envs.resolve({ conversationId, read: harness }),
			refreshImageTools: async () => {
				const available = await imageGen.refreshAvailability();
				await harness.commit((tx) => syncAllBotToolsIn(tx, harness), ctx);
				return available;
			},
			close,
		};

		// The owner's saved default (Settings › Models) wins over `options.model` / the first available one, but only while
		// its provider is still connected: a stale default would leave the bot unable to answer.
		const startModel = async () => {
			const saved = await getDefaultModel(harness);
			const available = await options.models.getAvailable().catch(() => []);
			if (saved && available.some((m) => m.provider === saved.provider && m.id === saved.modelId))
				return saved;
			return options.model ?? (await pickModel(options.models));
		};
		// The primary bot first: it may have no model of its own (one created before a default existed), and its
		// conversation is usually the root, so filling the root first would hide it. `setBotModel` sets its own
		// conversation and its room conversations; it needs a registered bot, so an unbound root (after `pi` was deleted)
		// never reaches it.
		const primaryBot = await botBySlug(harness, initialPrimary.slug);
		const primaryAgent = primaryBot ? await initialPrimary.conversation.agent(ctx) : undefined;
		if (primaryBot && !primaryAgent?.model) {
			const model = await startModel();
			if (model) await setBotModel(harness, primaryBot.slug, model);
		}
		// The root conversation is only the fallback now (`createBot` copies the primary's model first): after the user
		// deletes `pi` the root is unbound and still holds a model (no setBotModel, which needs a bot).
		const agent = await root.agent(ctx);
		if (!agent.model) {
			const model = await startModel();
			if (model)
				await harness.commit(
					(tx) =>
						configure(tx, root.id, {
							model: { provider: model.provider, modelId: model.modelId },
						}),
					ctx,
				);
		}

		await routines.revive(); // a routine whose task died while the process was down must fire again
		// A restart opens with an empty registry while the conversations still select their connectors: reconnect and
		// install them before any turn can ask for one. When `connectorRestoreWaitMs` is set, slow handshakes continue
		// in the background under `withBotLock` while `ToolNamespace.pending: true` holds only calls to that namespace.
		await connectors.restore(
			options.connectorRestoreWaitMs === undefined
				? undefined
				: { waitMs: options.connectorRestoreWaitMs },
		);
		await jobs.prepare();
		await options.beforeResume?.(bot);
		notifications.attach(harness);
		messageSearch.attach(harness);
		failureLog = watchTurnFailures(harness, options.log);
		// Finish every Allow a crash cut off between the decision commit and its grant: an egress, tool, web, computer,
		// login, skill or bot card stored `allowed` without `grantWritten` gets its grant (or skill, or new bot) and its
		// one retry. It runs before `resume()`, so nothing else can race the replay.
		await approvals.recoverAllowedCards();
		harness.resume();
		await jobs.revive();
		await team.revive();
		return bot;
	} catch (error) {
		// Anything failing after open leaves an open Session behind; close harness then the bot envs
		// (in a finally, so it always runs); neither close error may mask the original one.
		notifications.close();
		const searchClosed = messageSearch?.close().catch(() => {}) ?? Promise.resolve();
		const pushClosed = push.close().catch(() => {});
		await failureLog?.close().catch(() => {});
		try {
			await usage.close().catch(() => {});
			await browser.close().catch(() => {});
			await harness.close(ctx);
		} catch {
			// A harness close error must not mask the original one.
		} finally {
			await envs.close().catch(() => {}); // the env close error must not mask it either
			await searchClosed;
			await pushClosed;
			await runTrace?.close().catch(() => {}); // and neither may a trace flush of the run that failed to open
			releaseLock?.();
		}
		throw error;
	}
}
