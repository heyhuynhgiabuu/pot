// Approval storage (M3b, docs/m3-design.md "Plumbing for M3b"): the doc family behind the egress gate, plus the
// helpers bots.ts needs (it must not import approvals.ts, which imports bots.ts). Same split as routine-store.ts.
//
//   - `pibot.approval`       conversation doc family keyed by approval id (`a1`, `a2`…), on the BOT's conversation
//                            {id, bot, conversation, origin, kind, host, method, pathPreview, status, decidedBy,
//                             decidedAt, expiresAt, at, task, callId}
//   - `pibot.approval-index` conversation doc { ids, next }: the family's index (a family cannot be listed)
//
// The doc is also the decision record ("every decision kept (who, when, what)"): `status` says what was decided,
// `decidedBy`/`decidedAt` who and when. Entries are never rewritten after a decision, so the history stays readable.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Tx } from "@earendil-works/pi-durable";
import { defineDoc, defineDocFamily, defineSignal } from "@earendil-works/pi-durable";
import { obj, oneOf, str } from "@earendil-works/pi-schema";

const ctx = BACKGROUND_CONTEXT;

/** Signal delivered to parked `beforeTool` tasks when an approval card leaves `"pending"`. */
export const ApprovalDecisionSignal = defineSignal({
	name: "pibot.approval-decision",
	version: 1,
	schema: obj({
		cardId: str(),
		decision: oneOf(["allowed", "denied", "cancelled", "expired"] as const),
	}),
});

/** Parked `ToolTask` signal target waiting on an approval card's decision. */
export type ParkedApprovalSignal = {
	taskId: number;
	key: string;
};

/** Entry kind of the follow-up message an Allow submits (`data: { id, host, method }`); the model sees `content`. */
export const APPROVAL_RETRY_ENTRY_KIND = "pibot.approval-retry";

/** Entry kind of a pending approval placed in the chat (`data: { id }`); it has no `model`, so the model never sees it. */
export const APPROVAL_ENTRY_KIND = "pibot.approval";

/**
 * Entry kind of the display-only copy a job's card gets in the PARENT chat (Jobs S3, docs/jobs-design.md): the card doc
 * stays on the child's conversation (the grant it can write is isolated there); the parent's copy
 * (`data: { id, conversation, jobId }`) drives the parent's timeline, the "Needs you" list and the push notification.
 * Decisions are written to both: the child entry updates, and a mirrored decision entry lands in the parent.
 */
export const APPROVAL_REF_ENTRY_KIND = "pibot.approval-ref";
// A card raised in a group chat gets the same kind of pointer in the ROOM's log (`data: { id, conversation, at }`, G4 S2,
// docs/group-chat-design.md §19): the doc stays on the bot's room conversation, the thread shows it from the log.

/** What a bot was doing when the request was refused: the user's own chat, a routine run, or another bot's turn. */
export type ApprovalOrigin = "chat" | "routine" | "bot";

/**
 * What the card is about: `egress`, a send from bash (M3b), `tool`, one call of an MCP connector tool
 * (docs/connectors-design.md "D3", slice 2), or `skill`, a proposal to save a skill (M5). A `tool` card reads the
 * fields as: `host` = the server's name, `method` = the tool's own name, `pathPreview` = its arguments as plain text
 * (shortened), `argsHash` = the hash the grant matches on. A `skill` card reads: `host` = `"shared"` or the bot's slug,
 * `method` = the skill name, `pathPreview` = its description. A `bot` card (P1-3) reads: `host` = `"new-bot"`,
 * `method` = the proposed name, `pathPreview` = the start of its role, `argsHash` = sha256 of {name, role}.
 * An `app` card (App Packs Slice 4) reads: `host` = the pack id, `method` = `"install" | "update"`,
 * `pathPreview` = plain-language summary, `argsHash` = canonical sha256 of the pack, `body` = full technical preview.
 */
export type ApprovalKind =
	"egress" | "tool" | "computer" | "skill" | "web" | "login" | "bot" | "app" | "memory";

export type ApprovalStatus =
	"pending" | "allowed" | "auto-allowed" | "denied" | "expired" | "cancelled";

/** Why a built-in safety guard forced this card (independent of owner plain-language `rule`). */
export type ApprovalReason =
	| { kind: "secret"; detail: string }
	| { kind: "outbound-pii"; detail: string }
	| { kind: "outbound-money"; detail: string }
	| { kind: "browser-sensitive-input"; detail: string }
	| { kind: "browser-mutating"; detail: string };

export type Approval = {
	/** Why the owner's plain-language rules caused this card. */
	rule?: { kind: "matched"; text: string } | { kind: "failed" };
	/** Why a built-in safety guard forced this card (static category detail, never raw secret/PII). */
	reason?: ApprovalReason;
	id: string;
	/** The bot's slug (the prompt and the card name it). */
	bot: string;
	/** The conversation the request came from (the bot's own chat, a room conversation). */
	conversation: number;
	origin: ApprovalOrigin;
	kind: ApprovalKind;
	host: string;
	/** Connector account id for `tool` cards (absent on legacy cards -> `"default"`). */
	account?: string;
	/**
	 * Uppercased HTTP method for `egress` (never GET or HEAD: a read is not gated); the MCP tool's own name for `tool`.
	 */
	method: string;
	/** Path and query, shortened (egress.ts `pathPreview`); the arguments as plain text for `tool`. */
	pathPreview: string;
	/**
	 * `tool` cards: the hash of the arguments shown on the card (connector-grants.ts `argsHash`), which the one-shot grant
	 * matches. `""` for `egress` cards, and for members written before connector cards existed.
	 */
	argsHash: string;
	/** `skill` cards: the full proposed skill body the owner reads on the card (`argsHash` = its sha256). */
	body?: string;
	/** Set when the card was raised in a job's child conversation (Jobs S3): which job waits on it. */
	jobId?: string;
	/** Set when the card was raised in a group chat's room conversation (G4 S2): the room id, and its log conversation. */
	room?: string;
	roomLog?: number;
	/** Request id (`ask:<toolTaskId>`) of the sole ask entry or retried card whose run raised this card. */
	askRequest?: string;
	/** Asker conversation id of that ask, so decide and retry commits read AskWaitDoc directly. */
	askerConversation?: number;
	/** Originating asker conversation id for multi-hop ask chains (A→B→C), so Stop on A finds cards on C. */
	rootAskerConversation?: number;
	/** Hop number of the ask that raised this card, preserved across approval retries. */
	askHops?: number;
	/** Ask chain id copied from the ask entry or retried card. */
	chain?: string;
	status: ApprovalStatus;
	/** Chat-wide scope recorded when an owner allows reading a host across a 1:1 chat. */
	grantScope?: "once" | "chat";
	/** Routine job cards are denied finally after 24 hours unanswered. */
	autoDenied?: boolean;
	/** Who decided: `"user"`; empty while pending. */
	decidedBy: string;
	/** Epoch ms; 0 while pending. */
	decidedAt: number;
	/** Epoch ms after which a pending card from a routine or bot turn expires; 0 = never (the user's own chat). */
	expiresAt: number;
	/** Epoch ms the attempt was refused (the launcher's clock). */
	at: number;
	/** The bash tool task and call that ran into the refusal (a rerun of the same call raises no second card). */
	task: number;
	callId: string;
	/**
	 * Whether the one-shot grant of an `allowed` card has been written to the launcher's file. Set right after the write,
	 * so a replayed `decide` after a crash between the decision and the write still writes it, while one that finds the
	 * flag set never grants again (a consumed grant stays consumed).
	 */
	grantWritten: boolean;
	/**
	 * Parked `beforeTool` task signals waiting on this card (`pi-durable@1.10.0` `parkAtGate`). When non-empty,
	 * deciding the card wakes the parked tool call in-place via `ApprovalDecisionSignal` without a synthetic retry.
	 */
	parkedSignals?: ParkedApprovalSignal[];
};

type IndexValue = { ids: string[]; next: number };

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

export const ApprovalDoc = defineDocFamily<Approval, string>({
	kind: "pibot.approval",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: (id) => ({
		id,
		bot: "",
		conversation: 0,
		origin: "chat",
		kind: "egress",
		host: "",
		method: "",
		pathPreview: "",
		argsHash: "",
		status: "pending",
		decidedBy: "",
		decidedAt: 0,
		expiresAt: 0,
		at: 0,
		task: 0,
		callId: "",
		grantWritten: false,
	}),
	checkpointWhen,
});

export const ApprovalIndexDoc = defineDoc<IndexValue>({
	kind: "pibot.approval-index",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ids: [], next: 1 }),
	checkpointWhen,
});

/** An approval that exists (a family member that was written has a host). */
export function exists(approval: Readonly<Approval> | undefined): approval is Readonly<Approval> {
	return approval !== undefined && approval.host !== "";
}

/** One approval of a bot's conversation, or undefined. */
export async function readApproval(
	read: DocumentReader,
	conversationId: ConversationId,
	id: string,
): Promise<Readonly<Approval> | undefined> {
	const approval = await read.snapshot(ApprovalDoc, conversationId, id, ctx);
	return exists(approval) ? approval : undefined;
}

/** All approvals of a bot's conversation, oldest first. */
export async function listApprovals(
	read: DocumentReader,
	conversationId: ConversationId,
): Promise<Readonly<Approval>[]> {
	const index = await read.snapshot(ApprovalIndexDoc, conversationId, ctx);
	const approvals: Readonly<Approval>[] = [];
	for (const id of index?.ids ?? []) {
		const approval = await readApproval(read, conversationId, id);
		if (approval) approvals.push(approval);
	}
	return approvals;
}

/**
 * What `addApproval` stored: the card, and — for a card raised in a group chat — the id of the pointer it appended to the
 * room's log, which is the entry the owner's unread marker and the push wait count (G4 S4,
 * docs/group-chat-design.md §19).
 */
export type AddedApproval = {
	approval: Readonly<Approval>;
	/** The `pibot.approval-ref` entry appended to `fields.roomLog` in the same commit; undefined outside a group chat. */
	roomEntryId?: number;
};

/**
 * Inside `tx`: add one approval and return it. The id comes from the conversation's index (`a1`, `a2`…), and the index
 * moves in the same commit, so a rerun after a crash finds the same ids. The approval is a plain copy of the stored
 * value: a `tx.doc()` draft is a live overlay that cannot be read once its commit settles.
 */
export async function addApproval(
	tx: Tx,
	conversationId: ConversationId,
	fields: Omit<
		Approval,
		"id" | "conversation" | "status" | "decidedBy" | "decidedAt" | "grantWritten" | "body"
	> & { body?: string },
): Promise<AddedApproval> {
	const index = await tx.doc(ApprovalIndexDoc, conversationId);
	const id = `a${index.next}`;
	index.next += 1;
	const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
	Object.assign(doc, {
		...fields,
		id,
		conversation: Number(conversationId),
		status: "pending" as const,
		decidedBy: "",
		decidedAt: 0,
		grantWritten: false,
	});
	index.ids.push(id);
	// One commit stores the card and its place in the group chat's thread (`room`/`roomLog` come from the caller).
	let roomEntryId: number | undefined;
	if (fields.room !== undefined && fields.roomLog !== undefined) {
		const pointer = await tx.appendEntry(fields.roomLog as unknown as ConversationId, {
			kind: APPROVAL_REF_ENTRY_KIND,
			data: { id, conversation: Number(conversationId), at: fields.at },
		});
		roomEntryId = Number(pointer.id);
	}
	return { approval: { ...doc }, ...(roomEntryId === undefined ? {} : { roomEntryId }) };
}

/**
 * Inside `tx`: add a durable audit record for a connector "review" call that was auto-allowed by an owner rule.
 * Distinct from human decisions (`status: "auto-allowed"`, `decidedBy: "auto-review"`), and never pending.
 */
export async function addAutoAllowedApproval(
	tx: Tx,
	conversationId: ConversationId,
	fields: {
		bot: string;
		origin: ApprovalOrigin;
		host: string;
		account?: string;
		method: string;
		pathPreview: string;
		argsHash: string;
		rule: { kind: "matched"; text: string };
		at: number;
		task: number;
		callId: string;
	},
): Promise<Readonly<Approval>> {
	const index = await tx.doc(ApprovalIndexDoc, conversationId);
	const id = `a${index.next}`;
	index.next += 1;
	const doc = await tx.doc(ApprovalDoc, conversationId, id, id);
	Object.assign(doc, {
		...fields,
		id,
		conversation: Number(conversationId),
		kind: "tool" as const,
		status: "auto-allowed" as const,
		decidedBy: "auto-review",
		decidedAt: fields.at,
		expiresAt: 0,
		grantWritten: false,
	});
	index.ids.push(id);
	return { ...doc };
}

/**
 * Inside `tx`: forget every approval of a bot's conversation (bot deletion). `ids` are read before the commit (the bot
 * is not busy when it is deleted, so no approval can be raised meanwhile) — `tx.doc()` would instead create an index doc
 * for a bot that never had one.
 */
export async function retireApprovals(
	tx: Tx,
	conversationId: ConversationId,
	ids: readonly string[],
): Promise<void> {
	if (ids.length === 0) return;
	for (const id of ids) await tx.retireDoc(ApprovalDoc, conversationId, id);
	const index = await tx.doc(ApprovalIndexDoc, conversationId);
	index.ids.splice(0, index.ids.length);
}

/** Inside `tx`: attach a parked `beforeTool` task signal to an existing pending approval card (deduplicated). */
export async function attachParkedSignal(
	tx: Tx,
	conversationId: ConversationId,
	cardId: string,
	signal: ParkedApprovalSignal,
): Promise<Readonly<Approval>> {
	const doc = await tx.doc(ApprovalDoc, conversationId, cardId, cardId);
	const list = doc.parkedSignals ?? [];
	if (!list.some((item) => item.taskId === signal.taskId && item.key === signal.key)) {
		doc.parkedSignals = [...list, signal];
	}
	return { ...doc };
}

/** The ids of a bot's approvals, for a caller that must retire them (`retireApprovals`). */
export async function approvalIds(
	read: DocumentReader,
	conversationId: ConversationId,
): Promise<string[]> {
	return [...((await read.snapshot(ApprovalIndexDoc, conversationId, ctx))?.ids ?? [])];
}
