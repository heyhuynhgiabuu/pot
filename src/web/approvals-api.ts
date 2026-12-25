// HTTP side of M3b egress approvals (docs/m3-design.md "M3b, built so far"): answer a card, list what waits, the decision
// log, and the cards in the thread. The decision itself is `bot.approvals.decide` (core/approvals.ts); this file is the
// HTTP shape. No UI here.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import {
	APPROVAL_ENTRY_KIND,
	APPROVAL_REF_ENTRY_KIND,
	type Approval,
} from "../core/approval-store.ts";
import {
	APPROVAL_DECISION_ENTRY_KIND,
	botProposalHash,
	ROUTINE_AUTO_DENIED_NOTE,
} from "../core/approvals.ts";
import { BotProposalDoc } from "../core/bot-designer.ts";
import {
	BotLimitError,
	BotNameTakenError,
	type BotRecord,
	botForConversation,
	listBots,
} from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { JobDoc, JobIndexDoc, JobMetaDoc } from "../core/job-store.ts";
import { RoomRunDoc } from "../core/rooms-store.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { type AppApproval, appApproval } from "./app-approval.ts";
import { HttpError } from "./http.ts";

/** The decision log of one bot shows at most this many cards, newest first. */
export const APPROVAL_LOG_MAX = 200;

/**
 * One card on the wire. `createdAt` = when the send was refused; `decidedAt` and `expiresAt` are `null` while undecided /
 * for a card that never expires (the user's own 1:1 chat). `pathPreview` is the shortened path and query.
 */
export type ApprovalDto = {
	rule?: Approval["rule"];
	reason?: Approval["reason"];
	id: string;
	bot: string;
	conversation: number;
	origin: Approval["origin"];
	kind: Approval["kind"];
	method: string;
	host: string;
	pathPreview: string;
	/** Plain wording for a connected-app request. */
	appApproval?: AppApproval;
	/** The app step that raised a tool card. */
	toolCallId?: string;
	/** `skill` cards only: the full body that will be written. */
	body?: string;
	/** `bot` cards only: the name and the full role the user reads (from the stored proposal the card's hash covers). */
	botProposal?: { name: string; role: string };
	status: Approval["status"];
	grantScope?: Approval["grantScope"];
	autoDenied?: boolean;
	note?: string;
	decidedBy: string;
	decidedAt: number | null;
	createdAt: number;
	expiresAt: number | null;
	/** Jobs S3: which job waits on this card, and its title for the card's context line. */
	jobId?: string;
	jobTitle?: string;
	/** G4 S2: the group chat (room id) the card was raised in; its thread shows the card. */
	room?: string;
};

/** Project a stored approval for chat and Needs you, or for the existing decision log. */
export function approvalDto(
	approval: Readonly<Approval>,
	surface: "card" | "history" = "card",
): ApprovalDto {
	const presentation =
		approval.kind === "tool"
			? appApproval(approval.host, approval.method, approval.pathPreview, surface)
			: { pathPreview: approval.pathPreview };
	return {
		id: approval.id,
		bot: approval.bot,
		conversation: approval.conversation,
		origin: approval.origin,
		kind: approval.kind,
		method: approval.method,
		host: approval.host,
		...presentation,
		...(approval.kind === "tool" && approval.callId ? { toolCallId: approval.callId } : {}),
		...(approval.rule ? { rule: approval.rule } : {}),
		...(approval.reason ? { reason: approval.reason } : {}),
		...(approval.kind === "skill" || approval.kind === "app" || approval.kind === "memory"
			? { body: approval.body ?? "" }
			: approval.kind === "egress" && approval.body
				? { body: approval.body }
				: {}),
		status: approval.status,
		...(approval.grantScope !== undefined ? { grantScope: approval.grantScope } : {}),
		...(approval.autoDenied
			? {
					autoDenied: true,
					note: ROUTINE_AUTO_DENIED_NOTE,
				}
			: {}),
		decidedBy: approval.decidedBy,
		decidedAt: approval.decidedAt > 0 ? approval.decidedAt : null,
		createdAt: approval.at,
		expiresAt: approval.expiresAt > 0 ? approval.expiresAt : null,
		...(approval.jobId !== undefined ? { jobId: approval.jobId } : {}),
		...(approval.room !== undefined ? { room: approval.room } : {}),
	};
}

/** The job title a card's `jobId` names, for the card's context line (undefined when the job is gone). */
async function jobTitleOf(
	bot: BotHarness,
	approval: Readonly<Approval>,
): Promise<string | undefined> {
	if (approval.jobId === undefined) return undefined;
	const meta = await bot.harness.snapshot(
		JobMetaDoc,
		approval.conversation as ConversationId,
		BACKGROUND_CONTEXT,
	);
	if (meta?.jobId === undefined || meta.parentConversation === 0) return undefined;
	return (
		await bot.harness.snapshot(
			JobDoc,
			meta.parentConversation as ConversationId,
			meta.jobId,
			BACKGROUND_CONTEXT,
		)
	)?.title;
}

/** The card's DTO plus its job title when it was raised by a background job (Jobs S3). */
async function cardDto(
	bot: BotHarness,
	approval: Readonly<Approval>,
	surface: "card" | "history" = "card",
): Promise<ApprovalDto> {
	const dto = approvalDto(approval, surface);
	const title = await jobTitleOf(bot, approval);
	if (title !== undefined) dto.jobTitle = title;
	if (approval.kind === "bot") {
		const proposal = await bot.harness.snapshot(
			BotProposalDoc,
			approval.conversation as ConversationId,
			approval.id,
			BACKGROUND_CONTEXT,
		);
		const intact =
			proposal !== undefined && botProposalHash(proposal.name, proposal.role) === approval.argsHash;
		dto.botProposal = { name: approval.method, role: intact ? proposal.role : "" };
	}
	return dto;
}

/**
 * The conversations a bot raises cards in: its 1:1 chat, its room conversations, and the child conversations of its
 * active and recent jobs (Jobs S3 — a job's card waits in the child's conversation, mirrored into the parent chat).
 */
export async function conversationsOf(
	bot: BotHarness,
	record: BotRecord,
): Promise<ConversationId[]> {
	const out: ConversationId[] = [
		record.conversationId,
		...Object.values(record.roomConversations ?? {}),
	];
	const index = await bot.harness.snapshot(JobIndexDoc, record.conversationId, BACKGROUND_CONTEXT);
	for (const id of index?.ids ?? []) {
		const job = await bot.harness.snapshot(JobDoc, record.conversationId, id, BACKGROUND_CONTEXT);
		if (job?.conversation) out.push(job.conversation as ConversationId);
	}
	return out;
}

/** Every card of a bot, expiring the ones past their TTL first (so nothing stale is shown as pending). */
async function cardsOf(bot: BotHarness, record: BotRecord): Promise<Readonly<Approval>[]> {
	const out: Readonly<Approval>[] = [];
	for (const conversationId of await conversationsOf(bot, record)) {
		await bot.approvals.expireDue(record.slug, conversationId);
		out.push(...(await bot.approvals.list(conversationId)));
	}
	return out;
}

/**
 * `POST /api/bots/:slug/approvals/:id { conversation, decision: "allow" | "deny" }`: the user's answer to a card.
 * `conversation` is the conversation the card was raised in (`Approval.conversation`, from the pending list). 404 for an
 * unknown bot, a conversation that is not this bot's, an unknown id or another bot's card; 400 for a malformed body.
 * 200 → the card's state after the decision as an `ApprovalDto`. Idempotent: a card already decided, cancelled or expired
 * comes back as it is (a late Allow on an `expired` card is the design's: the grant and the retry follow). The decision
 * commits together with a display-only entry in the card's conversation (`APPROVAL_DECISION_ENTRY_KIND`), so an open
 * stream carries it. A replay returns the same state and appends nothing.
 * A known card in a deleted room may still be in an open inbox. Deleting the room cancels its cards (`rooms.remove`, G4
 * S3), so that card is stored `cancelled` and comes back as it is; one stored `pending` before S3 is reported as cancelled.
 */
export async function decideApprovalApi(
	bot: BotHarness,
	slug: string,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug); // 404 first
	const { conversation, decision, scope } = body;
	if (typeof conversation !== "number" || !Number.isSafeInteger(conversation) || conversation < 0)
		throw new HttpError(400, '"conversation" must be a conversation id');
	if (decision !== "allow" && decision !== "deny")
		throw new HttpError(400, '"decision" must be "allow" or "deny"');
	if (scope !== undefined && scope !== "once" && scope !== "chat")
		throw new HttpError(400, '"scope" must be "once" or "chat"');
	const conversationId = (await conversationsOf(bot, record)).find(
		(known) => Number(known) === conversation,
	);
	if (conversationId === undefined) {
		const formerConversation = conversation as ConversationId;
		const card = await bot.approvals.get(formerConversation, id);
		if (card?.bot === slug) {
			// Deleting a room unbinds its bot conversations but leaves their room-turn marks. A decision from
			// a stale inbox only reads the old card so it cannot create a grant or wake the deleted room. (The
			// pending-to-cancelled mapping below is only for cards of rooms deleted before S3 cancelled them.)
			const run = await bot.harness.snapshot(RoomRunDoc, formerConversation, BACKGROUND_CONTEXT);
			if (run?.submissions.length && !(await botForConversation(bot.harness, formerConversation))) {
				return {
					status: 200,
					json: approvalDto(card.status === "pending" ? { ...card, status: "cancelled" } : card),
				};
			}
		}
		throw new HttpError(404, "unknown approval");
	}
	if (scope === "chat") {
		const target = await bot.approvals.get(conversationId, id);
		if (!target) throw new HttpError(404, "unknown approval");
		if (
			decision !== "allow" ||
			target.kind !== "web" ||
			(target.method !== "GET" && target.method !== "OPEN") ||
			target.origin !== "chat" ||
			target.room !== undefined
		) {
			throw new HttpError(
				400,
				"Chat-wide approval is only available for reading or opening a website in chat",
			);
		}
	}
	// `decide` appends the display-only decision entry inside its own commit (only when that commit moved the card), so a
	// replay or a concurrent answer appends nothing more.
	let after: Awaited<ReturnType<typeof bot.approvals.decide>>;
	try {
		after = await bot.approvals.decide(slug, conversationId, id, decision, scope);
	} catch (error) {
		if (error instanceof BotNameTakenError || error instanceof BotLimitError) {
			// Only preflight failures keep the card pending (409). If `createBot` failed after the transition commit,
			// the card is already allowed: do not return 409 or claim it is pending.
			const current = await bot.approvals.get(conversationId, id);
			if (current?.status === "pending") throw new HttpError(409, error.message);
			throw new HttpError(
				500,
				`The card was allowed, but the bot could not be made: ${error.message}`,
			);
		}
		throw error;
	}
	if (!after) throw new HttpError(404, "unknown approval");
	return { status: 200, json: await cardDto(bot, after) };
}

/**
 * Every card still waiting, of every bot and every conversation of the install (a bot's 1:1 chat and its room
 * conversations), oldest first, with `room` set when the card was raised in one of the bot's group chats. Cards past
 * their TTL are expired on read (`expireDue`) and therefore not listed. This is the one pending list behind
 * `GET /api/approvals` and the "Needs you" inbox (`needs-you-api.ts`), so the two can never drift apart.
 */
export async function pendingCardsOfAllBots(
	bot: BotHarness,
): Promise<{ approval: ApprovalDto; room: boolean }[]> {
	const pending: { approval: ApprovalDto; room: boolean }[] = [];
	for (const record of await listBots(bot.harness)) {
		const rooms = new Set<number>(
			Object.values(record.roomConversations ?? {}).map((id) => Number(id)),
		);
		for (const card of await cardsOf(bot, record)) {
			if (card.status !== "pending") continue;
			pending.push({
				approval: await cardDto(bot, card),
				room: rooms.has(Number(card.conversation)),
			});
		}
	}
	pending.sort((a, b) => a.approval.createdAt - b.approval.createdAt);
	return pending;
}

/**
 * `GET /api/approvals`: every card still waiting, of every bot and every conversation of the install (a bot's 1:1 chat and
 * its room conversations), oldest first, as `{ approvals: ApprovalDto[] }`. Cards past their TTL are expired on read
 * (`expireDue`) and therefore not listed. This is all the sidebar needs: a bot has a pending card when its slug is here
 * ("Waiting for your OK", "Needs you"); there is no count on the bot list.
 */
export async function pendingApprovalsApi(bot: BotHarness): Promise<ApiResult> {
	const pending = await pendingCardsOfAllBots(bot);
	return {
		status: 200,
		json: {
			approvals: pending.map(({ approval }) => approval),
		},
	};
}

/**
 * Every card that is no longer waiting, of every bot and conversation, most recently resolved first (at most
 * `RESOLVED_MAX`) — the "resolved today" group of the Needs you inbox (issue 31). Expiry is applied on read like the
 * pending list, so a card past its TTL shows here as `expired`. A card the owner's next message cancelled (`cancelIn`)
 * shows as `cancelled` too. A retired bot's cards are forgotten with it.
 */
export const RESOLVED_MAX = 100;

/** When a resolved card left the pending list: its decision, else its expiry, else when it was raised. An expired card's `decidedAt` is stamped when the expiry is READ (expireIn applies it lazily), so its `expiresAt` — the moment it lapsed — is the truth. */
export function resolvedAtOf(dto: ApprovalDto): number {
	if (dto.status === "expired") return dto.expiresAt ?? dto.decidedAt ?? dto.createdAt;
	return dto.decidedAt ?? dto.expiresAt ?? dto.createdAt;
}

/** Every resolved card of every bot, most recently resolved first, at most `RESOLVED_MAX` — the "resolved today" group. */
export async function resolvedCardsOfAllBots(bot: BotHarness): Promise<ApprovalDto[]> {
	const resolved: ApprovalDto[] = [];
	for (const record of await listBots(bot.harness)) {
		for (const card of await cardsOf(bot, record)) {
			if (card.status === "pending") continue;
			resolved.push(await cardDto(bot, card));
		}
	}
	resolved.sort((a, b) => resolvedAtOf(b) - resolvedAtOf(a));
	return resolved.slice(0, RESOLVED_MAX);
}

/**
 * `GET /api/bots/:slug/approvals`: the decision log of one bot, newest first, at most `APPROVAL_LOG_MAX` (200) cards, as
 * `{ approvals: ApprovalDto[] }` (status, `decidedBy`, `decidedAt`). 404 for an unknown bot.
 */
export async function approvalLogApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug);
	const cards = await cardsOf(bot, record);
	cards.sort((a, b) => b.at - a.at || b.id.length - a.id.length || (a.id < b.id ? 1 : -1));
	return {
		status: 200,
		json: {
			approvals: await Promise.all(
				cards.slice(0, APPROVAL_LOG_MAX).map((card) => cardDto(bot, card, "history")),
			),
		},
	};
}

/** A card in the thread (`kind: "approval"`, where it was raised) or a change to one (`"approval-update"`, stream only). */
export type ApprovalEntryDto = {
	id: number;
	kind: "approval" | "approval-update";
	approval: ApprovalDto;
};

/**
 * The chat's DTOs plus its approval cards: `dtos` is what `entryDtos(entries)` made (it drops entries it does not know);
 * this puts the card of every `pibot.approval` entry back at its place, carrying the card's CURRENT status, and — when
 * `live` — the decision entries as `approval-update`. A messages load passes `live: false` (the card already shows the
 * current status); the stream passes `true`. A card whose doc is gone (a retired bot) is left out. Generic over the DTO
 * type: a group chat's log (`roomEntryDtos`, G4 S2) goes through it too, its `approval-ref` pointers naming the bot's
 * room conversation the card doc lives on.
 */
export async function withApprovalCards<T extends { id: number }>(
	bot: BotHarness,
	conversationId: ConversationId,
	entries: readonly EntryRecord[],
	dtos: readonly T[],
	live: boolean,
): Promise<(T | ApprovalEntryDto)[]> {
	const extra: ApprovalEntryDto[] = [];
	for (const entry of entries) {
		const isCard = entry.kind === APPROVAL_ENTRY_KIND || entry.kind === APPROVAL_REF_ENTRY_KIND;
		if (!isCard && !(live && entry.kind === APPROVAL_DECISION_ENTRY_KIND)) continue;
		const data = (entry.data ?? {}) as { id?: unknown; conversation?: unknown };
		if (typeof data.id !== "string") continue;
		// A job's `approval-ref` (and its mirrored decision) names the CHILD conversation the card doc lives on.
		const on =
			typeof data.conversation === "number"
				? (data.conversation as ConversationId)
				: conversationId;
		const approval = await bot.approvals.get(on, data.id);
		if (!approval) continue;
		extra.push({
			id: entry.id as number,
			kind: isCard ? "approval" : "approval-update",
			approval: await cardDto(bot, approval),
		});
	}
	if (extra.length === 0) return [...dtos];
	return [...dtos, ...extra].sort((a, b) => a.id - b.id);
}
