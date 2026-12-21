// Client-side chat state (pure, no React, no DOM): applies the server's SSE `snapshot` / `update` events and merged
// `/messages` pages to one bot's transcript. Entries are deduped by id and kept sorted; the wire types below mirror
// src/web/dto.ts (the browser bundle must not import server code). Everything in the DTOs is model/tool/bot output:
// the UI renders it as plain text only.

import type { WebSourceDto } from "../../src/shared/web-sources.ts";
import type { AppCallDto, ApprovalInfo } from "./api.ts";
import type { Card } from "./cards.ts";

export type ToolCallDto = { callId: string; name: string; args: string };

/** The owner's reactions on one message (P3a); present only when the message has some. */
export type ReactionDto = { emoji: string; at: number };

/** A file attached to a user message: path relative to the bot's workspace, name and size from the server's own stat. */
export type AttachmentDto = { path: string; name: string; size: number };

export type EntryDto =
	| {
			id: number;
			kind: "routine-suggestion";
			name: string;
			at: number;
			change: string;
			runs: {
				at: number;
				atText?: string;
				status: "done" | "quiet" | "skipped" | "failed" | "test";
				review: string;
			}[];
	  }
	| {
			id: number;
			kind: "job-started";
			jobId: string;
			title: string;
			at?: number;
			routine?: boolean;
			test?: boolean;
	  }
	| {
			id: number;
			kind: "routine-missed";
			routineId: string;
			name: string;
			at: number;
			timezone?: string;
			pending: boolean;
	  }
	| {
			id: number;
			kind: "job-result";
			title: string;
			status: string;
			summary: string;
			at?: number;
			jobId?: string;
			quiet?: boolean;
	  }
	| {
			id: number;
			kind: "user";
			text: string;
			/** The id of the answer entry whose card this message answers (docs/cards-design.md §2). */
			answers?: number;
			/** The routine suggestion this owner message opened, retained for retries. */
			reviewSuggestion?: number;
			/** The files sent with it (docs/attach-files-plan.md); absent on every older message. */
			attachments?: AttachmentDto[];
			/** A message forwarded from another chat (M9): someone else's words; never retried. */
			forwarded?: { from?: string; text: string };
			at?: number;
			reactions?: ReactionDto[];
	  }
	| { id: number; kind: "ask"; from: string; text: string; at?: number; reactions?: ReactionDto[] }
	| { id: number; kind: "ask-reply"; from: string; text: string; askId?: number; at?: number }
	| { id: number; kind: "job-wake"; text: string; at?: number }
	| {
			id: number;
			kind: "assistant";
			/** The answer without its choice block. */
			text: string;
			/** The choices or role proposal the answer ended with. */
			card?: Card;
			error?: string;
			toolCalls: ToolCallDto[];
			/** Sanitized web sources cited or fetched during this turn (PR 4). */
			sources?: WebSourceDto[];
			at?: number;
			reactions?: ReactionDto[];
	  }
	/** A prompt a routine delivered: a quiet provenance line, never a user bubble (`test` = a test run). */
	| { id: number; kind: "routine"; name: string; routineId: string; test: boolean; at?: number }
	/** The quiet line "Routine 'x' paused after 3 failed runs" (the app paused it). */
	| {
			id: number;
			kind: "routine-paused";
			name: string;
			routineId: string;
			failures: number;
			at?: number;
	  }
	/** The card "Monthly spend limit reached" (core usage.ts): dollars, and the day the month starts again. */
	| {
			id: number;
			kind: "spend-limit";
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/** The card "Weekly limit reached for <bot>" (core usage.ts): dollars, and the Monday it starts again. */
	| {
			id: number;
			kind: "weekly-limit";
			bot: string;
			botName: string;
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/** Quiet notice in a bot's chat when API-key spend reaches 80% of the monthly spend limit. */
	| {
			id: number;
			kind: "spend-limit-warning";
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/** Quiet notice in a bot's chat when it reaches 80% of its weekly spend limit. */
	| {
			id: number;
			kind: "weekly-limit-warning";
			bot: string;
			botName: string;
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/** The chat's "Stopped." marker (server stopped.ts): the owner's Stop ended the turn this entry sits in. */
	| { id: number; kind: "stopped"; at?: number }
	/** Quiet marker in the asking bot's chat when Stop cancelled an ask (server ask-cancel.ts). */
	| { id: number; kind: "ask-cancelled"; from: string; outcome: string; at?: number }
	| {
			id: number;
			kind: "tool";
			callId: string;
			name: string;
			ok: boolean;
			text: string;
			durationMs?: number;
			calls?: AppCallDto[];
			scriptFailureCovered?: true;
			images?: readonly AttachmentDto[];
	  }
	| { id: number; kind: "reset" }
	/** An egress approval card where it was raised (M3b; carries the card's status at load time), and a stream-only change to one. */
	| { id: number; kind: "approval" | "approval-update"; approval: ApprovalInfo };

/** One owner message waiting in the bot's queue (`pi.inbox`) for the current run to reach a boundary. */
export type QueuedMessageDto = {
	id: number;
	text: string;
	mode: "followUp" | "steer";
	attachments?: AttachmentDto[];
};

export type LiveDto = {
	busy: boolean;
	/** The FULL text streamed so far for the answer being generated (not a delta). */
	partial?: string;
	tools: { callId: string; name: string; status: string; args: string }[];
	nested?: AppCallDto[];
	queued?: QueuedMessageDto[];
	failure?: { reason: string; detail?: string };
	retry?: { at: number; error: string };
	compacting?: boolean;
	compactionError?: string;
};

export type SnapshotEvent = {
	entries: EntryDto[];
	live: LiveDto;
	/** More happened than the stream window holds: refetch through `/messages`. */
	gap: boolean;
	nextBefore?: number;
};
export type UpdateEvent = { entries: EntryDto[]; live: LiveDto };
export type MessagesPage = { entries: EntryDto[]; busy: boolean; nextBefore?: number };

export type ChatState = {
	/** Unique ids, ascending. */
	entries: EntryDto[];
	live: LiveDto;
	/** Older entries exist: pass this as `before`. Undefined = the start of the history is loaded. */
	nextBefore: number | undefined;
	/** Highest entry id seen (or sent by the server as the event id): the `lastEventId` for a reconnect. */
	cursor: number;
	/** A gap snapshot arrived: the caller must fetch the newest page and call `applyNewestPage`. */
	needsRefetch: boolean;
	/** A snapshot has been applied (false: still connecting). */
	loaded: boolean;
};

export const IDLE_LIVE: LiveDto = { busy: false, tools: [] };

export function emptyChat(): ChatState {
	return {
		entries: [],
		live: IDLE_LIVE,
		nextBefore: undefined,
		cursor: 0,
		needsRefetch: false,
		loaded: false,
	};
}

/** Union by entry id (an incoming entry replaces one with the same id), sorted ascending. */
export function mergeEntries(
	existing: readonly EntryDto[],
	incoming: readonly EntryDto[],
): EntryDto[] {
	if (incoming.length === 0) return existing.slice();
	const byId = new Map<number, EntryDto>();
	for (const entry of existing) byId.set(entry.id, entry);
	for (const entry of incoming) byId.set(entry.id, entry);
	return [...byId.values()].sort((a, b) => a.id - b.id);
}

function cursorOf(state: ChatState, entries: readonly EntryDto[], eventId?: string): number {
	let cursor = Math.max(state.cursor, entries.at(-1)?.id ?? 0);
	if (eventId && /^\d{1,15}$/.test(eventId)) cursor = Math.max(cursor, Number(eventId));
	return cursor;
}

/**
 * The first event of a connection. After a gap the old entries are dropped (there would be a hole between them and
 * the snapshot), `needsRefetch` is set and `nextBefore` is unknown until `applyNewestPage`.
 */
export function applySnapshot(state: ChatState, event: SnapshotEvent, eventId?: string): ChatState {
	const entries = event.gap
		? mergeEntries([], event.entries)
		: mergeEntries(state.entries, event.entries);
	const keepBefore = state.entries.length > 0 && !event.gap;
	return {
		entries,
		live: event.live,
		// a resume snapshot carries no `nextBefore`; a fresh one defines where older history starts
		nextBefore: event.gap ? undefined : keepBefore ? state.nextBefore : event.nextBefore,
		cursor: cursorOf(event.gap ? { ...state, cursor: 0 } : state, entries, eventId),
		needsRefetch: event.gap,
		loaded: true,
	};
}

export function applyUpdate(state: ChatState, event: UpdateEvent, eventId?: string): ChatState {
	const entries = mergeEntries(state.entries, event.entries);
	return { ...state, entries, live: event.live, cursor: cursorOf(state, entries, eventId) };
}

/**
 * The owner's reactions on one message after a toggle (the reply of `PUT …/reactions`). A reaction doc is not part of
 * the SSE stream (see `api.react`), so this reply is what the acting tab shows; the next timeline load agrees.
 */
export function applyReactions(
	state: ChatState,
	id: number,
	reactions: readonly ReactionDto[],
): ChatState {
	const entries = state.entries.map((entry) => {
		if (entry.id !== id) return entry;
		if (entry.kind !== "user" && entry.kind !== "ask" && entry.kind !== "assistant") return entry;
		const { reactions: _gone, ...rest } = entry;
		return reactions.length > 0 ? { ...rest, reactions: [...reactions] } : rest;
	});
	return { ...state, entries };
}

/** The newest page, fetched after a gap: merged in, and it defines where older history starts. */
export function applyNewestPage(state: ChatState, page: MessagesPage): ChatState {
	const entries = mergeEntries(state.entries, page.entries);
	return {
		...state,
		entries,
		nextBefore: page.nextBefore,
		cursor: cursorOf(state, entries),
		needsRefetch: false,
	};
}

/**
 * The newest page read again after something the stream does not tell (an approval card cancelled by a new message, a reset, or
 * expired): its entries replace the ones with the same id, so a card shows its real status. Unlike `applyNewestPage` it leaves
 * `nextBefore` alone, so older pages the reader already loaded stay reachable.
 */
export function applyRefresh(state: ChatState, page: MessagesPage): ChatState {
	const entries = mergeEntries(state.entries, page.entries);
	return { ...state, entries, cursor: cursorOf(state, entries) };
}

/**
 * A page of older entries requested with `before`. A stale answer (the boundary moved meanwhile) is ignored.
 * A page may be short or even empty while `nextBefore` is set (hidden entry kinds): keep paging.
 */
export function applyOlderPage(state: ChatState, before: number, page: MessagesPage): ChatState {
	if (state.nextBefore !== before) return state;
	return {
		...state,
		entries: mergeEntries(state.entries, page.entries),
		nextBefore: page.nextBefore,
	};
}

// --- transcript view model ------------------------------------------------------------------------------------

export type TranscriptItem =
	| { key: number; type: "user"; text: string; at?: number }
	| { key: number; type: "ask"; from: string; text: string; at?: number }
	| { key: number; type: "assistant"; text: string; error?: string; at?: number }
	| { key: number; type: "tool"; name: string; ok: boolean; text: string; args?: string }
	| { key: number; type: "reset" };

/**
 * Entries → what the chat shows. A tool result line gets the arguments of its call (matched by call id, from the
 * assistant entry that made it). An assistant entry with no text and no error (a tool-only turn) shows nothing itself.
 */
export function transcript(entries: readonly EntryDto[]): TranscriptItem[] {
	const args = new Map<string, string>();
	for (const entry of entries) {
		if (entry.kind !== "assistant") continue;
		for (const call of entry.toolCalls) args.set(call.callId, call.args);
	}
	const items: TranscriptItem[] = [];
	for (const entry of entries) {
		switch (entry.kind) {
			case "user":
				items.push({
					key: entry.id,
					type: "user",
					text: entry.text,
					...(entry.at ? { at: entry.at } : {}),
				});
				break;
			case "ask":
				items.push({
					key: entry.id,
					type: "ask",
					from: entry.from,
					text: entry.text,
					...(entry.at ? { at: entry.at } : {}),
				});
				break;
			case "assistant":
				if (entry.text.trim() === "" && !entry.error) break;
				items.push({
					key: entry.id,
					type: "assistant",
					text: entry.text,
					...(entry.error ? { error: entry.error } : {}),
					...(entry.at ? { at: entry.at } : {}),
				});
				break;
			case "tool": {
				const callArgs = args.get(entry.callId);
				items.push({
					key: entry.id,
					type: "tool",
					name: entry.name,
					ok: entry.ok,
					text: entry.text,
					...(callArgs ? { args: callArgs } : {}),
				});
				break;
			}
			case "reset":
				items.push({ key: entry.id, type: "reset" });
				break;
		}
	}
	return items;
}

/** First line of `text`, cut to `max` characters (the collapsed summary of a tool line). */
export function oneLine(text: string, max = 80): string {
	const line = (text.split("\n").find((part) => part.trim() !== "") ?? "").trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
}
