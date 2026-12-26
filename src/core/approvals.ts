// Egress approvals (M3b, docs/m3-design.md "M3b — approvals"; spike and measurements in docs/m3b-spike.md): a bot's
// send goes out only after the user allows that one request.
//
// How it works
//  - The gate runs in the sandbox launcher (src/sandbox/lib.ts `onRequest` → egress.ts): a request that is not GET or HEAD
//    to an allowlisted host is refused with 403 and a plain sentence, and the attempt is appended to
//    `<dataDir>/state/egress/<bot>/blocked.jsonl`.
//  - After every `bash` call this module takes those lines (a `wrapTool` around bash, so it runs in the same tool task as
//    the command) and turns each distinct `{host, method, path}` into ONE approval doc — one card, however many client
//    retries the command made — and adds a diagnostic naming the host, so the model can link the 403 to the card.
//  - Allow writes a one-shot grant `{id, host, method, path, expiresAt}` to `<...>/grants.json`, which the launcher re-reads for
//    every request and consumes on the first match (`egress.ts` `takeGrant`): a second identical request asks again.
//    Deny writes nothing. Allow then submits one follow-up message (`requestId: approve:<id>`, idempotent) that retries.
//    A card of a group-chat conversation retries through the room instead (`onRoomRetry`, rooms.ts `retryIn`): a room
//    turn under the room's floor whose answer is posted to the group chat (docs/group-chat-design.md §19, G4 S1).
//    The card itself is shown in the group chat's thread: the same commit that stores it appends a `pibot.approval-ref`
//    pointer to the room's log, and `decide` mirrors its decision there (`appendDecision`; G4 S2). That pointer is also
//    where a room card notifies from: it waits and pushes as a room reply does (G4 S4, see `notifyRaised`).
//  - `decide` is idempotent: a doc that already reached a final state comes back unchanged, so a replayed decide neither
//    changes a decision nor starts a second retry.
//  - A crash inside the Allow's side effects is repaired at startup (`recoverAllowedCards`, called from `harness.ts`
//    before `resume()`). The side effects are ordered decision commit -> grant file -> `grantWritten` commit -> retry,
//    for a reason: `takeGrant` consumes a grant on the first matching request, so a retry submitted before the flag
//    would leave a crash that re-added a grant the gate had already spent. Each hop therefore has its own repair:
//    a card `allowed` with no flag writes the grant and submits the retry through the very path `decide` takes
//    (`applyAllow`, Stop-cancel re-check included); a card that is flagged but has no `approve:<id>` submission lost
//    only the last hop, so it gets the retry and never a grant. Without either, the card reads `allowed` forever with no
//    button (web/src/ApprovalCard.tsx renders buttons only for `pending`) and the work is never retried.
//  - A message the user types in a 1:1 chat cancels that chat's pending cards and revokes the unused grants of EVERY
//    card of the chat, allowed ones included, in the same commit as its admission (`cancelIn`, from
//    `submitUserMessage`); a replay of the same request id cancels nothing. After that a decide on a cancelled card is
//    refused. A group chat cancels per bot instead, because one room message is not one chat: `rooms.ts` `post` calls
//    `cancelIn` on the room conversations of the bots the message addresses, in its own commit, and `remove` does so for
//    every member when the room is deleted (docs/group-chat-design.md §19, G4 S3). A room card's cancel and expiry are
//    mirrored into the room's log like a decision, so an open group chat shows them live.
//  - A card raised by a routine run or a bot-origin turn expires after `APPROVAL_TTL_MS` (`expireDue`); nothing waits for
//    it — the run already ended "draft, not sent" (the block text the model read). The card stays actionable, so a late
//    Allow still records the decision, writes the grant and retries (docs/m3-design.md: "a late Allow creates the grant
//    and a retry").
//  - A reaction is never an approval: nothing here reads `pibot.reaction` (docs/m3-design.md, last section).
//
// API surface used (pi-durable 1.6.1): `wrapTool` (dist/harness/define.d.ts:22), `ToolExecutionApi.diagnostic`
// (dist/harness/types.d.ts:264), `Conversation.admit(tx, draft)` (dist/harness/types.d.ts:866-876), `LiveDoc`
// (dist/harness/live.d.ts:113-125, 183), `Tx.submission`/`Tx.entry` (dist/types.d.ts:943, 957), and
// `SubmissionRecord.requestId` (dist/types.d.ts:491).
// Computer previews follow tools/write.d.ts:3-6 and tools/edit.d.ts:3-9: path + content or all oldText/newText edits.

import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type {
	Conversation,
	ConversationId,
	Extension,
	Harness,
	HookApi,
	InputSubmissionDraft,
	Submission,
	TaskId,
	ToolExecutionApi,
	ToolHookCall,
	ToolRegistration,
	Tx,
} from "@earendil-works/pi-durable";
import { hook, LiveDoc, ToolTask, wrapTool } from "@earendil-works/pi-durable";
import {
	addGrant,
	type BlockedAttempt,
	clearActiveRun,
	egressDirFor,
	removeGrantsOfBatch,
	setActiveRun,
	takeBlocked,
} from "../sandbox/egress.ts";
import {
	checkDenialBreaker,
	DenialBreakerDoc,
	denialBreakerBlockText,
	recordApprovalAllow,
	recordApprovalDenial,
	resetDenialBreaker,
} from "./approval-breaker.ts";
import type { Approval, ApprovalOrigin, ParkedApprovalSignal } from "./approval-store.ts";
import {
	APPROVAL_ENTRY_KIND,
	APPROVAL_REF_ENTRY_KIND,
	APPROVAL_RETRY_ENTRY_KIND,
	ApprovalDecisionSignal,
	ApprovalDoc,
	ApprovalIndexDoc,
	addApproval,
	addAutoAllowedApproval,
	attachParkedSignal,
	listApprovals,
	readApproval,
} from "./approval-store.ts";
import { BotProposalDoc } from "./bot-designer.ts";
import {
	assertCanMakeBot,
	type BotRecord,
	botBySlug,
	botForConversation,
	listBots,
} from "./bots.ts";
import {
	addComputerGrant,
	COMPUTER_GRANT_TTL_MS,
	removeComputerGrantsOf,
	takeComputerGrant,
} from "./computer-grants.ts";
import {
	addConnectorGrant,
	argsHash,
	CONNECTOR_GRANT_TTL_MS,
	connectorGrantDir,
	removeConnectorGrantsOf,
} from "./connector-grants.ts";
import { JobDoc, JobIndexDoc, JobMetaDoc } from "./job-store.ts";
import { detectTaintSources, hasExternalTaint, type TaintApi } from "./memory.ts";
import { readPermissions } from "./permissions-store.ts";
import { RoomRunDoc, readRoom } from "./rooms-store.ts";
import { matchesCommand, routinePreauths } from "./routine-preauth.ts";
import { RoutineRunDoc } from "./routine-store.ts";

import type { RuleJudge } from "./rule-judge.ts";
import { ASK_ENTRY_KIND, AskWaitDoc } from "./team.ts";
import { addVaultGrant, vaultBotKey, vaultGrantsFile } from "./vault-grants.ts";
import { MAX_CHAT_WEB_HOSTS, normalizeWebHost, WebChatHostsDoc } from "./web.ts";
import {
	addWebGrant,
	removeWebGrantsOf,
	urlHash,
	WEB_GRANT_TTL_MS,
	webGrantDir,
} from "./web-grants.ts";

const ctx = BACKGROUND_CONTEXT;

/** Unanswered routine job cards are finally denied after this duration. */
export const ROUTINE_APPROVAL_TTL_MS = 24 * 60 * 60_000;
/** The durable reason shown for automatic routine job denials. */
export const ROUTINE_AUTO_DENIED_NOTE =
	"the approval it was waiting for was denied automatically after 24 hours unanswered";

export { APPROVAL_RETRY_ENTRY_KIND };

/**
 * Entry kind `decide` appends to the card's conversation in the decision's own commit (`data: { id, status }`). Display
 * only: the SSE stream sends it (`src/web/approvals-api.ts`), a messages load hides it, and it has no `model`, so the
 * model never sees it.
 */
export const APPROVAL_DECISION_ENTRY_KIND = "pibot.approval-decision";

/** How long a card raised by a routine run or a bot-origin turn stays pending. */
export const APPROVAL_TTL_MS = 30 * 60_000;
/** How long an Allow's grant lets exactly one matching request through. */
export const EGRESS_GRANT_TTL_MS = 30 * 60_000;

/** Statuses a decision may move out of: `pending`, or `expired` (a late Allow still works, docs/m3-design.md). */
function decidable(status: Approval["status"]): boolean {
	return status === "pending" || status === "expired";
}

/** How long the one-shot grant of an Allow on a card of `kind` lets one matching request through. */
function grantTtlMs(kind: Approval["kind"]): number {
	if (kind === "computer") return COMPUTER_GRANT_TTL_MS;
	if (kind === "tool") return CONNECTOR_GRANT_TTL_MS;
	if (kind === "web") return WEB_GRANT_TTL_MS;
	return EGRESS_GRANT_TTL_MS;
}

/**
 * Whether an `allowed` card whose `grantWritten` flag is set lost its retry to a crash in `applyAllow`'s last hop.
 * The window exists only where the retry is submitted AFTER the flag commits — egress, tool, computer, web and login
 * cards. A `bot` card admits its confirmation in the same commit as the flag (`admitBotConfirmation`) and a `skill`
 * card submits its retry before that commit, so for those the flag already means the retry landed.
 *
 * For the one-shot kinds the sweep is bounded to the grant's own window (`grantTtlMs` from `decidedAt`, the window
 * `applyAllow` writes the grant for). Past it the retry would have nothing left to open the gate with — the request is
 * refused and the user is asked again — so a retry there would only wake the bot for nothing, once per card of an old
 * history. A `login` card is never bounded: its grant is remembered, not one-shot (decision D1, `addVaultGrant` stores
 * no expiry), so the retry still works however long the server was down.
 */
function retryLostToCrash(card: Readonly<Approval>, now: number): boolean {
	if (card.kind === "bot" || card.kind === "skill" || card.kind === "app" || card.kind === "memory")
		return false;
	if ((card.parkedSignals?.length ?? 0) > 0) return false;
	if (card.kind === "login") return true;
	return card.decidedAt + grantTtlMs(card.kind) > now;
}

/**
 * The conversations a bot can raise cards in: its 1:1 chat, its room conversations, and the child conversations of its
 * recent jobs (Jobs S3 — a job's card waits in the child's conversation). The same list `src/web/approvals-api.ts
 * conversationsOf` builds for the pending inbox; startup recovery must sweep every one of them.
 */
async function cardConversationsOf(read: Harness, bot: BotRecord): Promise<ConversationId[]> {
	const out: ConversationId[] = [bot.conversationId, ...Object.values(bot.roomConversations ?? {})];
	const index = await read.snapshot(JobIndexDoc, bot.conversationId, ctx);
	for (const id of index?.ids ?? []) {
		const job = await read.snapshot(JobDoc, bot.conversationId, id, ctx);
		if (job?.conversation) out.push(job.conversation as ConversationId);
	}
	return out;
}

/** Most cards one tool call raises; the rest are only counted in the diagnostic (no grantable card for them). */
export const MAX_CARDS_PER_CALL = 5;

/** Longest complete command or file change a Computer card shows; longer calls are refused, never cut. */
export const COMPUTER_PREVIEW_MAX = 500;

/** What the model reads as a diagnostic when its command ran into the gate (`more` = sends beyond the card cap). */
export function approvalDiagnostic(approvals: readonly Readonly<Approval>[], more = 0): string {
	const hosts = [...new Set(approvals.map((approval) => approval.host))].join(", ");
	return (
		`Approval needed: sending data to ${hosts} is blocked until the user allows it. ` +
		"The user sees a card with Allow once / Deny; nothing was sent." +
		(more > 0
			? ` And ${more} more blocked send${more === 1 ? "" : "s"} with no card of their own: ask the user to request them one at a time.`
			: "")
	);
}

/** The message an Allow submits: it starts a run that retries with the grant already in place. */
export function approvalRetryText(approval: Readonly<Approval>): string {
	if (approval.kind === "computer")
		return `The user allowed exactly one ${approval.method} call for ${approval.pathPreview}. Retry that same tool call with the same arguments now and report the result.`;
	if (approval.kind === "tool")
		return (
			`The user allowed exactly one call of ${approval.method} on the ${approval.host} connector, with the arguments ${approval.pathPreview}, once. ` +
			"Make that same call again in a script now and report the result; any other call still needs its own approval."
		);
	if (approval.kind === "login")
		return (
			`The user allowed you to use their saved login for ${approval.pathPreview}. ` +
			"Call web_fetch again with the same url and login now and report the result; you will not see the password."
		);
	if (approval.kind === "skill")
		return (
			`The user allowed saving the ${approval.method} skill${approval.host === "shared" ? " for all bots" : ""}. ` +
			"It is saved; continue what you were doing and report the result."
		);
	if (approval.kind === "bot")
		return `The user allowed making bot ${approval.method}; it is in the sidebar. Tell them in one line to open it and tell it the first task; there they can save the process as a skill and set up a routine.`;
	if (approval.kind === "app")
		return `The user approved ${approval.method === "update" ? "updating" : "installing"} the ${approval.host} app pack. It is now installed and ready to connect.`;
	if (approval.kind === "web") {
		if (approval.grantScope === "chat") {
			if (approval.method === "OPEN")
				return (
					`The user allowed opening pages on ${approval.host} in this chat. ` +
					`Retry browser(action: "open") with ${approval.pathPreview} now and report the result; other websites still need their own approval.`
				);
			if (approval.method === "GET")
				return (
					`The user allowed reading pages on ${approval.host} in this chat. ` +
					`Retry web_fetch with ${approval.pathPreview} now and report the result; other websites still need their own approval.`
				);
		}
		if (approval.method === "SEARCH")
			return "The user allowed running that exact web_search query once. Retry web_search with that exact query now and report the result; any other unusual query still needs its own approval.";
		if (approval.method === "OPEN")
			return (
				`The user allowed opening ${approval.pathPreview} in the browser once. ` +
				'Retry browser(action: "open") with that exact URL now and report the result; any other URL still needs its own approval.'
			);
		if (approval.method === "ACT")
			return (
				`The user allowed the browser action "${approval.pathPreview}" once. ` +
				'Retry that exact browser(action: "act") call now (call browser(action: "snapshot") first if your ref or gen is missing or stale) and report the result; any other action still needs its own approval.'
			);
		if (approval.method === "UPLOAD")
			return (
				`The user allowed the browser upload "${approval.pathPreview}" once. ` +
				'Retry that exact browser(action: "upload") call now (call browser(action: "snapshot") first if your ref or gen is missing or stale) and report the result; any other upload still needs its own approval.'
			);
		return (
			`The user allowed fetching ${approval.pathPreview} once. ` +
			"Retry web_fetch with that exact URL now and report the result; any other URL still needs its own approval."
		);
	}
	if (approval.kind === "memory")
		return (
			`The user allowed the ${approval.method} memory change (${approval.pathPreview}). ` +
			"It is saved; continue what you were doing and report the result."
		);
	return (
		`The user allowed exactly one ${approval.method} request to ${approval.host} with the path ${JSON.stringify(approval.pathPreview)}, once. ` +
		"Retry that same request now and report the result; any other request still needs its own approval."
	);
}

function approvalRetryDraft(
	approval: Readonly<Approval>,
	content = approvalRetryText(approval),
): InputSubmissionDraft & RoomRetryDraft {
	return {
		type: "input",
		content,
		requestId: `approve:${approval.id}`,
		entry: {
			kind: APPROVAL_RETRY_ENTRY_KIND,
			data: { id: approval.id, host: approval.host, method: approval.method },
		},
	};
}

/** One connector tool call a bot wants to make, as `raiseTool` records it (connectors.ts, decision D3). */
export type ToolApprovalRequest = {
	rule?: Approval["rule"];
	reason?: Approval["reason"];
	bot: BotRecord;
	conversationId: ConversationId;
	/** The tool task that made the call (a rerun of it raises no second card). */
	task: number;
	callId: string;
	/** The MCP server's name: `Approval.host` on the card. */
	server: string;
	/** The connector account id this call targets (absent -> `"default"`). */
	account?: string;
	/** The MCP tool's own name: `Approval.method` on the card. */
	tool: string;
	/** The arguments as plain text: `Approval.pathPreview`, what the user reads on the card. */
	argsText: string;
	/** `connector-grants.ts argsHash` of those arguments: what the one-shot grant matches. */
	argsHash: string;
	/** Internal card kind for the shared Computer gate. */
	kind?: "tool" | "computer";
	/** Parked `beforeTool` signal to wake in-place when this card is decided (no synthetic retry). */
	parkedSignal?: ParkedApprovalSignal;
};

/** One connector "review" tool call auto-allowed by an owner rule: written as a durable audit record, never a card. */
export type AutoAllowedToolRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	server: string;
	account?: string;
	tool: string;
	argsText: string;
	argsHash: string;
	rule: { kind: "matched"; text: string };
	at: number;
};

/**
 * What `raiseTool` did: stored the card (`raised`), found that the user already has it (`duplicate`: same conversation,
 * bot, server, tool and argument hash still pending, or this very tool task raised it), or refused because the
 * conversation already waits on `MAX_CARDS_PER_CALL` tool cards (`capped`, with how many wait).
 */
export type ToolApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "duplicate"; approval?: Readonly<Approval> }
	| { kind: "capped"; pendingCards: number };

/** One quarantined memory write from a tainted 1:1 turn awaiting owner confirmation (`memory.ts`). */
export type MemoryApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	/** Quarantine id (`Approval.argsHash`). */
	quarantineId: string;
	/** Memory action (`"add" | "update" | "remove"`, `Approval.method`). */
	action: "add" | "update" | "remove";
	/** Plain-language summary shown on the card (`Approval.pathPreview`). */
	summary: string;
	/** Full note text or change details (`Approval.body`). */
	body: string;
};

/** `raiseMemory`: stored (`raised`), duplicate (`duplicate`), or capped (`capped`). */
export type MemoryApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "duplicate"; approval: Readonly<Approval> }
	| { kind: "capped"; pendingCards: number };

/** The sha256 hex of a skill body: stored on the card, re-checked when the skill is written. */
export function skillBodyHash(body: string): string {
	return createHash("sha256").update(body, "utf8").digest("hex");
}

/** One skill save proposal a bot wants the owner to approve (`skills.ts`). */
export type SkillApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	scope: "bot" | "shared";
	name: string;
	description: string;
	/** The full body the card shows; `argsHash` of the card is its `skillBodyHash`. */
	body: string;
};

export type SkillApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "duplicate"; approval: Readonly<Approval> }
	| { kind: "capped"; pendingCards: number };

/** The sha256 hex of a proposed bot's canonical `{name, role}`: stored on the card, re-checked when the bot is made. */
export function botProposalHash(name: string, role: string): string {
	return createHash("sha256").update(JSON.stringify({ name, role }), "utf8").digest("hex");
}

/** One bot proposal the owner is asked to approve (`bot-designer.ts`). */
export type BotApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	name: string;
	role: string;
};

/** `raiseBot`: stored (`raised`), or one bot card already waits in this chat (`pending`). */
export type BotApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "pending"; approval: Readonly<Approval> };

/** One `web_fetch` URL that needs owner approval (`web.ts` URL-provenance rule). */
export type WebApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	host: string;
	url: string;
	/** Defaults to `"GET"` (`web_fetch`); `"OPEN"`, `"ACT"`, `"UPLOAD"` gate browser, and `"SEARCH"` gates suspicious `web_search` queries. */
	method?: "GET" | "OPEN" | "ACT" | "UPLOAD" | "SEARCH";
	/** Optional deterministic grant key hashed into `argsHash` (defaults to `url`). */
	grantKey?: string;
	/** Optional built-in safety guard reason shown on the card. */
	reason?: Approval["reason"];
};

/** A bot's first use of one Vault login (vault-login.ts): the card names the site, never the username or password. */
export type LoginApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	/** The host of the page the login would be filled on. */
	host: string;
	/** The Vault item id (the remembered grant is per bot + item). */
	item: string;
	/** The login's label for the card: its first website. */
	label: string;
};

/** What `raiseLogin` did; a `duplicate` names the card that already answers (pending, or decided for this task). */
export type LoginApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "duplicate"; approval: Readonly<Approval> }
	| { kind: "capped"; pendingCards: number };

/** What `cancelIn` decided: the cards it cancelled, and every approval id whose unused grant must be dropped. */
export type CancelResult = { cancelled: string[]; revoke: string[] };

/** What the user can do with a card. "Always allow" is deferred (docs/m3-design.md decision 3). */
export type ApprovalDecision = "allow" | "deny";

/** M3b approvals: the doc family (approval-store.ts), the grant file the launcher reads, and the bash wrapper. */
/** Scope for allowing a request: single-use by default, or chat-wide host read grant on chat web read cards. */
export type ApprovalGrantScope = "once" | "chat";

export type Approvals = {
	/** Install in the registry: the bash wrapper that raises cards after a command. */
	extension: Extension;
	/** Give the extension the open harness; `openBotHarness` calls it before `resume()`. */
	attach(harness: Harness): void;
	/**
	 * At startup, finish every Allow whose side effects a crash cut off: a card stored `allowed` without
	 * `grantWritten` writes its one-shot grant (or skill, or new bot) and submits its retry through the same path a
	 * live `decide` takes, Stop-cancel re-check included. Idempotent: a card that already recorded `grantWritten`
	 * grants nothing again, and the retry's stable `requestId` admits at most one retry.
	 */
	recoverAllowedCards(): Promise<void>;
	/**
	 * The user's decision on `id`: `allow` writes the one-shot grant and submits the retry (`requestId: approve:<id>`);
	 * `deny` writes nothing. Idempotent — a card that already reached a final state comes back unchanged, and one a
	 * newer message cancelled is returned as it is. Resolves the approval afterwards, or undefined when the bot or the
	 * approval is gone.
	 */
	decide(
		botSlug: string,
		conversationId: ConversationId,
		id: string,
		decision: ApprovalDecision,
		scope?: ApprovalGrantScope,
	): Promise<Readonly<Approval> | undefined>;
	/**
	 * Inside a commit: cancel this chat's pending cards (`cancelled`, decided by the user) and return their ids, so the
	 * caller can drop their grants with `dropGrants` once the commit is stored. Used by the user-message path (and by
	 * `rooms.ts` for a group-chat message and a room delete), so the message and the cancellations commit together. A
	 * room card's cancel is also appended to the room's log (`approval-update` in the thread). With `origin`, only the
	 * cards of that origin are cancelled and revoked (a group chat's Stop: the bots' own hand-offs, G4 S5).
	 */
	cancelIn(tx: Tx, conversationId: ConversationId, origin?: ApprovalOrigin): Promise<CancelResult>;
	/**
	 * Inside a commit: cancel this chat's pending cards tagged with `askRequest` (`cancelled`, decided by the user) and
	 * return their ids plus every tagged card id (already allowed ones included) whose one-shot grant the caller must
	 * drop once the commit is stored. Remembered vault logins are never dropped (decision D1).
	 */
	cancelForAsk(tx: Tx, conversationId: ConversationId, askRequest: string): Promise<CancelResult>;
	/** Finally deny due routine job cards; expire other due cards. Returns ids for grant cleanup. */
	expireIn(tx: Tx, conversationId: ConversationId): Promise<string[]>;
	/** Cancel this chat's pending cards in one commit, then drop their grants (a test or a later UI calls this). */
	cancelFor(botSlug: string, conversationId: ConversationId): Promise<Readonly<Approval>[]>;
	/** Deny routine job cards or expire other cards past their TTL, then drop their grants. */
	expireDue(botSlug: string, conversationId: ConversationId): Promise<Readonly<Approval>[]>;
	/**
	 * Admit a user message and cancel this chat's pending cards (plus any of its grants still unused) in the SAME commit:
	 * the message and the cancellations are stored together, or neither is. The grants are in the launcher's file, so
	 * they are dropped once the commit is stored. Returns the submission, as `conversation.submit` would.
	 */
	submitUserMessage(conversation: Conversation, draft: InputSubmissionDraft): Promise<Submission>;
	/** Admit a user message and report the approvals this commit cancelled. A replay reports zero. */
	submitUserMessageWithCancellation(
		conversation: Conversation,
		draft: InputSubmissionDraft,
	): Promise<{ submission: Submission; cancelled: number }>;
	/** Remove the grants of cards `ids` of `conversationId` from the launcher's file (never a doc write). */
	dropGrants(botSlug: string, conversationId: ConversationId, ids: readonly string[]): void;
	/** Remove the CONNECTOR tool grants of cards `ids` of `conversationId` (connector-grants.ts); never a doc write. */
	dropToolGrants(botSlug: string, conversationId: ConversationId, ids: readonly string[]): void;
	/** Drop unused GET grants of cards `ids` of `conversationId` after a final automatic denial. */
	dropWebGrants(botSlug: string, conversationId: ConversationId, ids: readonly string[]): void;
	/** Every approval of a conversation, oldest first. */
	list(conversationId: ConversationId): Promise<readonly Readonly<Approval>[]>;
	/** One approval, or undefined. */
	get(conversationId: ConversationId, id: string): Promise<Readonly<Approval> | undefined>;
	/**
	 * Store one card for a blocked connector tool call (docs/connectors-design.md D3, connectors.ts). Like an egress
	 * `raise` it never stores a card the user already has: the same bot, server, tool and argument hash still pending is a
	 * `duplicate` (a script may call one write fifty times in a loop and the user decides once), and a tool task that
	 * already raised this exact call after a crash is a `duplicate` too. A conversation that already waits on
	 * `MAX_CARDS_PER_CALL` tool cards gets `capped` instead of a card, so a runaway script cannot bury the user; the gate
	 * tells the model that. The message the model reads is the gate's block reason, not a diagnostic here.
	 */
	raiseTool(request: ToolApprovalRequest): Promise<ToolApprovalOutcome>;
	/** Store a durable audit record for an auto-allowed connector "review" call (no chat card, no push). */
	recordAutoAllowedTool(request: AutoAllowedToolRequest): Promise<Readonly<Approval>>;
	/** Store one card for a proposed skill save (`skills.ts`). */
	raiseSkill(request: SkillApprovalRequest): Promise<SkillApprovalOutcome>;
	/** Store one card for a `web_fetch` URL needing approval (`web.ts`). */
	raiseWeb(request: WebApprovalRequest): Promise<ToolApprovalOutcome>;
	/** Store one card for a bot's first use of a Vault login; an Allow is remembered per bot + item (vault-grants.ts). */
	raiseLogin(request: LoginApprovalRequest): Promise<LoginApprovalOutcome>;
	/** Store the one pending card for a proposed bot (`bot-designer.ts`); `pending` when one already waits. */
	raiseBot(request: BotApprovalRequest): Promise<BotApprovalOutcome>;
	/** Store one card for a proposed App Pack install or update (`app-designer.ts`). */
	raiseApp(request: AppApprovalRequest): Promise<AppApprovalOutcome>;
	/** Store one card for a quarantined memory write from a tainted 1:1 turn (`memory.ts`). */
	raiseMemory(request: MemoryApprovalRequest): Promise<MemoryApprovalOutcome>;
	/** Register the handler called when the owner allows a `bot` approval card (`bot-designer.ts`). */
	onAllowBot(handler: (approval: Readonly<Approval>) => Promise<void>): void;
	/** Register the handler called when the owner allows a `skill` approval card (`skills.ts`). */
	onAllowSkill(handler: (approval: Readonly<Approval>) => Promise<void>): void;
	/** Register the handler called when the owner allows an `app` approval card (`app-designer.ts`). */
	onAllowApp(handler: (approval: Readonly<Approval>) => Promise<void>): void;
	/** Register the handler called when the owner allows a `memory` approval card (`memory.ts`). */
	onAllowMemory(handler: (approval: Readonly<Approval>) => Promise<void>): void;
	/** Register the handler called when the owner denies or cancels a `memory` approval card (`memory.ts`). */
	onDenyMemory(handler: (approval: Readonly<Approval>) => Promise<void>): void;
	/** Register how an Allow on a group-chat card retries (`rooms.ts`); without one such a card gets no retry. */
	onRoomRetry(handler: RoomRetryHandler): void;
};

/** One proposed App Pack install or update raised by `propose_app` (`app-designer.ts`). */
export type AppApprovalRequest = {
	bot: BotRecord;
	conversationId: ConversationId;
	task: number;
	callId: string;
	/** App pack id (`Approval.host`). */
	packId: string;
	/** `"install"` or `"update"` (`Approval.method`). */
	action: "install" | "update";
	/** Plain-language summary shown directly on the card (`Approval.pathPreview`). */
	summary: string;
	/** Canonical SHA-256 hash of the pack (`Approval.argsHash`). */
	hash: string;
	/** Full technical preview (`app.json`, `SKILL.md`, `handler.js`, optional dry-run sample) (`Approval.body`). */
	body: string;
};

/** `raiseApp`: stored (`raised`), duplicate of an already-waiting card (`duplicate`), or capped (`capped`). */
export type AppApprovalOutcome =
	| { kind: "raised"; approval: Readonly<Approval> }
	| { kind: "duplicate"; approval: Readonly<Approval> }
	| { kind: "capped"; pendingCards: number };

/**
 * The retry after an Allow on a card raised in a group-chat conversation, inside the commit that would have admitted it
 * directly. The room runs it as a room turn, so the room's floor applies and the answer reaches the group chat.
 */
export type RoomRetryHandler = (
	tx: Tx,
	retry: {
		room: string;
		slug: string;
		conversation: ConversationId;
		approval: string;
		/** The card came from a teammate's request or a floor turn (origin `bot`): the retry keeps those limits. */
		restricted: boolean;
		draft: RoomRetryDraft;
	},
) => Promise<void>;

/** The retry input as the room turn admits it (JSON, kept in the room task's checkpoint). */
export type RoomRetryDraft = {
	content: string;
	requestId: string;
	entry: { kind: string; data: { id: string; host: string; method: string } };
};

export type ApprovalsOptions = {
	/** The owner rule check, installed by the harness. */
	judge?: RuleJudge;
	/** The install's data directory: the egress channel is `<dataDir>/state/egress/<bot>`. */
	dataDir: string;
	/** The harness clock (epoch ms); default `Date.now`. Tests pass a controllable one. */
	now?: () => number;
	/**
	 * Called once per card after the commit that stored it, with the entry the "needs you" wait counts (M7b1) and the
	 * room when the card lives in a group chat: the `approval-ref` mirror in the PARENT chat for a job's card (the seen
	 * markers count parent entries), the pointer in the room's log for a group chat's card, the card's own entry for a
	 * 1:1 card. Not called for a card with nothing to show (a room conversation whose room is gone). Must not throw into
	 * the run.
	 */
	onRaised?: (approval: Readonly<Approval>, raised: RaisedCard) => void;
};

/**
 * Where a raised card notifies from (G4 S4, docs/group-chat-design.md §19): the entry of the log the owner's unread
 * marker is kept in, and the room when that log belongs to a group chat (the target is then `room:<id>`, notify.ts
 * `roomTarget`).
 */
export type RaisedCard = {
	/** The log entry the wait counts: the card's `approval` entry, a job's `approval-ref` mirror, or a room's pointer. */
	entryId: number;
	/** Set for a card raised in a group chat: that room's id. */
	room?: string;
};

/** For `wrapTool`, which needs the tool's name only: the wrapper replaces `execute` and keeps every other field. */
const BASH_REF: ToolRegistration = {
	name: "bash",
	description: "",
	parameters: {},
	execute: async () => ({ output: [{ type: "text", text: "" }] }),
};

/**
 * The approvals of one install. Nothing is written until a command is actually refused: no docs, no files, no entries.
 */
export function createApprovals(options: ApprovalsOptions): Approvals {
	let harness: Harness | undefined;
	let skillAllowedHandler: ((approval: Readonly<Approval>) => Promise<void>) | undefined;
	let botAllowedHandler: ((approval: Readonly<Approval>) => Promise<void>) | undefined;
	let appAllowedHandler: ((approval: Readonly<Approval>) => Promise<void>) | undefined;
	let memoryAllowedHandler: ((approval: Readonly<Approval>) => Promise<void>) | undefined;
	let memoryDeniedHandler: ((approval: Readonly<Approval>) => Promise<void>) | undefined;
	let roomRetryHandler: RoomRetryHandler | undefined;
	const clock = options.now ?? Date.now;
	const open = (): Harness => {
		if (!harness) throw new Error("approvals are not attached to a harness");
		return harness;
	};
	const grants = (botSlug: string) => egressDirFor(options.dataDir, botSlug);

	/**
	 * When `conversationId` is a job's child conversation (Jobs S3): its job id and parent conversation, so the card's
	 * mirror entry lands in the parent chat. Read by snapshot so a chat that was never a job child keeps no doc.
	 */
	async function jobRefOf(
		conversationId: ConversationId,
	): Promise<{ parent: ConversationId; jobId: string } | undefined> {
		const meta = await open().snapshot(JobMetaDoc, conversationId, ctx);
		if (!meta?.jobId) return undefined;
		return { parent: meta.parentConversation as ConversationId, jobId: meta.jobId };
	}

	/**
	 * When `conversationId` is a bot's room conversation (G4 S2): the room's id and its log conversation, so the card is
	 * stored with its place in the group chat's thread (`addApproval` appends the pointer in the same commit). Undefined
	 * for a 1:1 chat, a job, or a room that was deleted (such a card has no thread to show in, and notifies nothing).
	 */
	async function roomRefOf(
		conversationId: ConversationId,
		botRecord: BotRecord,
	): Promise<{ room: string; roomLog: number } | undefined> {
		const room = Object.entries(botRecord.roomConversations ?? {}).find(
			([, id]) => Number(id) === Number(conversationId),
		)?.[0];
		if (room === undefined) return undefined;
		const stored = await readRoom(open(), room);
		return stored ? { room, roomLog: stored.logConversation } : undefined;
	}

	/**
	 * Where a refused attempt came from: a routine run, the user's own ask, or another bot's turn. In a room
	 * conversation a run that holds only user-origin room turns is the user asking (`chat`); one that holds a
	 * teammate's request or a floor turn (`restricted`, rooms-store.ts) is `bot`. Unknown = the stricter `bot`.
	 */
	async function originOf(
		conversationId: ConversationId,
		botRecord: BotRecord,
	): Promise<ApprovalOrigin> {
		const meta = await open().snapshot(JobMetaDoc, conversationId, ctx);
		if (meta?.jobId && meta.kind === "routine") return "routine";
		const live = await open().snapshot(LiveDoc, conversationId, ctx);
		const inputs = live?.run?.inputs.map(Number) ?? [];
		const run = await open().snapshot(RoutineRunDoc, conversationId, ctx);
		if (run && inputs.some((input) => run.submissions.includes(input))) return "routine";
		if (Number(conversationId) === Number(botRecord.conversationId)) return "chat";
		const room = await open().snapshot(RoomRunDoc, conversationId, ctx);
		const fromRoom = inputs.filter((input) => room?.submissions.includes(input));
		if (fromRoom.length === 0) return "bot";
		return fromRoom.some((input) => room?.restricted?.includes(input)) ? "bot" : "chat";
	}

	type AskCardTag = {
		askRequest: string;
		askerConversation: number;
		rootAskerConversation?: number;
		askHops?: number;
		chain?: string;
	};

	function objectData(data: unknown): Record<string, unknown> {
		return typeof data === "object" && data !== null && !Array.isArray(data)
			? (data as Record<string, unknown>)
			: {};
	}

	async function hasSingleRunInput(conversationId: ConversationId): Promise<boolean> {
		const live = await open().snapshot(LiveDoc, conversationId, ctx);
		return live?.run?.inputs.length === 1;
	}

	/**
	 * When the run's sole input is a teammate ask (or an `approve:` retry of a card tagged with one), return its ask
	 * fields so the new card gets `origin: "bot"`, the 30-minute TTL, and Stop-cancel tags.
	 */
	async function activeAskContext(
		tx: Tx,
		conversationId: ConversationId,
	): Promise<AskCardTag | undefined> {
		const live = await tx.doc(LiveDoc, conversationId);
		if (live.run?.inputs.length !== 1) return undefined;
		const inputId = live.run.inputs[0];
		if (inputId === undefined) return undefined;
		const sub = await tx.submission(inputId);
		if (sub?.type !== "input" || sub.entry === undefined) return undefined;
		const entry = await tx.entry(sub.entry);
		if (!entry) return undefined;
		if (entry.kind === ASK_ENTRY_KIND) {
			const data = objectData(entry.data);
			if (typeof sub.requestId !== "string" || sub.requestId === "") return undefined;
			if (typeof data.asker !== "number") return undefined;
			const rootAskerConversation =
				typeof data.rootAsker === "number" ? data.rootAsker : data.asker;
			return {
				askRequest: sub.requestId,
				askerConversation: data.asker,
				rootAskerConversation,
				...(typeof data.hops === "number" ? { askHops: data.hops } : {}),
				...(typeof data.chain === "string" ? { chain: data.chain } : {}),
			};
		}
		if (entry.kind === APPROVAL_RETRY_ENTRY_KIND) {
			const data = objectData(entry.data);
			if (typeof data.id !== "string" || data.id === "") return undefined;
			const index = await tx.doc(ApprovalIndexDoc, conversationId);
			if (!index.ids.includes(data.id)) return undefined;
			const retried = await tx.doc(ApprovalDoc, conversationId, data.id, data.id);
			if (!retried.askRequest || retried.askerConversation === undefined) return undefined;
			return {
				askRequest: retried.askRequest,
				askerConversation: retried.askerConversation,
				rootAskerConversation: retried.rootAskerConversation ?? retried.askerConversation,
				...(retried.askHops !== undefined ? { askHops: retried.askHops } : {}),
				...(retried.chain !== undefined ? { chain: retried.chain } : {}),
			};
		}
		return undefined;
	}

	async function pauseRoutineDeadline(
		tx: Tx,
		ref: { parent: ConversationId; jobId: string },
		origin: ApprovalOrigin,
	): Promise<void> {
		if (origin !== "routine") return;
		const job = await tx.doc(JobDoc, ref.parent, ref.jobId, ref.jobId);
		// The server may stop before the job's await loop observes the card.
		if (job.kind === "routine") job.needsYouSince ??= clock();
	}

	/**
	 * Start the "needs you" wait for one stored card (G4 S4, docs/group-chat-design.md §19), from the entry the owner's
	 * unread marker counts: a job's card the `approval-ref` mirror in the parent chat, a group chat's card the pointer in
	 * the room's log, a 1:1 card its own entry. A room conversation whose room is gone has no pointer and no thread, so
	 * its card notifies nothing. A notification problem never fails the run or the tool call.
	 */
	function notifyRaised(
		approval: Readonly<Approval>,
		conversationId: ConversationId,
		botRecord: BotRecord,
		refs: { jobRef?: { parent: ConversationId; jobId: string }; roomRef?: { room: string } },
		entries: { entryId?: number; refEntryId?: number; roomEntryId?: number },
	): void {
		let raised: RaisedCard | undefined;
		if (refs.jobRef !== undefined) {
			if (entries.refEntryId !== undefined) raised = { entryId: entries.refEntryId };
		} else if (refs.roomRef !== undefined) {
			if (entries.roomEntryId !== undefined)
				raised = { entryId: entries.roomEntryId, room: refs.roomRef.room };
		} else if (
			Number(conversationId) === Number(botRecord.conversationId) &&
			entries.entryId !== undefined
		)
			raised = { entryId: entries.entryId };
		if (!raised) return;
		try {
			options.onRaised?.(approval, raised);
		} catch {
			// a notification problem never fails the run or the tool call
		}
	}

	/** Turn refused attempts into cards, in one commit, with a diagnostic the model can act on. */
	async function raise(
		botRecord: BotRecord,
		conversationId: ConversationId,
		api: ToolExecutionApi,
		attempts: readonly BlockedAttempt[],
	): Promise<readonly Readonly<Approval>[]> {
		const existing = await listApprovals(open(), conversationId);
		// One card per distinct {host, method, path, pathHash} of this call, and none for a call that already raised one: a client
		// that retried four times, or a tool task that reruns after a crash, must not bury the user in identical cards.
		const seen = new Set(
			existing
				.filter((approval) => approval.status === "pending" || approval.task === Number(api.taskId))
				.map(
					(approval) =>
						`${approval.host} ${approval.method} ${approval.pathPreview} ${approval.argsHash}`,
				),
		);
		const fresh = attempts.filter((attempt) => {
			const key = `${attempt.host} ${attempt.method} ${attempt.path} ${attempt.pathHash ?? ""}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		if (fresh.length === 0) return [];
		const allowedFresh: BlockedAttempt[] = [];
		const breakerMessages: string[] = [];
		for (const attempt of fresh) {
			const hostLower = attempt.host.toLowerCase();
			const methodLower = attempt.method.toLowerCase();
			const breaker = await checkDenialBreaker(open(), conversationId, [
				`egress:${hostLower}:${methodLower}`,
				`egress:${hostLower}`,
			]);
			if (breaker.tripped) {
				breakerMessages.push(denialBreakerBlockText(breaker.label, breaker.count));
			} else {
				allowedFresh.push(attempt);
			}
		}
		if (breakerMessages.length > 0) {
			api.diagnostic({
				severity: "warn",
				code: "approval_denied_breaker",
				message: breakerMessages.join(" "),
			});
		}
		if (allowedFresh.length === 0) return [];
		// A runaway loop must not bury the user: the first cards get a decision each, the rest are one note.
		const carded = allowedFresh.slice(0, MAX_CARDS_PER_CALL);
		const more = allowedFresh.length - carded.length;
		const origin = await originOf(conversationId, botRecord);
		const checkAsk = await hasSingleRunInput(conversationId);
		const jobRef = await jobRefOf(conversationId);
		const roomRef = await roomRefOf(conversationId, botRecord);
		const now = clock();
		/** The entries of each card, by id: its own, its job's parent mirror, its group chat's pointer. */
		const stored = new Map<
			string,
			{ entryId: number; refEntryId?: number; roomEntryId?: number }
		>();
		const created = await open().commit(async (tx) => {
			stored.clear(); // a retried commit starts over
			const ask = checkAsk ? await activeAskContext(tx, conversationId) : undefined;
			const cardOrigin: ApprovalOrigin = ask ? "bot" : origin;
			const added: Readonly<Approval>[] = [];
			for (const attempt of carded) {
				const { approval, roomEntryId } = await addApproval(tx, conversationId, {
					bot: botRecord.slug,
					origin: cardOrigin,
					...(ask ?? {}),
					kind: "egress",
					...(jobRef ? { jobId: jobRef.jobId } : {}),
					...(roomRef ?? {}),
					host: attempt.host,
					method: attempt.method,
					pathPreview: attempt.path,
					argsHash: attempt.pathHash ?? "",
					...(attempt.blockedHeaders && attempt.blockedHeaders.length > 0
						? { body: `Extra request headers: ${attempt.blockedHeaders.join(", ")}` }
						: {}),
					// The user's own chat has no TTL (the user is right there); a routine or bot card expires, so a stale
					// card cannot sit in "Needs you" for hours.
					// A card raised in a ROOM conversation expires like a bot's, even with origin `chat` (docs/group-chat-design.md
					// §19, decided): a message cancels only the bots it addresses, so a card to a bot the user stops
					// addressing would otherwise sit in "Needs you" forever.
					expiresAt:
						cardOrigin === "chat" && Number(conversationId) === Number(botRecord.conversationId)
							? 0
							: now +
								(cardOrigin === "routine" && jobRef ? ROUTINE_APPROVAL_TTL_MS : APPROVAL_TTL_MS),
					at: attempt.at,
					task: Number(api.taskId),
					callId: api.callId,
				});
				added.push(approval);
				// Display only: a write of `kind` and `data` alone never reaches the model (harness/types.d.ts:861-863).
				const entry = await tx.appendEntry(conversationId, {
					kind: APPROVAL_ENTRY_KIND,
					data: { id: approval.id },
				});
				const entries: { entryId: number; refEntryId?: number; roomEntryId?: number } = {
					entryId: Number(entry.id),
				};
				stored.set(approval.id, entries);
				if (roomEntryId !== undefined) entries.roomEntryId = roomEntryId;
				if (jobRef) {
					await pauseRoutineDeadline(tx, jobRef, cardOrigin);
					// The parent's copy drives its timeline and "Needs you"; the seen markers count parent entries.
					const ref = await tx.appendEntry(jobRef.parent, {
						kind: APPROVAL_REF_ENTRY_KIND,
						data: { id: approval.id, conversation: Number(conversationId), jobId: jobRef.jobId },
					});
					entries.refEntryId = Number(ref.id);
				}
			}
			return added;
		}, ctx);
		const refs = { ...(jobRef ? { jobRef } : {}), ...(roomRef ? { roomRef } : {}) };
		for (const approval of created)
			notifyRaised(approval, conversationId, botRecord, refs, stored.get(approval.id) ?? {});
		api.diagnostic({
			severity: "warn",
			code: "approval_needed",
			message: approvalDiagnostic(created, more),
		});
		return created;
	}

	/** Read the channel after a command that ran in the sandbox and turn it into cards. */
	async function raiseAfterCommand(api: ToolExecutionApi, runId: string): Promise<void> {
		const botRecord = await botForConversation(open(), api.conversationId);
		if (!botRecord) return;
		// A card from an earlier routine or bot run that is past its TTL stops being actionable here: every command is a
		// natural moment to sweep, and nothing else drives the clock in this slice (no UI, no route).
		await expireDue(botRecord.slug, api.conversationId);
		const dir = grants(botRecord.slug);
		// Taken by rename, scoped to THIS run's `blocked.<runId>.jsonl` so concurrent runs never hijack each other's
		// approvals. If raising throws they go back; a crash in between leaves a file the next take recovers.
		const taken = takeBlocked(dir, { runId });
		if (taken.attempts.length === 0) {
			taken.done();
			return;
		}
		try {
			await raise(botRecord, api.conversationId, api, taken.attempts);
		} catch (error) {
			taken.restore();
			throw error;
		}
		taken.done();
	}

	/** The bash wrapper: run the command, then raise what the launcher logged while it ran. */
	function wrappedBash(tool: ToolRegistration): ToolRegistration {
		return {
			...tool,
			execute: async (args, api, context) => {
				const runId = `t${Number(api.taskId)}-${api.callId}`;
				const botRecord = await botForConversation(open(), api.conversationId);
				const dir = botRecord ? grants(botRecord.slug) : undefined;
				if (dir) {
					let tainted = false;
					try {
						const h = open();
						const conv = await h.conversation(api.conversationId, context);
						const jobMeta = await api.snapshot(JobMetaDoc, api.conversationId, context);
						const taintApi: TaintApi = {
							conversationId: api.conversationId,
							snapshot: api.snapshot.bind(api),
							entries: (q, limit, cursor, c) =>
								conv ? conv.entries(q, limit, cursor, c) : Promise.resolve({ items: [] }),
							entry: async (id, c) =>
								conv
									? (await conv.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, c))
											.items[0]
									: undefined,
						};
						const sources = await detectTaintSources(taintApi, context, h, jobMeta);
						tainted = hasExternalTaint(sources);
					} catch {
						// Fail closed if taint detection cannot run.
						tainted = true;
					}
					setActiveRun(dir, {
						runId,
						taskId: Number(api.taskId),
						conversationId: Number(api.conversationId),
						at: clock(),
						tainted,
					});
				}
				try {
					return await tool.execute(args, api, context);
				} finally {
					if (dir) clearActiveRun(dir, runId);
					// In a finally: a command that timed out or threw still made attempts worth a card, and a failure here
					// must never mask the tool's own error. Logged rather than swallowed: a card lost this way is invisible
					// to the model, so it must not vanish silently.
					await raiseAfterCommand(api, runId).catch((error) => {
						process.stderr.write(
							`pi-bot approvals: could not raise the egress card: ${error instanceof Error ? error.message : String(error)}\n`,
						);
					});
				}
			},
		};
	}

	/**
	 * This chat's approval ids, or [] when it never had one. Read through the harness, never `tx.doc()`: `tx.doc()`
	 * CREATES an absent document, so a chat that never needed an approval would get an index doc from its first message.
	 */
	async function knownIds(conversationId: ConversationId): Promise<readonly string[]> {
		return (await open().snapshot(ApprovalIndexDoc, conversationId, ctx))?.ids ?? [];
	}

	/**
	 * The display-only decision entry, inside the caller's commit: always in the card's own conversation, and for a job's
	 * card also in the parent chat's `approval-ref` mirror (Jobs S3), so an open parent tab updates on its own stream, and
	 * for a group chat's card in the room's log.
	 */
	async function appendDecision(
		tx: Tx,
		conversationId: ConversationId,
		doc: Readonly<Pick<Approval, "id" | "status" | "jobId" | "room" | "roomLog">>,
	): Promise<void> {
		await tx.appendEntry(conversationId, {
			kind: APPROVAL_DECISION_ENTRY_KIND,
			data: { id: doc.id, status: doc.status },
		});
		// A group chat's card is shown from the room's log: the decision reaches an open room stream there (G4 S2).
		if (doc.room !== undefined && doc.roomLog !== undefined)
			await tx.appendEntry(doc.roomLog as unknown as ConversationId, {
				kind: APPROVAL_DECISION_ENTRY_KIND,
				data: { id: doc.id, status: doc.status, conversation: Number(conversationId) },
			});
		if (doc.jobId !== undefined) {
			const meta = await tx.doc(JobMetaDoc, conversationId);
			if (meta.parentConversation !== 0)
				await tx.appendEntry(meta.parentConversation as ConversationId, {
					kind: APPROVAL_DECISION_ENTRY_KIND,
					data: {
						id: doc.id,
						status: doc.status,
						conversation: Number(conversationId),
						jobId: doc.jobId,
					},
				});
		}
	}

	/**
	 * Cancel pending cards through `tx` (of `origin` only, when given). `cancelled` are the ids it cancelled; `revoke` is
	 * EVERY approval id of this chat (of that origin), because a card already `allowed` keeps its decision but its unused
	 * grant must not outlive the user's next message or Stop (the caller drops the grants of `revoke` once the commit is
	 * stored).
	 */
	async function cancelIn(
		tx: Tx,
		conversationId: ConversationId,
		origin?: ApprovalOrigin,
	): Promise<CancelResult> {
		const index = await tx.doc(ApprovalIndexDoc, conversationId);
		const cancelled: string[] = [];
		const revoke: string[] = [];
		const now = clock();
		for (const id of index.ids) {
			const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
			if (origin !== undefined && doc.origin !== origin) continue;
			revoke.push(id);
			if (doc.status !== "pending") continue;
			doc.status = "cancelled";
			doc.decidedBy = "user";
			doc.decidedAt = now;
			// A job card's cancel reaches the parent's mirror live, a room card's the room's log; a plain card's cancel
			// is not a decision.
			if (doc.jobId !== undefined || doc.room !== undefined)
				await appendDecision(tx, conversationId, doc);
			cancelled.push(id);
		}
		return { cancelled, revoke };
	}

	/**
	 * Cancel pending cards of `conversationId` tagged with `askRequest` inside the caller's commit. Returns both the
	 * cancelled ids and every tagged id (already allowed ones included) so the caller drops their one-shot grants once
	 * stored.
	 */
	async function cancelForAsk(
		tx: Tx,
		conversationId: ConversationId,
		askRequest: string,
	): Promise<CancelResult> {
		const index = await tx.doc(ApprovalIndexDoc, conversationId);
		const cancelled: string[] = [];
		const revoke: string[] = [];
		const now = clock();
		for (const id of index.ids) {
			const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
			if (doc.askRequest !== askRequest) continue;
			revoke.push(id);
			if (doc.status !== "pending") continue;
			doc.status = "cancelled";
			doc.decidedBy = "user";
			doc.decidedAt = now;
			await appendDecision(tx, conversationId, doc);
			cancelled.push(id);
		}
		return { cancelled, revoke };
	}

	/** Finalize due cards through `tx`, optionally deferring `appendDecision` so callers can `tx.signal` first. */
	async function expireInCollect(
		tx: Tx,
		conversationId: ConversationId,
		now = clock(),
	): Promise<{ ids: string[]; toAppend: Approval[] }> {
		const index = await tx.doc(ApprovalIndexDoc, conversationId);
		const ids: string[] = [];
		const toAppend: Approval[] = [];
		for (const id of index.ids) {
			const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
			if (doc.status !== "pending" || doc.expiresAt <= 0 || doc.expiresAt > now) continue;
			doc.status = "expired";
			if (doc.jobId !== undefined) {
				const meta = await tx.doc(JobMetaDoc, conversationId);
				if (meta.kind === "routine") {
					doc.status = "denied";
					doc.autoDenied = true;
					doc.decidedBy = "system";
				}
			}
			doc.decidedAt = now;
			if (doc.jobId !== undefined || doc.room !== undefined) toAppend.push({ ...doc });
			ids.push(id);
		}
		return { ids, toAppend };
	}

	/** Finalize due cards through `tx`; the caller drops their grants after commit. */
	async function expireIn(
		tx: Tx,
		conversationId: ConversationId,
		now = clock(),
	): Promise<string[]> {
		const { ids, toAppend } = await expireInCollect(tx, conversationId, now);
		for (const doc of toAppend) await appendDecision(tx, conversationId, doc);
		return ids;
	}

	const dropGrants = (
		botSlug: string,
		conversationId: ConversationId,
		ids: readonly string[],
	): void => {
		if (ids.length === 0) return;
		const dir = grants(botSlug);
		removeGrantsOfBatch(dir, Number(conversationId), ids);
		for (const id of ids) {
			removeComputerGrantsOf(dir, Number(conversationId), id);
		}
	};

	/** The connector tool grant file's directory for a bot (connector-grants.ts): the same per-bot egress directory. */
	const toolGrantDir = (botSlug: string): string => connectorGrantDir(options.dataDir, botSlug);

	/** Drop a decided-cancelled connector card's unused grant (a denial, a cancellation, a newer message). */
	const dropToolGrants = (
		botSlug: string,
		conversationId: ConversationId,
		ids: readonly string[],
	): void => {
		const dir = toolGrantDir(botSlug);
		for (const id of ids) removeConnectorGrantsOf(dir, Number(conversationId), id);
	};

	const webGrants = (botSlug: string): string => webGrantDir(options.dataDir, botSlug);

	const dropWebGrants = (
		botSlug: string,
		conversationId: ConversationId,
		ids: readonly string[],
	): void => {
		const dir = webGrants(botSlug);
		for (const id of ids) removeWebGrantsOf(dir, Number(conversationId), id);
	};

	// Two first calls at once (parallel tool calls) must leave ONE card: the check and the store run one at a time.
	let loginTail: Promise<unknown> = Promise.resolve();
	function raiseLogin(request: LoginApprovalRequest): Promise<LoginApprovalOutcome> {
		const run = loginTail.then(
			() => raiseLoginNow(request),
			() => raiseLoginNow(request),
		);
		loginTail = run.catch(() => undefined);
		return run;
	}

	async function raiseLoginNow(request: LoginApprovalRequest): Promise<LoginApprovalOutcome> {
		await expireDue(request.bot.slug, request.conversationId);
		const existing = await listApprovals(open(), request.conversationId);
		const duplicate = existing.findLast(
			(approval) =>
				approval.kind === "login" &&
				approval.bot === request.bot.slug &&
				approval.argsHash === request.item &&
				(approval.status === "pending" || approval.task === request.task),
		);
		if (duplicate) return { kind: "duplicate", approval: duplicate };
		const pendingCards = existing.filter(
			(approval) => approval.kind === "login" && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		return storeCard(request, {
			kind: "login",
			host: request.host,
			method: "LOGIN",
			pathPreview: request.label,
			argsHash: request.item,
		});
	}

	/** Commit one card + its chat entry, then the "needs you" notification (shared by the web and login cards). */
	async function storeCard(
		request: { bot: BotRecord; conversationId: ConversationId; task: number; callId: string },
		fields: {
			kind: "web" | "login";
			host: string;
			method: string;
			pathPreview: string;
			argsHash: string;
			reason?: Approval["reason"];
		},
	): Promise<{ kind: "raised"; approval: Readonly<Approval> }> {
		const origin = await originOf(request.conversationId, request.bot);
		const checkAsk = await hasSingleRunInput(request.conversationId);
		const jobRef = await jobRefOf(request.conversationId);
		const roomRef = await roomRefOf(request.conversationId, request.bot);
		const now = clock();
		let entryId: number | undefined;
		let refEntryId: number | undefined;
		const { approval, roomEntryId } = await open().commit(async (tx) => {
			const ask = checkAsk ? await activeAskContext(tx, request.conversationId) : undefined;
			const cardOrigin: ApprovalOrigin = ask ? "bot" : origin;
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin: cardOrigin,
				...(ask ?? {}),
				...(jobRef ? { jobId: jobRef.jobId } : {}),
				...(roomRef ?? {}),
				...fields,
				expiresAt:
					cardOrigin === "chat" &&
					Number(request.conversationId) === Number(request.bot.conversationId)
						? 0
						: now +
							(cardOrigin === "routine" && jobRef ? ROUTINE_APPROVAL_TTL_MS : APPROVAL_TTL_MS),
				at: now,
				task: request.task,
				callId: request.callId,
			});
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			if (jobRef) {
				await pauseRoutineDeadline(tx, jobRef, cardOrigin);
				const ref = await tx.appendEntry(jobRef.parent, {
					kind: APPROVAL_REF_ENTRY_KIND,
					data: {
						id: added.approval.id,
						conversation: Number(request.conversationId),
						jobId: jobRef.jobId,
					},
				});
				refEntryId = Number(ref.id);
			}
			return added;
		}, ctx);
		notifyRaised(
			approval,
			request.conversationId,
			request.bot,
			{ ...(jobRef ? { jobRef } : {}), ...(roomRef ? { roomRef } : {}) },
			{
				...(entryId === undefined ? {} : { entryId }),
				...(refEntryId === undefined ? {} : { refEntryId }),
				...(roomEntryId === undefined ? {} : { roomEntryId }),
			},
		);
		return { kind: "raised", approval };
	}

	async function raiseWeb(request: WebApprovalRequest): Promise<ToolApprovalOutcome> {
		// Sweep first: a card of this conversation that is past its TTL is not a duplicate and must not occupy the pending
		// cap, or an old expired card would keep a live request from ever being asked.
		await expireDue(request.bot.slug, request.conversationId);
		const existing = await listApprovals(open(), request.conversationId);
		const hash = urlHash(request.grantKey ?? request.url);
		const method = request.method ?? "GET";
		const sameUrl = (approval: Readonly<Approval>): boolean =>
			approval.kind === "web" &&
			approval.bot === request.bot.slug &&
			approval.method === method &&
			approval.argsHash === hash;
		const duplicate = existing.some(
			(approval) =>
				sameUrl(approval) && (approval.status === "pending" || approval.task === request.task),
		);
		if (duplicate) return { kind: "duplicate" };
		const pendingCards = existing.filter(
			(approval) => approval.kind === "web" && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		return storeCard(request, {
			kind: "web",
			host: request.host,
			method,
			pathPreview: request.url,
			argsHash: hash,
			...(request.reason ? { reason: request.reason } : {}),
		});
	}

	/**
	 * Store the card of one blocked connector tool call: the same doc family, TTL and display entry as an egress card, with
	 * `host` = the server, `method` = the tool and `pathPreview` = the arguments as plain text (decision D3).
	 *
	 * Two guards, both as in `raise` above (review MAJOR 2):
	 *  - Dedupe: a card for the same bot, server, tool and argument hash that is still pending IS the card this call needs,
	 *    whoever raised it — a script that calls one write 50 times leaves one card for the user. A card of this same tool
	 *    task counts even after a decision, so a rerun after a crash does not ask twice.
	 *  - Cap: at most `MAX_CARDS_PER_CALL` PENDING tool cards per conversation; past that the model is told to wait.
	 */
	// Serialize per-conversation raisers so concurrent calls cannot race on dedupe or MAX_CARDS_PER_CALL.
	function createPerConversationSerializer() {
		const tails = new Map<number, Promise<unknown>>();
		return function serialize<T>(conversationId: ConversationId, fn: () => Promise<T>): Promise<T> {
			const key = Number(conversationId);
			const prev = tails.get(key) ?? Promise.resolve();
			const run = prev.then(fn, fn);
			const tail = run.catch(() => undefined);
			tails.set(key, tail);
			void tail.finally(() => {
				if (tails.get(key) === tail) tails.delete(key);
			});
			return run;
		};
	}
	const serializeToolRaise = createPerConversationSerializer();
	const serializeMemoryRaise = createPerConversationSerializer();
	function raiseTool(request: ToolApprovalRequest): Promise<ToolApprovalOutcome> {
		return serializeToolRaise(request.conversationId, () => raiseToolNow(request));
	}

	async function raiseToolNow(request: ToolApprovalRequest): Promise<ToolApprovalOutcome> {
		await expireDue(request.bot.slug, request.conversationId);
		const kind = request.kind ?? "tool";
		const existing = await listApprovals(open(), request.conversationId);
		const sameCall = (approval: Readonly<Approval>): boolean =>
			approval.kind === kind &&
			approval.bot === request.bot.slug &&
			approval.host === request.server &&
			(kind !== "tool" || (approval.account ?? "default") === (request.account ?? "default")) &&
			approval.method === request.tool &&
			approval.argsHash === request.argsHash;
		const duplicate = existing.findLast(
			(approval) =>
				sameCall(approval) &&
				approval.status !== "auto-allowed" &&
				(approval.status === "pending" || approval.task === request.task),
		);
		if (duplicate) {
			if (
				request.parkedSignal &&
				duplicate.status === "pending" &&
				duplicate.task === request.task &&
				duplicate.callId === request.callId
			) {
				const parked = request.parkedSignal;
				const updated = await open().commit(
					(tx) => attachParkedSignal(tx, request.conversationId, duplicate.id, parked),
					ctx,
				);
				return { kind: "duplicate", approval: updated };
			}
			return { kind: "duplicate", approval: duplicate };
		}
		const pendingCards = existing.filter(
			(approval) => approval.kind === kind && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		const origin = await originOf(request.conversationId, request.bot);
		const checkAsk = await hasSingleRunInput(request.conversationId);
		const jobRef = await jobRefOf(request.conversationId);
		const roomRef = await roomRefOf(request.conversationId, request.bot);
		const now = clock();
		let entryId: number | undefined;
		let refEntryId: number | undefined;
		const { approval, roomEntryId } = await open().commit(async (tx) => {
			const ask = checkAsk ? await activeAskContext(tx, request.conversationId) : undefined;
			const cardOrigin: ApprovalOrigin = ask ? "bot" : origin;
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin: cardOrigin,
				...(ask ?? {}),
				...(jobRef ? { jobId: jobRef.jobId } : {}),
				...(roomRef ?? {}),
				kind,
				host: request.server,
				...(request.account ? { account: request.account } : {}),
				method: request.tool,
				pathPreview: request.argsText,
				argsHash: request.argsHash,
				...(request.rule ? { rule: request.rule } : {}),
				...(request.reason ? { reason: request.reason } : {}),
				...(request.parkedSignal ? { parkedSignals: [request.parkedSignal] } : {}),
				expiresAt:
					cardOrigin === "chat" &&
					Number(request.conversationId) === Number(request.bot.conversationId)
						? 0
						: now +
							(cardOrigin === "routine" && jobRef ? ROUTINE_APPROVAL_TTL_MS : APPROVAL_TTL_MS),
				at: now,
				task: request.task,
				callId: request.callId,
			});
			// Display only: a write of `kind` and `data` alone never reaches the model (harness/types.d.ts:861-863).
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			if (jobRef) {
				await pauseRoutineDeadline(tx, jobRef, cardOrigin);
				const ref = await tx.appendEntry(jobRef.parent, {
					kind: APPROVAL_REF_ENTRY_KIND,
					data: {
						id: added.approval.id,
						conversation: Number(request.conversationId),
						jobId: jobRef.jobId,
					},
				});
				refEntryId = Number(ref.id);
			}
			return added;
		}, ctx);
		notifyRaised(
			approval,
			request.conversationId,
			request.bot,
			{ ...(jobRef ? { jobRef } : {}), ...(roomRef ? { roomRef } : {}) },
			{
				...(entryId === undefined ? {} : { entryId }),
				...(refEntryId === undefined ? {} : { refEntryId }),
				...(roomEntryId === undefined ? {} : { roomEntryId }),
			},
		);
		return { kind: "raised", approval };
	}

	async function recordAutoAllowedTool(
		request: AutoAllowedToolRequest,
	): Promise<Readonly<Approval>> {
		return open().commit(
			(tx) =>
				addAutoAllowedApproval(tx, request.conversationId, {
					bot: request.bot.slug,
					origin: "chat",
					host: request.server,
					...(request.account ? { account: request.account } : {}),
					method: request.tool,
					pathPreview: request.argsText,
					argsHash: request.argsHash,
					rule: request.rule,
					at: request.at,
					task: request.task,
					callId: request.callId,
				}),
			ctx,
		);
	}

	async function raiseSkill(request: SkillApprovalRequest): Promise<SkillApprovalOutcome> {
		const existing = await listApprovals(open(), request.conversationId);
		const host = request.scope === "shared" ? "shared" : request.bot.slug;
		const existingSame = existing.find(
			(approval) =>
				approval.kind === "skill" &&
				approval.host === host &&
				approval.method === request.name &&
				(approval.status === "pending" || approval.task === request.task),
		);
		if (existingSame) return { kind: "duplicate", approval: existingSame };
		const pendingCards = existing.filter(
			(approval) => approval.kind === "skill" && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		const origin = await originOf(request.conversationId, request.bot);
		const checkAsk = await hasSingleRunInput(request.conversationId);
		const jobRef = await jobRefOf(request.conversationId);
		const roomRef = await roomRefOf(request.conversationId, request.bot);
		const now = clock();
		let entryId: number | undefined;
		let refEntryId: number | undefined;
		const { approval, roomEntryId } = await open().commit(async (tx) => {
			const ask = checkAsk ? await activeAskContext(tx, request.conversationId) : undefined;
			const cardOrigin: ApprovalOrigin = ask ? "bot" : origin;
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin: cardOrigin,
				...(ask ?? {}),
				...(jobRef ? { jobId: jobRef.jobId } : {}),
				...(roomRef ?? {}),
				kind: "skill",
				host,
				method: request.name,
				pathPreview: request.description,
				argsHash: skillBodyHash(request.body),
				body: request.body,
				expiresAt:
					cardOrigin === "chat" &&
					Number(request.conversationId) === Number(request.bot.conversationId)
						? 0
						: now +
							(cardOrigin === "routine" && jobRef ? ROUTINE_APPROVAL_TTL_MS : APPROVAL_TTL_MS),
				at: now,
				task: request.task,
				callId: request.callId,
			});
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			if (jobRef) {
				await pauseRoutineDeadline(tx, jobRef, cardOrigin);
				const ref = await tx.appendEntry(jobRef.parent, {
					kind: APPROVAL_REF_ENTRY_KIND,
					data: {
						id: added.approval.id,
						conversation: Number(request.conversationId),
						jobId: jobRef.jobId,
					},
				});
				refEntryId = Number(ref.id);
			}
			return added;
		}, ctx);
		notifyRaised(
			approval,
			request.conversationId,
			request.bot,
			{ ...(jobRef ? { jobRef } : {}), ...(roomRef ? { roomRef } : {}) },
			{
				...(entryId === undefined ? {} : { entryId }),
				...(refEntryId === undefined ? {} : { refEntryId }),
				...(roomEntryId === undefined ? {} : { roomEntryId }),
			},
		);
		return { kind: "raised", approval };
	}

	// Two proposals at once (parallel tool calls) must leave ONE card: the check and the store run one at a time.
	let botRaiseTail: Promise<unknown> = Promise.resolve();
	function raiseBot(request: BotApprovalRequest): Promise<BotApprovalOutcome> {
		const run = botRaiseTail.then(
			() => raiseBotNow(request),
			() => raiseBotNow(request),
		);
		botRaiseTail = run.catch(() => undefined);
		return run;
	}

	async function raiseBotNow(request: BotApprovalRequest): Promise<BotApprovalOutcome> {
		const existing = await listApprovals(open(), request.conversationId);
		const waiting = existing.find((card) => card.kind === "bot" && card.status === "pending");
		if (waiting) {
			if (waiting.callId !== "" && waiting.callId === request.callId)
				return { kind: "raised", approval: waiting };
			return { kind: "pending", approval: waiting };
		}
		const now = clock();
		let entryId: number | undefined;
		const { approval } = await open().commit(async (tx) => {
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin: "chat",
				kind: "bot",
				host: "new-bot",
				method: request.name,
				pathPreview: request.role.slice(0, 200),
				argsHash: botProposalHash(request.name, request.role),
				expiresAt: 0, // the user's own 1:1 chat: a user message cancels it, a clock never does
				at: now,
				task: request.task,
				callId: request.callId,
			});
			const proposal = await tx.doc(
				BotProposalDoc,
				request.conversationId,
				added.approval.id,
				added.approval.id,
			);
			proposal.name = request.name;
			proposal.role = request.role;
			proposal.task = request.task;
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			return added;
		}, ctx);
		// A `bot` card is raised only in the lead bot's own 1:1 chat (`bot-designer.ts`), so its own entry is the one.
		if (entryId !== undefined) {
			try {
				options.onRaised?.(approval, { entryId });
			} catch {
				// a notification problem never fails the tool call
			}
		}
		return { kind: "raised", approval };
	}

	// Serialize `raiseApp` calls in one chat so parallel proposals don't race.
	let appRaiseTail: Promise<unknown> = Promise.resolve();
	function raiseApp(request: AppApprovalRequest): Promise<AppApprovalOutcome> {
		const run = appRaiseTail.then(
			() => raiseAppNow(request),
			() => raiseAppNow(request),
		);
		appRaiseTail = run.catch(() => undefined);
		return run;
	}

	async function raiseAppNow(request: AppApprovalRequest): Promise<AppApprovalOutcome> {
		const existing = await listApprovals(open(), request.conversationId);
		const existingSame = existing.find(
			(approval) =>
				approval.kind === "app" &&
				approval.host === request.packId &&
				approval.argsHash === request.hash &&
				(approval.status === "pending" || approval.task === request.task),
		);
		if (existingSame) return { kind: "duplicate", approval: existingSame };
		const pendingCards = existing.filter(
			(approval) => approval.kind === "app" && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		const now = clock();
		let entryId: number | undefined;
		const { approval } = await open().commit(async (tx) => {
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin: "chat",
				kind: "app",
				host: request.packId,
				method: request.action,
				pathPreview: request.summary,
				argsHash: request.hash,
				body: request.body,
				expiresAt: 0,
				at: now,
				task: request.task,
				callId: request.callId,
			});
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			return added;
		}, ctx);
		if (entryId !== undefined) {
			try {
				options.onRaised?.(approval, { entryId });
			} catch {
				// a notification problem never fails the tool call
			}
		}
		return { kind: "raised", approval };
	}

	function raiseMemory(request: MemoryApprovalRequest): Promise<MemoryApprovalOutcome> {
		return serializeMemoryRaise(request.conversationId, () => raiseMemoryNow(request));
	}

	async function raiseMemoryNow(request: MemoryApprovalRequest): Promise<MemoryApprovalOutcome> {
		await expireDue(request.bot.slug, request.conversationId);
		const existing = await listApprovals(open(), request.conversationId);
		const existingSame = existing.find(
			(approval) =>
				approval.kind === "memory" &&
				approval.argsHash === request.quarantineId &&
				(approval.status === "pending" || approval.task === request.task),
		);
		if (existingSame) return { kind: "duplicate", approval: existingSame };
		const pendingCards = existing.filter(
			(approval) => approval.kind === "memory" && approval.status === "pending",
		).length;
		if (pendingCards >= MAX_CARDS_PER_CALL) return { kind: "capped", pendingCards };
		const origin = await originOf(request.conversationId, request.bot);
		const jobRef = await jobRefOf(request.conversationId);
		const roomRef = await roomRefOf(request.conversationId, request.bot);
		const now = clock();
		let entryId: number | undefined;
		let refEntryId: number | undefined;
		const { approval, roomEntryId } = await open().commit(async (tx) => {
			const added = await addApproval(tx, request.conversationId, {
				bot: request.bot.slug,
				origin,
				...(jobRef ? { jobId: jobRef.jobId } : {}),
				...(roomRef ?? {}),
				kind: "memory",
				host: "memory",
				method: request.action,
				pathPreview: request.summary,
				argsHash: request.quarantineId,
				body: request.body,
				expiresAt:
					origin === "chat" && Number(request.conversationId) === Number(request.bot.conversationId)
						? 0
						: now + (origin === "routine" && jobRef ? ROUTINE_APPROVAL_TTL_MS : APPROVAL_TTL_MS),
				at: now,
				task: request.task,
				callId: request.callId,
			});
			const entry = await tx.appendEntry(request.conversationId, {
				kind: APPROVAL_ENTRY_KIND,
				data: { id: added.approval.id },
			});
			entryId = Number(entry.id);
			if (jobRef) {
				const ref = await tx.appendEntry(jobRef.parent, {
					kind: APPROVAL_REF_ENTRY_KIND,
					data: {
						id: added.approval.id,
						conversation: Number(request.conversationId),
						jobId: jobRef.jobId,
					},
				});
				refEntryId = Number(ref.id);
			}
			return added;
		}, ctx);
		notifyRaised(
			approval,
			request.conversationId,
			request.bot,
			{ ...(jobRef ? { jobRef } : {}), ...(roomRef ? { roomRef } : {}) },
			{
				...(entryId === undefined ? {} : { entryId }),
				...(refEntryId === undefined ? {} : { refEntryId }),
				...(roomEntryId === undefined ? {} : { roomEntryId }),
			},
		);
		return { kind: "raised", approval };
	}

	/**
	 * Mark due cards `expired` in one commit and drop their grants; returns what expired. Commits only when a `pending` card
	 * is actually due (`expiresAt > 0 && expiresAt <= now`), so a read-only caller (the pending list, a decision log) that
	 * sweeps nothing writes nothing.
	 */
	async function expireDue(
		botSlug: string,
		conversationId: ConversationId,
	): Promise<Readonly<Approval>[]> {
		if ((await knownIds(conversationId)).length === 0) return []; // never had a card: write nothing
		const now = clock();
		const due = (await listApprovals(open(), conversationId)).some(
			(approval) =>
				approval.status === "pending" && approval.expiresAt > 0 && approval.expiresAt <= now,
		);
		if (!due) return []; // nothing due: no commit at all
		const expired = await open().commit(async (tx) => {
			const ids = await expireIn(tx, conversationId);
			if (ids.length === 0) return [];
			const out: Readonly<Approval>[] = [];
			for (const id of ids) out.push({ ...(await tx.doc(ApprovalDoc, conversationId, id, id)) });
			return out;
		}, ctx);
		const expiredIds = expired.map((approval) => approval.id);
		dropGrants(botSlug, conversationId, expiredIds);
		dropToolGrants(botSlug, conversationId, expiredIds);
		dropWebGrants(botSlug, conversationId, expiredIds);
		return expired;
	}

	function computerDecisionBlockText(
		toolName: string,
		decision: "denied" | "cancelled" | "expired",
	): string {
		if (decision === "cancelled") {
			return `Computer access (${toolName}) was cancelled by the user's new message; this command or file change was not run.`;
		}
		if (decision === "expired") {
			return `Computer access (${toolName}) expired without approval; this command or file change was not run.`;
		}
		return `The user denied computer access (${toolName}). This command or file change was not run; do not retry it.`;
	}

	// beforeTool also runs for nested calls (pi-durable dist/harness/types.d.ts:1087-1110).
	async function computerGate(call: ToolHookCall, api: HookApi, context: Context) {
		if (!["bash", "write", "edit"].includes(call.name)) return undefined;
		const sigKey = `approval:computer:${Number(api.taskId)}:${call.id}`;
		const sig = await api.readSignal(ApprovalDecisionSignal, sigKey, context);
		if (sig?.kind === "value") {
			if (sig.value.decision === "allowed") return undefined;
			return { block: computerDecisionBlockText(call.name, sig.value.decision) };
		}
		if (sig?.kind === "expired") {
			const botForExpire = await botForConversation(api, api.conversationId);
			if (botForExpire) await expireDue(botForExpire.slug, api.conversationId);
			return { block: computerDecisionBlockText(call.name, "expired") };
		}
		const existingCards = await listApprovals(api, api.conversationId);
		const ownCard = existingCards.findLast(
			(card) =>
				card.kind === "computer" && card.task === Number(api.taskId) && card.callId === call.id,
		);
		if (ownCard) {
			if (ownCard.status === "allowed") return undefined;
			if (ownCard.status === "pending") {
				if (ownCard.expiresAt > 0 && ownCard.expiresAt <= clock()) {
					await expireDue(ownCard.bot, api.conversationId);
					return { block: computerDecisionBlockText(call.name, "expired") };
				}
				return {
					sleep: {
						signals: [ApprovalDecisionSignal.key(sigKey)],
						...(ownCard.expiresAt > 0 ? { until: ownCard.expiresAt } : {}),
					},
				};
			}
			if (
				ownCard.status === "denied" ||
				ownCard.status === "cancelled" ||
				ownCard.status === "expired"
			) {
				return { block: computerDecisionBlockText(call.name, ownCard.status) };
			}
		}
		const breaker = await checkDenialBreaker(api, api.conversationId, [
			`computer:${call.name.toLowerCase()}`,
			"computer",
		]);
		if (breaker.tripped) {
			return { block: denialBreakerBlockText(breaker.label, breaker.count) };
		}
		const { mode, computer: globalComputer, askRules, allowRules } = await readPermissions(api);
		// The bot's own Computer rule (`BotRecord.computer`) tightens the owner's global one — the stricter of the two
		// applies (never > ask > allow), and a per-bot "ask" is a floor the global "allow-all" cannot lift: a template
		// import's bots raise a card every time until the owner loosens THAT bot in its settings (never the file,
		// never a global loosening).
		const bot = await botForConversation(api, api.conversationId);
		const floorAsk = bot?.computer === "ask";
		const computer =
			bot?.computer === "never" || globalComputer === "never"
				? "never"
				: bot?.computer === "ask" || globalComputer === "ask"
					? "ask"
					: "allow";
		if (computer === "never")
			return {
				block: "Computer access is set to Never allow. This command or file change was not run.",
			};
		const command = (call.arguments as Record<string, unknown>).command;
		const preauthorized =
			mode !== "ask" &&
			call.name === "bash" &&
			!floorAsk &&
			typeof command === "string" &&
			(await routinePreauths(api, api.conversationId)).some(
				(grant) => grant.kind === "computer" && matchesCommand(grant.command, command),
			);
		const baselineRun =
			!floorAsk &&
			(preauthorized || (mode !== "ask" && (computer === "allow" || mode === "allow-all")));
		const relevant = askRules.length > 0 || (!baselineRun && allowRules.length > 0);
		if (baselineRun && !relevant) return undefined;
		if (!bot) return { block: "Computer access is blocked because this conversation has no bot." };
		const hash = argsHash(call.arguments);
		if (takeComputerGrant(grants(bot.slug), call.name, hash, clock())) return undefined;
		let rule: Approval["rule"];
		if (relevant) {
			const verdict = options.judge
				? await options.judge(api, {
						tool: call.name,
						server: "computer",
						args: call.arguments,
						ask: askRules,
						allow: baselineRun ? [] : allowRules,
					})
				: { kind: "failed" as const };
			// A matched allow rule never lifts the per-bot floor: under it every call still raises a card.
			if ((verdict.kind === "allow" && !floorAsk) || (verdict.kind === "none" && baselineRun))
				return undefined;
			if (verdict.kind === "ask") rule = { kind: "matched", text: verdict.rule.text };
			if (verdict.kind === "failed") rule = { kind: "failed" };
		}
		const args = call.arguments as Record<string, unknown>;
		const preview =
			call.name === "bash"
				? String(args.command ?? "")
				: `Path: ${args.path}\n\n${call.name === "write" ? `Content:\n${args.content}` : `Edits:\n${JSON.stringify(args.edits, null, 2)}`}`;
		// Fail closed: a grant covers the full arguments, so a card must never hide part of the command.
		if (preview.length > COMPUTER_PREVIEW_MAX)
			return {
				block: `This command or file change is longer than ${COMPUTER_PREVIEW_MAX} characters, too long to show on an approval card. It was not run; split it into shorter commands or smaller file changes.`,
			};
		const outcome = await raiseTool({
			bot,
			conversationId: api.conversationId,
			task: Number(api.taskId),
			callId: call.id,
			server: "computer",
			tool: call.name,
			argsText: preview,
			argsHash: hash,
			kind: "computer",
			parkedSignal: { taskId: Number(api.taskId), key: sigKey },
			...(rule ? { rule } : {}),
		});
		if (outcome.kind === "capped") {
			return {
				block:
					"Computer access is waiting for approval. Too many cards are waiting; decide those first.",
			};
		}
		const card = outcome.approval;
		if (!card) {
			return {
				block:
					"Computer access needs your approval. A card is waiting; this command or file change was not run.",
			};
		}
		if (
			outcome.kind === "duplicate" &&
			(card.task !== Number(api.taskId) || card.callId !== call.id)
		) {
			return {
				block:
					"Computer access needs your approval. An identical card is already waiting; this duplicate command or file change was not run.",
			};
		}
		if (card.status === "allowed") return undefined;
		if (card.status !== "pending") {
			const status =
				card.status === "cancelled" || card.status === "expired" ? card.status : "denied";
			return { block: computerDecisionBlockText(call.name, status) };
		}
		return {
			sleep: {
				signals: [ApprovalDecisionSignal.key(sigKey)],
				...(card.expiresAt > 0 ? { until: card.expiresAt } : {}),
			},
		};
	}

	let botDecideTail: Promise<unknown> = Promise.resolve();
	async function admitBotConfirmation(
		tx: Tx,
		conversation: Conversation,
		approval: Readonly<Approval>,
		draft = approvalRetryDraft(approval),
	) {
		await conversation.admit(tx, draft);
		(await tx.doc(ApprovalDoc, conversation.id, approval.id, approval.id)).grantWritten = true;
	}

	/**
	 * Whether card `id`'s retry was already admitted in `conversationId`, read through the stable `approve:<id>` request id
	 * that both `submitRetry` and the job awaiter use (`jobs.ts`). Answers the flag-to-retry crash window: the flag
	 * proves the grant but not the retry, which `applyAllow` submits last.
	 */
	async function retrySubmitted(conversationId: ConversationId, id: string): Promise<boolean> {
		return (
			(await open().commit(
				(tx) => tx.submissionByRequest(conversationId, `approve:${id}`),
				ctx,
			)) !== undefined
		);
	}

	/**
	 * The retry input that wakes the card's conversation after an Allow (`requestId` makes a replay find the first
	 * submission, never a second one). A rejection (a busy bot, an aborted admission) costs only the convenience.
	 * Shared by a live `decide` and startup recovery (`recoverAllowedCards`): both submit under `approve:<id>`, so the
	 * two can never admit two retries.
	 */
	async function submitRetry(
		botRecord: BotRecord,
		conversationId: ConversationId,
		after: Approval,
		content = approvalRetryText(after),
	): Promise<void> {
		const botSlug = botRecord.slug;
		const conversation = await open().conversation(conversationId, ctx);
		if (!conversation) return;
		const draft = approvalRetryDraft(after, content);
		const room = Object.entries(botRecord.roomConversations ?? {}).find(
			([, id]) => Number(id) === Number(conversationId),
		)?.[0];
		// A deleted room drops the conversation from `roomConversations` (bots.ts `releaseRoomConversations`) but its
		// room turns stay marked: such a card gets no retry rather than an unfloored one.
		if (
			room === undefined &&
			((await open().snapshot(RoomRunDoc, conversationId, ctx))?.submissions.length ?? 0) > 0
		)
			return;
		// Read AskWaitDoc before any table write (`admit`), so a Stop arriving between grant write and retry admission
		// skips the retry and drops the just-written one-shot grant.
		let cancelled = false;
		try {
			cancelled = await conversation.commit(async (tx) => {
				if (after.askRequest !== undefined && after.askerConversation !== undefined) {
					const wait = await tx.doc(
						AskWaitDoc,
						after.askerConversation as ConversationId,
						after.askRequest,
						after.askRequest,
					);
					if (wait.cancelRequested) return true;
				}
				// A group-chat card retries as a room turn or not at all: a direct admission would run outside the
				// room's floor and its answer would never reach the group chat.
				if (room !== undefined) {
					await roomRetryHandler?.(tx, {
						room,
						slug: botSlug,
						conversation: conversationId,
						approval: after.id,
						restricted: after.origin !== "chat",
						draft,
					});
					return false;
				}
				if (after.kind === "bot") await admitBotConfirmation(tx, conversation, after, draft);
				else await conversation.admit(tx, draft);
				return false;
			}, ctx);
			if (!cancelled && after.kind === "bot") after.grantWritten = true;
		} catch {
			// The admission admitted no retry. A failed or closing Session cannot answer a snapshot, so for a
			// teammate ask's card the one-shot grants go whether or not the ask is marked (fail closed).
			cancelled = after.askRequest !== undefined && after.askerConversation !== undefined;
		}
		if (cancelled) {
			dropGrants(botSlug, conversationId, [after.id]);
			dropToolGrants(botSlug, conversationId, [after.id]);
			dropWebGrants(botSlug, conversationId, [after.id]);
		}
	}

	/**
	 * The post-commit side effects of an Allow on a card whose decision is already stored: the Stop-cancel re-check, the
	 * one-shot grant file, `grantWritten`, and the retry. One function for a live `decide` and for startup recovery, so a
	 * repaired card takes exactly the path a user's Allow takes, Stop mark included. `now` is the caller's clock read
	 * taken after the decision commit. Mutates `after.grantWritten` and returns it.
	 */
	async function applyAllow(
		botRecord: BotRecord,
		conversationId: ConversationId,
		after: Approval,
		now: number,
	): Promise<Approval> {
		// Re-check AskWaitDoc on the Session line before any post-commit side effect (including on a replay after a
		// crash between Commit 1 and `grantWritten`), so a Stop mark that landed meanwhile leaves no grant file,
		// vault grant, skill, or retry.
		if (after.askRequest !== undefined && after.askerConversation !== undefined) {
			const askReq = after.askRequest;
			const askerConv = after.askerConversation as ConversationId;
			const cancelled = await open().commit(
				async (tx) =>
					(await tx.doc(AskWaitDoc, askerConv, askReq, askReq)).cancelRequested === true,
				ctx,
			);
			if (cancelled) {
				dropGrants(botRecord.slug, conversationId, [after.id]);
				dropToolGrants(botRecord.slug, conversationId, [after.id]);
				dropWebGrants(botRecord.slug, conversationId, [after.id]);
				return after;
			}
		}
		if (after.kind === "login") {
			// Remembered, not one-shot (decision D1): this bot may use this login again with no new card.
			addVaultGrant(vaultGrantsFile(options.dataDir), {
				bot: vaultBotKey(botRecord),
				item: after.argsHash,
				approval: after.id,
				at: now,
			});
		}
		if (after.kind === "bot") {
			// Never falls through to a grant file: a bot card has no egress grant ("new-bot" is not a host).
			await botAllowedHandler?.(after);
			await submitRetry(botRecord, conversationId, after);
			return after;
		}
		if (after.kind === "app") {
			await appAllowedHandler?.(after);
			await open().commit(async (tx) => {
				(await tx.doc(ApprovalDoc, conversationId, after.id, after.id)).grantWritten = true;
			}, ctx);
			after.grantWritten = true;
			await submitRetry(botRecord, conversationId, after);
			return after;
		}
		if (after.kind === "memory") {
			try {
				await memoryAllowedHandler?.(after);
			} catch (error) {
				await memoryDeniedHandler?.(after).catch((error) => {
					process.stderr.write(
						`pi-bot approvals: could not reject quarantined memory for card ${after.id}: ${error instanceof Error ? error.message : String(error)}\n`,
					);
				});
				if (after.jobId !== undefined)
					await submitRetry(
						botRecord,
						conversationId,
						after,
						`The user allowed the ${after.method} memory change, but applying it failed. Continue what you were doing and report the result.`,
					);
				await open().commit(async (tx) => {
					(await tx.doc(ApprovalDoc, conversationId, after.id, after.id)).grantWritten = true;
				}, ctx);
				after.grantWritten = true;
				throw error;
			}
			if (after.jobId !== undefined) await submitRetry(botRecord, conversationId, after);
			await open().commit(async (tx) => {
				(await tx.doc(ApprovalDoc, conversationId, after.id, after.id)).grantWritten = true;
			}, ctx);
			after.grantWritten = true;
			return after;
		}
		if (after.kind === "skill") {
			try {
				await skillAllowedHandler?.(after);
			} catch (error) {
				// A job's skill card still needs the retry — but never "It is saved" when it was not.
				if (after.jobId !== undefined)
					await submitRetry(
						botRecord,
						conversationId,
						after,
						`The user allowed saving the ${after.method} skill${after.host === "shared" ? " for all bots" : ""}, but saving it failed. Continue what you were doing and report the result.`,
					);
				throw error;
			}
			if (after.jobId !== undefined) await submitRetry(botRecord, conversationId, after);
			await open().commit(async (tx) => {
				(await tx.doc(ApprovalDoc, conversationId, after.id, after.id)).grantWritten = true;
			}, ctx);
			after.grantWritten = true;
			return after;
		}
		// Crash-safe: the decision commits first, the grant file is written next, and `grantWritten` records that it
		// was. A replay after a crash in between finds `allowed` + no flag and writes the grant; a replay that finds
		// the flag never grants again, so a grant the launcher already consumed stays consumed. (A crash after the
		// write but before the flag re-adds a grant under the same id: one request, only if nothing consumed it in
		// those few milliseconds; the retry is not submitted until after the flag.)
		// Each kind has its own file and its own matcher: a tool grant can never open an egress gate or the reverse.
		const expiresAt = after.decidedAt + grantTtlMs(after.kind);
		const id = after.id;
		const botSlug = botRecord.slug;
		if (expiresAt > now && after.kind === "computer")
			addComputerGrant(grants(botSlug), {
				id,
				conversation: Number(conversationId),
				tool: after.method,
				argsHash: after.argsHash,
				expiresAt,
			});
		else if (expiresAt > now && after.kind === "tool")
			addConnectorGrant(toolGrantDir(botSlug), {
				id,
				conversation: Number(conversationId),
				server: after.host,
				...(after.account ? { account: after.account } : {}),
				tool: after.method,
				argsHash: after.argsHash,
				expiresAt,
			});
		else if (expiresAt > now && after.kind === "web")
			addWebGrant(webGrants(botSlug), {
				id,
				conversation: Number(conversationId),
				urlHash: after.argsHash,
				expiresAt,
			});
		else if (expiresAt > now && after.kind !== "login")
			addGrant(grants(botSlug), {
				id,
				conversation: Number(conversationId),
				host: after.host,
				method: after.method,
				path: after.pathPreview,
				...(after.argsHash ? { pathHash: after.argsHash } : {}),
				expiresAt,
			});
		await open().commit(async (tx) => {
			(await tx.doc(ApprovalDoc, conversationId, id, id)).grantWritten = true;
		}, ctx);
		after.grantWritten = true;
		// For non-ask cards the grant is in place even if the admission is refused, so the next matching
		// request goes out and the user can still ask the bot to retry; ask-tagged cards fail closed in submitRetry.
		await submitRetry(botRecord, conversationId, after);
		return after;
	}

	async function decideNow(
		botSlug: string,
		conversationId: ConversationId,
		id: string,
		decision: ApprovalDecision,
		scope: ApprovalGrantScope = "once",
	): Promise<Readonly<Approval> | undefined> {
		const botRecord = await botBySlug(open(), botSlug);
		const before = await readApproval(open(), conversationId, id);
		if (!botRecord || !before) return undefined;
		// A card is decided through the bot it belongs to: another bot's slug is "no such approval".
		if (before.bot !== botSlug) return undefined;
		if (
			scope === "chat" &&
			(decision !== "allow" ||
				before.kind !== "web" ||
				(before.method !== "GET" && before.method !== "OPEN") ||
				before.origin !== "chat" ||
				before.room !== undefined)
		) {
			throw new Error(
				"Chat-wide approval is only available for reading or opening a website in chat",
			);
		}
		const { after, transitioned, expired } = await open().commit(async (tx) => {
			const now = clock();
			// Defer `appendDecision` table writes until after every `tx.signal()` call to avoid ReadAfterWrite.
			const { ids: expired, toAppend: expiredToAppend } = await expireInCollect(
				tx,
				conversationId,
				now,
			);
			const flushExpired = async () => {
				for (const item of expiredToAppend) await appendDecision(tx, conversationId, item);
			};
			const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
			if (!decidable(doc.status)) {
				// A parked routine card auto-denied by `expireInCollect` inside this commit is suppressed from `observeCommits`.
				if (expired.includes(id) && doc.parkedSignals?.length) {
					const expiredDecision =
						doc.status === "denied" ? ("denied" as const) : ("expired" as const);
					await Promise.all(
						doc.parkedSignals.map((target) =>
							tx.signal(target.taskId as TaskId, ApprovalDecisionSignal, target.key, {
								cardId: id,
								decision: expiredDecision,
							}),
						),
					);
				}
				await flushExpired();
				return { after: { ...doc }, transitioned: false, expired }; // final, or cancelled
			}
			if (
				decision === "allow" &&
				doc.askRequest !== undefined &&
				doc.askerConversation !== undefined
			) {
				const wait = await tx.doc(
					AskWaitDoc,
					doc.askerConversation as ConversationId,
					doc.askRequest,
					doc.askRequest,
				);
				if (wait.cancelRequested) {
					const parked = [...(doc.parkedSignals ?? [])];
					doc.status = "cancelled";
					doc.decidedBy = "user";
					doc.decidedAt = now;
					// Wake parked ToolTask before table writes so an ask-cancelled card never strands its task.
					if (parked.length > 0) {
						await Promise.all(
							parked.map((target) =>
								tx.signal(target.taskId as TaskId, ApprovalDecisionSignal, target.key, {
									cardId: id,
									decision: "cancelled",
								}),
							),
						);
					}
					const moved = { ...doc };
					await flushExpired();
					await appendDecision(tx, conversationId, moved);
					return { after: moved, transitioned: true, expired };
				}
			}
			// A bot card that cannot be made (name taken, too many bots) refuses the whole transition: it stays pending.
			if (decision === "allow" && doc.kind === "bot") await assertCanMakeBot(tx, doc.method);
			const wasPending = doc.status === "pending";
			const nextStatus = decision === "allow" ? ("allowed" as const) : ("denied" as const);
			const parked = [...(doc.parkedSignals ?? [])];
			doc.status = nextStatus;
			if (decision === "allow" && scope === "chat") {
				doc.grantScope = "chat";
				const host = normalizeWebHost(doc.pathPreview || doc.host);
				if (host) {
					const chatHosts = await tx.doc(WebChatHostsDoc, conversationId);
					if (!chatHosts.hosts.includes(host)) {
						chatHosts.hosts.push(host);
						if (chatHosts.hosts.length > MAX_CHAT_WEB_HOSTS) {
							chatHosts.hosts.splice(0, chatHosts.hosts.length - MAX_CHAT_WEB_HOSTS);
						}
					}
				}
			}
			doc.decidedBy = "user";
			doc.decidedAt = now;
			// Deliver parked signals BEFORE any table write (`appendDecision` calls `tx.appendEntry`) to avoid ReadAfterWrite.
			// Keep `doc.parkedSignals` when a live sleeping task received the signal so `jobs.ts` and `approvals.ts` know
			// it resumed in-place; clear it only when falling back to `applyAllow` (e.g., late Allow on an expired card).
			let deliveredCount = 0;
			const stillParked = (wasPending || expired.includes(id)) && parked.length > 0;
			if (stillParked) {
				const results = await Promise.all(
					parked.map((target) =>
						tx.signal(target.taskId as TaskId, ApprovalDecisionSignal, target.key, {
							cardId: id,
							decision: nextStatus,
						}),
					),
				);
				deliveredCount = results.filter((r) => r === "delivered").length;
				if (nextStatus === "allowed" && deliveredCount > 0) doc.grantWritten = true;
			}
			if (nextStatus === "allowed" && (!stillParked || deliveredCount === 0)) {
				doc.parkedSignals = [];
			}
			if (nextStatus === "allowed") await recordApprovalAllow(tx, conversationId, doc);
			else {
				// Skip dead parked cards so denying an old expired card during a newer run never bumps or clears the active run's parked counts.
				const isParkedKind = doc.kind === "computer" || doc.kind === "tool";
				const activeParkedDenial =
					wasPending || (expired.includes(id) && (parked.length === 0 || deliveredCount > 0));
				if (!isParkedKind || activeParkedDenial) {
					const live = await tx.doc(LiveDoc, conversationId);
					const runFirst = live.run?.first !== undefined ? Number(live.run.first) : undefined;
					await recordApprovalDenial(tx, conversationId, doc, runFirst);
				}
			}
			const moved = { ...doc };
			// Display only, in THIS commit: an open stream hears of the decision exactly when the decision exists, and only
			// when this commit moved the card — a replay or a second answer appends nothing. A job's card is mirrored into
			// the parent chat (`approval-ref`): the decision is written to both.
			await flushExpired();
			await appendDecision(tx, conversationId, moved);
			return { after: moved, transitioned: true, expired };
		}, ctx);
		const now = clock();
		dropGrants(botSlug, conversationId, expired);
		dropToolGrants(botSlug, conversationId, expired);
		dropWebGrants(botSlug, conversationId, expired);
		if ((after.status === "denied" || after.status === "cancelled") && transitioned) {
			// A denial or cancellation leaves nothing behind that could open a one-shot gate, of any kind.
			dropGrants(botSlug, conversationId, [id]);
			dropToolGrants(botSlug, conversationId, [id]);
			dropWebGrants(botSlug, conversationId, [id]);
			if (after.kind === "memory") {
				await memoryDeniedHandler?.(after).catch((error) => {
					process.stderr.write(
						`pi-bot approvals: could not reject quarantined memory for card ${id}: ${error instanceof Error ? error.message : String(error)}\n`,
					);
				});
			}
		} else if (after.status === "allowed" && !after.grantWritten) {
			// The same side effects a replay after a crash takes: the grant file, the flag, the retry.
			return await applyAllow(botRecord, conversationId, after, now);
		} else if (after.status === "allowed" && after.kind === "bot" && decision === "allow") {
			// Older commits could record grantWritten before the confirmation was admitted.
			await submitRetry(botRecord, conversationId, after);
		}
		return after;
	}

	return {
		extension: {
			name: "pibot-approvals",
			wraps: [wrapTool(BASH_REF, wrappedBash)],
			hooks: [hook(ToolTask, { beforeTool: computerGate })],
		},
		attach(h) {
			harness = h;
			// Wake parked `beforeTool` tasks when an approval transitions out of `"pending"` outside `decideNow`
			// (such as `cancelIn`, `cancelForAsk`, or `expireIn`, which run after table writes like `conversation.admit`).
			// Defer Session API reads off synchronous `advance` (`pi-durable/dist/types.d.ts:1129-1130`).
			// Never suppress during `decideNow`: `deliverSignal` and `rejectQuarantinedMemory` are idempotent, so
			// keeping observation active prevents a concurrent cancel/expire from losing its wake.
			const pendingObserve: { convId: ConversationId; cardId: string }[] = [];
			let drainScheduled = false;
			const drainObserved = () => {
				drainScheduled = false;
				const batch = pendingObserve.splice(0, pendingObserve.length);
				for (const { convId, cardId } of batch) {
					void h
						.snapshot(ApprovalDoc, convId, cardId, ctx)
						.then((card) => {
							if (!card) return;
							if (
								card.kind === "memory" &&
								(card.status === "denied" || card.status === "cancelled")
							) {
								void memoryDeniedHandler?.(card).catch((error) => {
									process.stderr.write(
										`pi-bot approvals: could not reject quarantined memory for card ${cardId}: ${error instanceof Error ? error.message : String(error)}\n`,
									);
								});
							}
							if (!card.parkedSignals?.length) return;
							if (
								card.status !== "allowed" &&
								card.status !== "denied" &&
								card.status !== "cancelled" &&
								card.status !== "expired"
							)
								return;
							const decision = card.status;
							for (const target of card.parkedSignals) {
								void h
									.signal(
										target.taskId as TaskId,
										ApprovalDecisionSignal,
										target.key,
										{ cardId, decision },
										ctx,
									)
									.catch((error) => {
										process.stderr.write(
											`pi-bot approvals: could not signal parked task ${target.taskId} for card ${cardId}: ${error instanceof Error ? error.message : String(error)}\n`,
										);
									});
							}
						})
						.catch((error) => {
							process.stderr.write(
								`pi-bot approvals: could not inspect observed card ${cardId}: ${error instanceof Error ? error.message : String(error)}\n`,
							);
						});
				}
			};
			h.observeCommits({
				advance: (publication) => {
					for (const change of publication.changes) {
						if (
							change.type !== "document" ||
							change.record.kind !== "pibot.approval" ||
							change.conversationId === undefined ||
							change.record.key === undefined
						)
							continue;
						const convId = change.conversationId;
						const cardId = change.record.key;
						pendingObserve.push({ convId, cardId });
					}
					if (pendingObserve.length > 0 && !drainScheduled) {
						drainScheduled = true;
						queueMicrotask(drainObserved);
					}
				},
				end: () => {},
			});
		},
		async recoverAllowedCards() {
			const h = open();
			for (const bot of await listBots(h)) {
				for (const conversationId of await cardConversationsOf(h, bot)) {
					const conversation = await h.conversation(conversationId, ctx);
					if (!conversation) continue;
					for (const card of await listApprovals(h, conversationId)) {
						// Re-signal terminal cards whose parked ToolTask may have missed an in-memory `observeCommits` wake before a crash.
						if (
							card.bot === bot.slug &&
							card.parkedSignals?.length &&
							(card.status === "denied" || card.status === "cancelled" || card.status === "expired")
						) {
							for (const target of card.parkedSignals) {
								await h
									.signal(
										target.taskId as TaskId,
										ApprovalDecisionSignal,
										target.key,
										{ cardId: card.id, decision: card.status },
										ctx,
									)
									.catch((error) => {
										process.stderr.write(
											`pi-bot approvals: could not re-signal parked task ${target.taskId} for card ${card.id}: ${error instanceof Error ? error.message : String(error)}\n`,
										);
									});
							}
						}
						// Repair denied/cancelled memory cards whose fire-and-forget quarantine rejection was cut off by a crash.
						// Expired memory cards stay pending on purpose so late Allow can still promote them.
						if (
							card.bot === bot.slug &&
							card.kind === "memory" &&
							(card.status === "denied" || card.status === "cancelled")
						) {
							try {
								await memoryDeniedHandler?.(card);
							} catch (error) {
								process.stderr.write(
									`pi-bot approvals: could not reject quarantined memory for card ${card.id} of ${bot.slug}: ${error instanceof Error ? error.message : String(error)}\n`,
								);
							}
							continue;
						}
						if (card.status !== "allowed" || card.bot !== bot.slug) continue;
						// One try per card, wrapping the reads as well as every branch: a card that cannot be repaired (a read
						// throwing on a closing Session, a failed admission, a bad proposal) must not stop the sweep, and it
						// must never leave a half-open gate behind (fail closed). Startup stays up; the next restart tries again.
						try {
							if (card.kind === "bot") {
								// The confirmation is admitted in the same commit as `grantWritten` (`admitBotConfirmation`), so
								// the card being flagged already says the retry landed; only an unflagged one needs the check.
								if (!card.grantWritten) {
									const proposal = await h.snapshot(BotProposalDoc, conversation.id, card.id, ctx);
									if (!proposal?.createdSlug || !(await botBySlug(h, proposal.createdSlug)))
										continue;
								}
								await conversation.commit(
									(tx) => admitBotConfirmation(tx, conversation, card),
									ctx,
								);
								continue;
							}
							// The flag says the grant file write landed, so re-running `applyAllow` would re-add a grant the launcher
							// may already have consumed (`takeGrant` deletes on the first match, `egress.ts`). What the flag does not
							// cover is the LAST hop of `applyAllow`: the retry is submitted after the flag commits, so a crash in
							// between leaves `allowed` + flagged with no retry — the card reads decided and nothing runs. Submit the
							// retry only when the stable `approve:<id>` submission is missing; a present one is that same retry.
							// `retryLostToCrash` keeps this to kinds whose retry really comes last, inside the grant's window.
							if (card.grantWritten) {
								if (
									retryLostToCrash(card, clock()) &&
									(await retrySubmitted(conversationId, card.id)) === false
								)
									await submitRetry(bot, conversationId, { ...card });
								continue;
							}
							await applyAllow(bot, conversationId, { ...card }, clock());
						} catch (error) {
							// Fail closed and keep the server up: no grant is left behind, and the next restart tries again.
							process.stderr.write(
								`pi-bot approvals: could not finish the allowed card ${card.id} of ${bot.slug}: ${error instanceof Error ? error.message : String(error)}\n`,
							);
						}
					}
				}
			}
		},
		onAllowSkill(handler) {
			skillAllowedHandler = handler;
		},
		onRoomRetry(handler) {
			roomRetryHandler = handler;
		},
		async decide(botSlug, conversationId, id, decision, scope) {
			// Bot decides run one at a time: two Allows at once make ONE bot (the second sees the first's finished card).
			if ((await readApproval(open(), conversationId, id))?.kind !== "bot")
				return decideNow(botSlug, conversationId, id, decision, scope);
			const run = botDecideTail.then(
				() => decideNow(botSlug, conversationId, id, decision, scope),
				() => decideNow(botSlug, conversationId, id, decision, scope),
			);
			botDecideTail = run.catch(() => undefined);
			return run;
		},
		raiseBot,
		raiseApp,
		raiseMemory,
		onAllowBot(handler) {
			botAllowedHandler = handler;
		},
		onAllowApp(handler) {
			appAllowedHandler = handler;
		},
		onAllowMemory(handler) {
			memoryAllowedHandler = handler;
		},
		onDenyMemory(handler) {
			memoryDeniedHandler = handler;
		},
		cancelIn,
		cancelForAsk,
		expireIn,
		submitUserMessageWithCancellation,
		async submitUserMessage(conversation, draft) {
			const { submission } = await submitUserMessageWithCancellation(conversation, draft);
			return submission;
		},
		async cancelFor(botSlug, conversationId) {
			const ids = await knownIds(conversationId);
			const { cancelled, revoke } = await open().commit(async (tx) => {
				const hostsDoc = await tx.doc(WebChatHostsDoc, conversationId);
				if (hostsDoc.hosts.length > 0) hostsDoc.hosts = [];
				if (ids.length === 0)
					return { cancelled: [] as Readonly<Approval>[], revoke: [] as string[] };
				const result = await cancelIn(tx, conversationId);
				const out: Readonly<Approval>[] = [];
				for (const id of result.cancelled)
					out.push({ ...(await tx.doc(ApprovalDoc, conversationId, id, id)) });
				return { cancelled: out, revoke: result.revoke };
			}, ctx);
			if (revoke.length > 0) {
				dropGrants(botSlug, conversationId, revoke);
				dropToolGrants(botSlug, conversationId, revoke);
				dropWebGrants(botSlug, conversationId, revoke);
			}
			return cancelled;
		},
		async expireDue(botSlug, conversationId) {
			return expireDue(botSlug, conversationId);
		},
		dropGrants,
		dropToolGrants,
		dropWebGrants,
		list: (conversationId) => listApprovals(open(), conversationId),
		get: (conversationId, id) => readApproval(open(), conversationId, id),
		raiseTool,
		recordAutoAllowedTool,
		raiseSkill,
		raiseWeb,
		raiseLogin,
	};

	async function submitUserMessageWithCancellation(
		conversation: Conversation,
		draft: InputSubmissionDraft,
	): Promise<{ submission: Submission; cancelled: number }> {
		// The common case: a chat that never had a card writes nothing extra (a commit here would create the index
		// doc even when there is nothing to cancel).
		const existingIds = await knownIds(conversation.id);
		const breaker = await open().snapshot(DenialBreakerDoc, conversation.id, ctx);
		const hasBreakerState = breaker !== undefined && Object.keys(breaker.scopes).length > 0;
		if (existingIds.length === 0 && !hasBreakerState)
			return { submission: await conversation.submit(draft, ctx), cancelled: 0 };
		// Cancellation and admission in ONE commit: the message is stored together with the cancellations, or neither.
		// Documents may be written before the admission; the admission itself writes first among table writes
		// (harness/types.d.ts:866-876), and a refused admission throws inside it before anything is stored. A replay of
		// a request id that was already admitted is not a new message: it cancels and revokes nothing.
		const outcome = await conversation.commit(async (tx) => {
			const replay =
				draft.requestId !== undefined &&
				(await tx.submissionByRequest(conversation.id, draft.requestId)) !== undefined;
			const submissionId = await conversation.admit(tx, draft);
			// Skip cancelIn when no approval index exists so resetting a breaker never mints an empty ApprovalIndexDoc.
			const result: CancelResult =
				replay || existingIds.length === 0
					? { cancelled: [], revoke: [] }
					: await cancelIn(tx, conversation.id);
			if (!replay) await resetDenialBreaker(tx, conversation.id);
			return { revoke: result.revoke, cancelled: result.cancelled.length, submissionId };
		}, ctx);
		const slug = (await botForConversation(open(), conversation.id))?.slug ?? "";
		dropGrants(slug, conversation.id, outcome.revoke);
		dropToolGrants(slug, conversation.id, outcome.revoke);
		dropWebGrants(slug, conversation.id, outcome.revoke);
		const submission = await open().submission(outcome.submissionId, ctx);
		if (!submission)
			throw new Error(`submission ${outcome.submissionId} vanished after its commit`);
		return { submission, cancelled: outcome.cancelled };
	}
}
