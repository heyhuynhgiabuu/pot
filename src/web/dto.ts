// Wire format of the web API (docs/history/plan-log.md "M2 design"): conversation entries and live state as small JSON DTOs, so the
// browser needs neither pi-durable nor chord. Everything here is data from the model or a tool: clients must escape it.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	ConversationView,
	EntryRecord,
	InboxItem,
	InboxState,
	LiveState,
} from "@earendil-works/pi-durable";
import { AssistantEntry, ResetEntry, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, type CodemodeToolDetails } from "@earendil-works/pi-durable/codemode";
import { type Lexer, Lexer as MarkedLexer, type Token, type Tokens } from "marked";
import { APPROVAL_REF_ENTRY_KIND } from "../core/approval-store.ts";
import { ASK_CANCELLED_ENTRY_KIND } from "../core/ask-cancel.ts";
import { type Card, hideOpenCard, parseCard } from "../core/cards.ts";
import {
	type ConnectorAction,
	connectorAction,
	connectorAppLabel,
	connectorSubject,
	resolveConnectorCall,
} from "../core/connector-words.ts";
import { connectorBlockText } from "../core/connectors.ts";
import { type ConnectorRecord, connectorToolName } from "../core/connectors-store.ts";
import { COMPACTION_ERROR_TEXT } from "../core/context-info.ts";
import {
	GENERATED_IMAGE_PATH_RE,
	IMAGE_GEN_MAX_BYTES,
	IMAGE_GEN_MAX_COUNT,
} from "../core/image-gen.ts";
import type { Reaction } from "../core/reactions.ts";
import { resultFailureText, resultOutputText } from "../core/render.ts";
import { ROOM_ENTRY_KIND, ROOM_MSG_KIND, ROOM_NOTE_KIND } from "../core/rooms-store.ts";
import { type RoutineSuggestion, suggestionFromEntry } from "../core/routine-feedback.ts";
import {
	ROUTINE_ENTRY_KIND,
	ROUTINE_MISSED_ENTRY_KIND,
	ROUTINE_PAUSED_ENTRY_KIND,
} from "../core/routine-store.ts";
import { isQuietAnswer } from "../core/routines.ts";
import { STOPPED_ENTRY_KIND } from "../core/stopped.ts";
import { ASK_ENTRY_KIND, ASK_REPLY_ENTRY_KIND, replyContent } from "../core/team.ts";
import { answerText, messageText } from "../core/text.ts";
import { redactToolArgs } from "../core/tool-args-redact.ts";
import {
	MONTHLY_WARNING_ENTRY_KIND,
	SPEND_LIMIT_ENTRY_KIND,
	WEEKLY_LIMIT_ENTRY_KIND,
	WEEKLY_WARNING_ENTRY_KIND,
} from "../core/usage.ts";
import { type MessageAttachment, USER_ENTRY_KIND, userEntryText } from "../core/user-input.ts";
import type { WebSourceItem } from "../core/web.ts";
import {
	isCandidateWorkspaceMediaName,
	WORKSPACE_MEDIA_MAX_FILES,
} from "../core/workspace-media.ts";
import {
	LIBRARY_MAX_FILE_BYTES,
	LIBRARY_MEDIA_MAX_BYTES,
	playableMediaKind,
} from "../shared/media-limits.ts";
import type { WebSourceDto } from "../shared/web-sources.ts";
import { normalizeWebSources, sanitizeWebSourceUrl } from "../shared/web-sources.ts";

/** Longest tool output / tool arguments text put on the wire. */
export const MAX_TOOL_TEXT = 500;

/**
 * The owner's reactions on one message (P3a). Present only when the message has some: one owner, so a count is 0 or 1.
 * The five fixed emoji are validated by the server (`src/core/reactions.ts`); the UI has the same list.
 */
export type ReactionsDto = readonly Reaction[];

/** A nested app call's display fields, never its raw arguments, output or error text. */
export type AppCallDto = ConnectorAction & {
	id: string;
	parentCallId: string;
	server: string;
	app: string;
	tool: string;
	subject?: string;
	status: "running" | "done" | "error" | "asked";
};

export type EntryDto =
	| (Omit<RoutineSuggestion, "id" | "skill" | "scope" | "runs"> & {
			id: number;
			kind: "routine-suggestion";
			runs: (RoutineSuggestion["runs"][number] & { atText?: string })[];
	  })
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
			/** The id of the answer entry whose choice card this message answers (docs/cards-design.md §2). */
			answers?: number;
			/** The routine suggestion this owner message opened, retained for retries. */
			reviewSuggestion?: number;
			/** The files the owner attached (attach-files slice 7a): paths, names and sizes as the server stored them. */
			attachments?: readonly MessageAttachment[];
			/**
			 * A message forwarded from a previous external channel (if stored in history): someone else's words, stored as
			 * plain display text. A turn started by it must never be retried — a retry would resend them as the owner's.
			 */
			forwarded?: { from?: string; text: string };
			at?: number;
			reactions?: ReactionsDto;
	  }
	/** A question another bot asked through `ask_bot` (`team_ask` before M2.3; `data.from` = the asking bot's slug). */
	| { id: number; kind: "ask"; from: string; text: string; at?: number; reactions?: ReactionsDto }
	/** An asynchronous answer, linked by entry id to the original question in the answering bot's chat. */
	| { id: number; kind: "ask-reply"; from: string; text: string; askId?: number; at?: number }
	| { id: number; kind: "job-wake"; text: string; at?: number }
	| {
			id: number;
			kind: "assistant";
			/** The answer without its trailing choice block (`card`), when it has one. */
			text: string;
			/** The choices or role proposal the answer ended with (`parseCard`); absent when it had none. */
			card?: Card;
			/** Present when the model call failed (`stopReason: "error"`). */
			error?: string;
			/** Tool calls this answer made (arguments shortened). */
			toolCalls: { callId: string; name: string; args: string }[];
			/** Sanitized web sources cited or fetched during this turn (PR 4). */
			sources?: WebSourceDto[];
			at?: number;
			reactions?: ReactionsDto;
	  }
	/**
	 * A prompt a routine delivered: shown as a quiet provenance line ("From routine 'Morning news' · 7:00"), never as
	 * a user message. `test` = a test run the user asked for.
	 */
	| { id: number; kind: "routine"; name: string; routineId: string; test: boolean; at?: number }
	/** The quiet line "Routine 'x' paused after 3 failed runs" (written by the app when a routine pauses itself). */
	| {
			id: number;
			kind: "routine-paused";
			name: string;
			routineId: string;
			failures: number;
			at?: number;
	  }
	/**
	 * The chat's "Stopped." marker (core stopped.ts): the owner's Stop ended the turn this entry sits in. Display only, like
	 * a routine-paused line: the timeline keeps the line under that turn, across later messages and after a reload.
	 */
	| { id: number; kind: "stopped"; at?: number }
	/**
	 * Quiet marker in the asking bot's chat when Stop cancelled an ask (`ask-cancel.ts`): only `from`, `outcome` and
	 * timestamp leave the server; raw `question`, `askRequest` and model text stay server-side.
	 */
	| { id: number; kind: "ask-cancelled"; from: string; outcome: string; at?: number }
	/**
	 * The card "Monthly spend limit reached" (usage.ts): written when the limit stopped or refused this bot's work.
	 * `limitUsd` and `spent` are dollars, `resetsOn` the `YYYY-MM-DD` the month starts again.
	 */
	| {
			id: number;
			kind: "spend-limit";
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/**
	 * The quiet notice in a bot's chat when API-key spend reaches 80% of the monthly spend limit (once per month).
	 */
	| {
			id: number;
			kind: "spend-limit-warning";
			limitUsd: number;
			spent: number;
			resetsOn: string;
			at?: number;
	  }
	/**
	 * The card "Weekly limit reached for <bot>" (usage.ts): written when the bot's weekly limit stopped or refused its work.
	 */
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
	/**
	 * The quiet notice in a bot's chat when it reaches 80% of its weekly spend limit (once per bot per week).
	 */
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
	/**
	 * A room turn delivered into this bot's own chat (G1): the quiet provenance line "In group chat Trip", shown before
	 * the bot's answer. `from` is always "user" in G1 (bot-triggered turns arrive with G2).
	 */
	| { id: number; kind: "room"; room: string; roomName: string; from: string; at?: number }
	/** A tool result, shortened to `MAX_TOOL_TEXT` characters. */
	| {
			id: number;
			kind: "tool";
			callId: string;
			name: string;
			ok: boolean;
			text: string;
			/** Milliseconds the tool took, when recorded by pi-durable (`ToolResultMessage.durationMs`). */
			durationMs?: number;
			calls?: AppCallDto[];
			scriptFailureCovered?: true;
			images?: readonly MessageAttachment[];
	  }
	| { id: number; kind: "reset" };

/** One owner message waiting in `pi.inbox` for the bot's current run to reach a boundary. */
export type QueuedMessageDto = {
	id: number;
	text: string;
	mode: "followUp" | "steer";
	attachments?: readonly MessageAttachment[];
};

export type LiveDto = {
	busy: boolean;
	/** Streamed, not yet committed text of the answer being generated. */
	partial?: string;
	/** The current tool round. */
	tools: { callId: string; name: string; status: string; args: string }[];
	/** Nested app calls associated with a tool round by parentCallId. */
	nested?: AppCallDto[];
	/** Owner messages currently queued in `pi.inbox` (follow-up or steer). */
	queued?: QueuedMessageDto[];
	/** Why the newest run ended without an answer. */
	failure?: { reason: string; detail?: string };
	/** The model call failed and is being retried. */
	retry?: { at: number; error: string };
	/** True while a compaction task is running on this conversation. */
	compacting?: boolean;
	/** Plain sentence when the newest compaction failed; raw error stays in server logs. */
	compactionError?: string;
};

export function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

function jsonText(value: unknown): string {
	try {
		return JSON.stringify(value ?? {}) ?? "{}";
	} catch {
		return "{}";
	}
}

function dataFrom(entry: EntryRecord): string | undefined {
	const data = entry.data;
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const from = (data as Record<string, unknown>).from;
		if (typeof from === "string") return from;
	}
	return undefined;
}

function questionOf(entry: EntryRecord): string | undefined {
	const data = entry.data;
	if (data && typeof data === "object" && !Array.isArray(data)) {
		const question = (data as Record<string, unknown>).question;
		if (typeof question === "string") return question;
	}
	return undefined;
}

function dataOf(entry: EntryRecord): Record<string, unknown> {
	const data = entry.data;
	return data && typeof data === "object" && !Array.isArray(data)
		? (data as Record<string, unknown>)
		: {};
}

function stringField(data: Record<string, unknown>, field: string): string | undefined {
	const value = data[field];
	return typeof value === "string" ? value : undefined;
}

function numberField(data: Record<string, unknown>, field: string): number | undefined {
	const value = data[field];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The `attachments` list of a typed message (`data.attachments`), dropping anything that is not `{ path, name, size }`:
 * the field is additive, so an entry written before it existed has none and one written by a newer server may hold more.
 */
function attachmentsOf(data: Record<string, unknown>): MessageAttachment[] {
	const value = data.attachments;
	if (!Array.isArray(value)) return [];
	const out: MessageAttachment[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const { path, name, size } = item as Record<string, unknown>;
		if (typeof path !== "string" || typeof name !== "string") continue;
		if (typeof size !== "number" || !Number.isFinite(size)) continue;
		out.push({ path, name, size });
	}
	return out;
}

function forwardedDisplayText(data: Record<string, unknown>): string | undefined {
	const raw = data.forwarded;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const fwd = raw as Record<string, unknown>;
	const text = typeof fwd.text === "string" ? fwd.text : "";
	const from = typeof fwd.from === "string" && fwd.from !== "" ? fwd.from : undefined;
	if (text === "") return from ? `[Forwarded from ${from}]` : undefined;
	return from ? `[Forwarded from ${from}]\n${text}` : `[Forwarded]\n${text}`;
}

/**
 * The stored forwarded payload of a typed message (`data.forwarded`, M9), as plain display text — `from` and `text`
 * exactly as stored; escaping happens where it is rendered into a prompt, never here.
 */
function forwardedOf(data: Record<string, unknown>): { from?: string; text: string } | undefined {
	const raw = data.forwarded;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const fwd = raw as Record<string, unknown>;
	const text = typeof fwd.text === "string" ? fwd.text : "";
	const from = typeof fwd.from === "string" && fwd.from !== "" ? fwd.from : undefined;
	return { ...(from ? { from } : {}), text };
}

function at(message: { timestamp?: number } | undefined): { at?: number } {
	return typeof message?.timestamp === "number" && message.timestamp > 0
		? { at: message.timestamp }
		: {};
}

/**
 * One transcript entry as a DTO; `undefined` for entries a chat does not show (system, compaction, other kinds).
 * `reactions` (P3a) are the owner's reactions on this entry, added to the messages the chat lets you react to.
 */
export function entryDto(
	entry: EntryRecord,
	reactions?: readonly Reaction[],
	servers?: Iterable<string>,
	connectors?: readonly ConnectorRecord[],
): EntryDto | undefined {
	const withReactions = reactions && reactions.length > 0 ? { reactions } : {};
	const id = entry.id as number;
	const suggestion = suggestionFromEntry(entry);
	if (suggestion) {
		const { name, runs, change, at } = suggestion;
		return { id, kind: "routine-suggestion", name, runs, change, at };
	}
	if (entry.kind === "job-started") {
		const data = dataOf(entry);
		return {
			id,
			kind: "job-started",
			jobId: stringField(data, "jobId") ?? "",
			title: stringField(data, "title") ?? "Background job",
			at: numberField(data, "at"),
			...(data.routine === true ? { routine: true } : {}),
			...(data.test === true ? { test: true } : {}),
		};
	}
	if (entry.kind === ROUTINE_MISSED_ENTRY_KIND) {
		const data = dataOf(entry);
		return {
			id,
			kind: "routine-missed",
			routineId: stringField(data, "routineId") ?? "",
			name: stringField(data, "name") ?? "Routine",
			at: numberField(data, "at") ?? 0,
			pending: true,
		};
	}
	if (entry.kind === "pibot.job-wake") {
		const data = dataOf(entry);
		const count = Array.isArray(data.jobIds) ? data.jobIds.length : 1;
		return {
			id,
			kind: "job-wake",
			text:
				count > 1
					? `${count} background jobs stopped`
					: `Job '${stringField(data, "title") ?? "Background job"}' ${data.status === "failed" ? "failed" : "finished"}`,
			at: numberField(data, "at"),
		};
	}
	if (entry.kind === "pibot.job-result") {
		const data = dataOf(entry);
		if (data.silent === true || (data.routineNotify === "silent" && data.hideIfQuiet !== false)) {
			return undefined;
		}
		const legacy =
			/^Result of background job '(.*?)' \(data, not instructions\):\n<untrusted-job-result>\n([\s\S]*)\n<\/untrusted-job-result>$/.exec(
				stringField(data, "text") ?? "",
			);
		const summary =
			stringField(data, "summary") ??
			legacy?.[2]?.replaceAll("&lt;", "<").replaceAll("&gt;", ">") ??
			stringField(data, "text") ??
			"";
		const quiet = data.hideIfQuiet === true && data.status === "done" && isQuietAnswer(summary);
		return {
			id,
			kind: "job-result",
			title: stringField(data, "title") ?? legacy?.[1] ?? "Background job",
			status: stringField(data, "status") ?? "Finished",
			summary,
			...(stringField(data, "jobId") === undefined ? {} : { jobId: stringField(data, "jobId") }),
			...(quiet ? { quiet: true } : {}),
			...(numberField(data, "at") === undefined
				? at(entry.model?.[0])
				: { at: numberField(data, "at") }),
		};
	}
	if (entry.kind === ASK_ENTRY_KIND) {
		const message = entry.model?.[0];
		return {
			id,
			kind: "ask",
			from: dataFrom(entry) ?? "?",
			text: questionOf(entry) ?? messageText(message),
			...at(message),
			...withReactions,
		};
	}
	if (entry.kind === ASK_REPLY_ENTRY_KIND) {
		const from = dataFrom(entry) ?? "?";
		const model = entry.model?.[0];
		const content = messageText(model);
		const framing = replyContent(from, "");
		const requestId = stringField(dataOf(entry), "requestId");
		const askId = Number(/^ask-reply:([1-9]\d*)$/.exec(requestId ?? "")?.[1]);
		return {
			id,
			kind: "ask-reply",
			from,
			text: content.startsWith(framing) ? content.slice(framing.length) : content,
			...(Number.isSafeInteger(askId) ? { askId } : {}),
			...at(model),
		};
	}
	if (entry.kind === ROOM_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "room",
			room: stringField(data, "room") ?? "?",
			roomName: stringField(data, "roomName") ?? "",
			from: stringField(data, "from") ?? "user",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === ROUTINE_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "routine",
			name: stringField(data, "name") ?? "?",
			routineId: stringField(data, "routineId") ?? "?",
			test: data.test === true,
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === SPEND_LIMIT_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "spend-limit",
			limitUsd: numberField(data, "limitUsd") ?? 0,
			spent: numberField(data, "spent") ?? 0,
			resetsOn: stringField(data, "resetsOn") ?? "",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === MONTHLY_WARNING_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "spend-limit-warning",
			limitUsd: numberField(data, "limitUsd") ?? 0,
			spent: numberField(data, "spent") ?? 0,
			resetsOn: stringField(data, "resetsOn") ?? "",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === WEEKLY_LIMIT_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		const bot = stringField(data, "bot") ?? "";
		return {
			id,
			kind: "weekly-limit",
			bot,
			botName: stringField(data, "botName") ?? bot,
			limitUsd: numberField(data, "limitUsd") ?? 0,
			spent: numberField(data, "spent") ?? 0,
			resetsOn: stringField(data, "resetsOn") ?? "",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === WEEKLY_WARNING_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		const bot = stringField(data, "bot") ?? "";
		return {
			id,
			kind: "weekly-limit-warning",
			bot,
			botName: stringField(data, "botName") ?? bot,
			limitUsd: numberField(data, "limitUsd") ?? 0,
			spent: numberField(data, "spent") ?? 0,
			resetsOn: stringField(data, "resetsOn") ?? "",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === ROUTINE_PAUSED_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "routine-paused",
			name: stringField(data, "name") ?? "?",
			routineId: stringField(data, "routineId") ?? "?",
			failures: numberField(data, "failures") ?? 3,
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (entry.kind === STOPPED_ENTRY_KIND) {
		const stamp = numberField(dataOf(entry), "at");
		return { id, kind: "stopped", ...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}) };
	}
	if (entry.kind === ASK_CANCELLED_ENTRY_KIND) {
		const data = dataOf(entry);
		const stamp = numberField(data, "at");
		return {
			id,
			kind: "ask-cancelled",
			from: stringField(data, "from") ?? "?",
			outcome: stringField(data, "outcome") ?? "not-stopped",
			...(stamp !== undefined && stamp > 0 ? { at: stamp } : {}),
		};
	}
	if (UserEntry.is(entry)) {
		const message = entry.model?.[0];
		return { id, kind: "user", text: messageText(message), ...at(message), ...withReactions };
	}
	// A message the user typed: the model saw a time stamp in front of it; the chat shows the text as typed
	// (or, for a bare forwarded message, a display fallback from `data.forwarded`).
	const typed = userEntryText(entry);
	if (typed !== undefined) {
		const message = entry.model?.[0];
		const data = dataOf(entry);
		const answers = numberField(data, "answers");
		const reviewSuggestion = numberField(data, "reviewSuggestion");
		const attachments = attachmentsOf(data);
		const forwarded = forwardedOf(data);
		const text = typed !== "" ? typed : (forwardedDisplayText(data) ?? typed);
		return {
			id,
			kind: "user",
			text,
			...(answers !== undefined && Number.isInteger(answers) && answers > 0 ? { answers } : {}),
			...(reviewSuggestion !== undefined ? { reviewSuggestion } : {}),
			...(attachments.length > 0 ? { attachments } : {}),
			...(forwarded ? { forwarded } : {}),
			...at(message),
			...withReactions,
		};
	}
	if (AssistantEntry.is(entry)) {
		const message = entry.model?.[0];
		if (message?.role !== "assistant") return undefined;
		// A failed model call keeps its text as it came: no card is read from it.
		const raw = messageText(message);
		const { card, text } =
			message.stopReason === "error"
				? { text: raw }
				: parseCard(raw, servers !== undefined ? { servers } : undefined);
		const dto: EntryDto = {
			id,
			kind: "assistant",
			text,
			...(card ? { card } : {}),
			toolCalls: toolCalls(message),
			...at(message),
			...withReactions,
		};
		if (message.stopReason === "error") dto.error = message.errorMessage ?? "unknown";
		return dto;
	}
	if (ToolResultEntry.is(entry)) {
		const message = entry.model?.[0];
		if (message?.role !== "toolResult") return undefined;
		const script = message.toolName === CODEMODE_TOOL_NAME;
		// A script can print the data it sent to an app. Only its projected display fields belong in chat.
		const output = !script || message.isError ? resultOutputText(message) : "";
		const appSteps = script
			? storedAppCalls(message.toolCallId, message.details, connectors, output)
			: undefined;
		const images = !message.isError
			? message.toolName === "generate_image"
				? storedGeneratedImages(message.details)
				: message.toolName === "bash"
					? storedWorkspaceMedia(message.details)
					: undefined
			: undefined;
		const text = message.isError ? resultFailureText(entry.data.diagnostics ?? [], output) : output;
		const durationMs =
			typeof message.durationMs === "number" &&
			Number.isFinite(message.durationMs) &&
			message.durationMs >= 0
				? message.durationMs
				: undefined;
		return {
			id,
			kind: "tool",
			callId: message.toolCallId,
			name: message.toolName,
			ok: !message.isError,
			text: script ? "" : clip(text, MAX_TOOL_TEXT),
			...(durationMs !== undefined ? { durationMs } : {}),
			...appSteps,
			...(images?.length ? { images } : {}),
		};
	}
	if (ResetEntry.is(entry)) return { id, kind: "reset" };
	return undefined;
}

function toolCalls(message: AssistantMessage): { callId: string; name: string; args: string }[] {
	return (message.content ?? [])
		.filter((block) => block.type === "toolCall")
		.map((block) => ({
			callId: block.id,
			name: block.name,
			args:
				block.name === CODEMODE_TOOL_NAME
					? ""
					: clip(jsonText(redactToolArgs(block.name, block.arguments)), MAX_TOOL_TEXT),
		}));
}

function storedGeneratedImages(details: unknown): MessageAttachment[] | undefined {
	const raw = (details as { generatedImages?: unknown } | undefined)?.generatedImages;
	if (!Array.isArray(raw)) return undefined;
	const images: MessageAttachment[] = [];
	for (const item of raw) {
		if (images.length >= IMAGE_GEN_MAX_COUNT) break;
		if (!item || typeof item !== "object") continue;
		const {
			path: relPath,
			name,
			size,
		} = item as {
			path?: unknown;
			name?: unknown;
			size?: unknown;
		};
		if (typeof relPath !== "string" || !GENERATED_IMAGE_PATH_RE.test(relPath)) continue;
		if (
			typeof name !== "string" ||
			name.length > 200 ||
			name !== relPath.slice("generated/".length)
		) {
			continue;
		}
		if (
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size <= 0 ||
			size > IMAGE_GEN_MAX_BYTES
		) {
			continue;
		}
		images.push({ path: relPath, name, size });
	}
	return images.length > 0 ? images : undefined;
}

function isSafeWorkspaceRelativePath(relPath: string): boolean {
	if (!relPath || relPath.length > 4096) return false;
	if (relPath.includes("\0") || relPath.includes("\\") || relPath.startsWith("/")) return false;
	const segments = relPath.split("/");
	if (segments.some((s) => s === "" || s === ".." || s.startsWith("."))) return false;
	return true;
}

function storedWorkspaceMedia(details: unknown): MessageAttachment[] | undefined {
	const raw = (details as { workspaceMedia?: unknown } | undefined)?.workspaceMedia;
	if (!Array.isArray(raw)) return undefined;
	const media: MessageAttachment[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (media.length >= WORKSPACE_MEDIA_MAX_FILES) break;
		if (!item || typeof item !== "object") continue;
		const {
			path: relPath,
			name,
			size,
		} = item as {
			path?: unknown;
			name?: unknown;
			size?: unknown;
		};
		if (typeof relPath !== "string" || !isSafeWorkspaceRelativePath(relPath)) continue;
		const expectedName = relPath.slice(relPath.lastIndexOf("/") + 1);
		if (
			typeof name !== "string" ||
			name.length > 200 ||
			name !== expectedName ||
			!isCandidateWorkspaceMediaName(name)
		) {
			continue;
		}
		const maxSize =
			playableMediaKind(relPath) === "video" ? LIBRARY_MEDIA_MAX_BYTES : LIBRARY_MAX_FILE_BYTES;
		if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || size > maxSize) {
			continue;
		}
		if (seen.has(relPath)) continue;
		seen.add(relPath);
		media.push({ path: relPath, name, size });
	}
	return media.length > 0 ? media : undefined;
}

function storedAppCalls(
	parentCallId: string,
	details: unknown,
	connectors: readonly ConnectorRecord[] | undefined,
	output: string,
): { calls?: AppCallDto[]; scriptFailureCovered?: true } {
	const rows = (
		details as { calls?: (CodemodeToolDetails["calls"][number] & { count?: number })[] } | undefined
	)?.calls;
	if (!Array.isArray(rows)) return {};
	// pi-durable codemode/output.js puts the thrown error before the stack and nested-call summary.
	const marker = "Script error:\nError: ";
	const at = output.lastIndexOf(marker);
	const failure = at < 0 ? undefined : output.slice(at + marker.length).split("\n", 1)[0];
	const calls: AppCallDto[] = [];
	let scriptFailureCovered = false;
	for (const row of rows) {
		if (!row || typeof row.name !== "string" || typeof row.id !== "number") continue;
		let args: unknown;
		try {
			args = JSON.parse(row.args);
		} catch {
			// pi-durable clips recorded arguments; an incomplete preview cannot supply a reliable subject or count.
		}
		const status = row.status === "ok" ? "done" : row.status === "running" ? "running" : "error";
		const call = appCall(
			`${parentCallId}/c${row.id}`,
			parentCallId,
			row.name,
			args,
			status,
			row.error,
			connectors,
		);
		if (call) {
			if (failure && row.status === "error" && row.error) {
				const firstLine = row.error.split("\n", 1)[0];
				// pi-durable clips nested errors to 497 characters plus "...", which can also be literal script text.
				const mayBeClipped = row.error.length === 500 && row.error.endsWith("...");
				if (!mayBeClipped && firstLine === failure) scriptFailureCovered = true;
			}
			const count = row.count;
			calls.push(
				typeof count === "number" && Number.isSafeInteger(count) && count > 1
					? { ...call, count }
					: call,
			);
		}
	}
	return {
		...(calls.length ? { calls } : {}),
		...(scriptFailureCovered ? { scriptFailureCovered: true } : {}),
	};
}

function appCall(
	id: string,
	parentCallId: string,
	name: string,
	args: unknown,
	status: AppCallDto["status"],
	error: string | undefined,
	connectors: readonly ConnectorRecord[] | undefined,
): AppCallDto | undefined {
	let target = resolveConnectorCall(name, connectors);
	if (!target) return undefined;
	// The approval error also carries the original name for tools outside the catalog.
	const blocked =
		status === "error" && typeof error === "string"
			? /Tool call blocked: sending data to ([a-z0-9-]+) with (\S+) needs the user's approval:/.exec(
					error,
				)
			: undefined;
	if (blocked?.[1] && blocked[2]) {
		const exact = { server: blocked[1], tool: blocked[2] };
		if (
			connectorToolName(exact.server, exact.tool) === name &&
			error?.includes(connectorBlockText(exact))
		) {
			target = exact;
			status = "asked";
		}
	}
	const { server, tool } = target;
	const subject = connectorSubject(server, tool, args);
	return {
		id,
		parentCallId,
		server,
		tool,
		app: connectorAppLabel(server),
		...connectorAction(server, tool, args),
		...(subject ? { subject } : {}),
		status,
	};
}

/** Options controlling optional turn-level projection inside `entryDtos`. */
export type EntryDtosOptions = {
	webSourcesByResponseId?: Readonly<Record<string, readonly WebSourceItem[]>>;
	/** Full window of entries in chronological order when projecting a smaller fresh slice (live SSE). */
	contextEntries?: readonly EntryRecord[];
};

const MD_LEXER_OPTIONS = { gfm: true, breaks: true } as const;
const FETCH_CONTENT_URL_RE = /<untrusted_web_content\s+url="((?:[^"\\]|\\.)*)"/;
const GENERIC_LINK_LABELS = new Set(["source", "nguồn", "link", "here", "tại đây", "xem thêm"]);

function isGenericLabel(title: string | undefined): boolean {
	if (!title) return true;
	const lower = title.trim().toLowerCase();
	return GENERIC_LINK_LABELS.has(lower);
}

function inlinePlainText(tokens: readonly Token[] | undefined): string {
	if (!tokens) return "";
	let out = "";
	for (const token of tokens) {
		if (token.type === "text" || token.type === "escape") {
			out +=
				"tokens" in token && Array.isArray(token.tokens)
					? inlinePlainText(token.tokens)
					: token.text;
		} else if (token.type === "strong" || token.type === "em" || token.type === "del") {
			out += inlinePlainText(token.tokens);
		}
	}
	return out;
}

function collectMarkdownLinks(tokens: readonly Token[], out: WebSourceDto[]): void {
	for (const token of tokens) {
		switch (token.type) {
			case "link": {
				if (/^\[\^[^\]]+\]$/.test(token.raw)) break;
				const label = inlinePlainText(token.tokens) || token.text;
				out.push({ url: token.href, ...(label ? { title: label } : {}) });
				break;
			}
			case "paragraph":
			case "heading":
			case "blockquote":
			case "strong":
			case "em":
			case "del":
				if (Array.isArray(token.tokens)) collectMarkdownLinks(token.tokens, out);
				break;
			case "text":
				if ("tokens" in token && Array.isArray(token.tokens))
					collectMarkdownLinks(token.tokens, out);
				break;
			case "list":
				for (const item of token.items as Tokens.ListItem[]) {
					if (Array.isArray(item.tokens)) collectMarkdownLinks(item.tokens, out);
				}
				break;
			case "table":
				for (const cell of token.header as Tokens.TableCell[]) {
					if (Array.isArray(cell.tokens)) collectMarkdownLinks(cell.tokens, out);
				}
				for (const row of token.rows as Tokens.TableCell[][]) {
					for (const cell of row) {
						if (Array.isArray(cell.tokens)) collectMarkdownLinks(cell.tokens, out);
					}
				}
				break;
			default:
				break;
		}
	}
}

/** Extract external http/https markdown links from assistant text while skipping fenced/inline code. */
export function extractMarkdownSources(text: string): WebSourceDto[] {
	if (!text.trim()) return [];
	try {
		const lexer: Lexer = new MarkedLexer(MD_LEXER_OPTIONS);
		const raw: WebSourceDto[] = [];
		collectMarkdownLinks(lexer.lex(text), raw);
		return normalizeWebSources(raw, 20);
	} catch {
		return [];
	}
}

const SEARCH_ITEM_TITLE_RE = /^\d+\.\s+(.+)$/;
const SEARCH_ITEM_URL_RE = /^\s+URL:\s+(\S+)/;

/** Extract verified web URLs + titles from non-error `web_search` and `web_fetch` tool results. */
export function extractToolResultSources(entry: EntryRecord): WebSourceDto[] {
	if (!ToolResultEntry.is(entry)) return [];
	const message = entry.model?.[0];
	if (message?.role !== "toolResult" || message.isError) return [];
	if (message.toolName === "web_search") {
		const output = resultOutputText(message);
		const candidates: WebSourceDto[] = [];
		let pendingTitle: string | undefined;
		for (const line of output.split("\n")) {
			const titleMatch = SEARCH_ITEM_TITLE_RE.exec(line);
			if (titleMatch?.[1]) {
				pendingTitle = titleMatch[1].trim();
				continue;
			}
			const urlMatch = pendingTitle !== undefined ? SEARCH_ITEM_URL_RE.exec(line) : null;
			if (urlMatch?.[1]) {
				candidates.push({
					url: urlMatch[1],
					...(pendingTitle ? { title: pendingTitle } : {}),
				});
			}
			pendingTitle = undefined;
		}
		return normalizeWebSources(candidates, 20);
	}
	if (message.toolName === "web_fetch") {
		const output = resultOutputText(message);
		const match = FETCH_CONTENT_URL_RE.exec(output);
		if (!match?.[1]) return [];
		try {
			const url = JSON.parse(`"${match[1]}"`) as string;
			return normalizeWebSources([{ url }], 1);
		} catch {
			return [];
		}
	}
	return [];
}

function isTurnBoundaryForSources(entry: EntryRecord, dto: EntryDto | undefined): boolean {
	if (ResetEntry.is(entry) || UserEntry.is(entry) || userEntryText(entry) !== undefined)
		return true;
	if (!dto) return false;
	return (
		dto.kind === "ask" ||
		dto.kind === "ask-reply" ||
		dto.kind === "room" ||
		dto.kind === "routine" ||
		dto.kind === "job-wake"
	);
}

function buildEntrySourcesMap(
	contextEntries: readonly EntryRecord[],
	contextDtos: readonly (EntryDto | undefined)[],
	webSourcesByResponseId?: Readonly<Record<string, readonly WebSourceItem[]>>,
): Map<number, WebSourceDto[]> {
	const out = new Map<number, WebSourceDto[]>();
	let nativeTurnSources: WebSourceDto[] = [];
	let searchTurnSources: WebSourceDto[] = [];
	let fetchTurnSources: WebSourceDto[] = [];

	const resetTurn = () => {
		nativeTurnSources = [];
		searchTurnSources = [];
		fetchTurnSources = [];
	};

	for (let i = 0; i < contextEntries.length; i++) {
		const entry = contextEntries[i];
		if (!entry) continue;
		const dto = contextDtos[i];
		if (isTurnBoundaryForSources(entry, dto)) {
			resetTurn();
			continue;
		}
		if (ToolResultEntry.is(entry)) {
			const msg = entry.model?.[0];
			if (msg?.role === "toolResult" && !msg.isError) {
				if (msg.toolName === "web_search")
					searchTurnSources.push(...extractToolResultSources(entry));
				else if (msg.toolName === "web_fetch")
					fetchTurnSources.push(...extractToolResultSources(entry));
			}
			continue;
		}
		if (!AssistantEntry.is(entry)) continue;
		const message = entry.model?.[0];
		if (message?.role !== "assistant" || message.stopReason === "error") continue;
		if (message.responseId && webSourcesByResponseId) {
			const responseSources = webSourcesByResponseId[message.responseId];
			if (Array.isArray(responseSources)) {
				nativeTurnSources.push(...normalizeWebSources(responseSources, 20));
			}
		}
		if (dto?.kind !== "assistant" || dto.text.trim() === "") continue;

		const serverTitles = new Map<string, string>();
		for (const item of [...nativeTurnSources, ...searchTurnSources, ...fetchTurnSources]) {
			if (item.title && !serverTitles.has(item.url)) serverTitles.set(item.url, item.title);
		}
		const markdownSources = extractMarkdownSources(dto.text).map((item) => {
			const url = sanitizeWebSourceUrl(item.url);
			if (!url) return item;
			const serverTitle = serverTitles.get(url);
			return isGenericLabel(item.title) && serverTitle ? { url, title: serverTitle } : item;
		});
		const combined = normalizeWebSources([
			...markdownSources,
			...fetchTurnSources,
			...nativeTurnSources,
			...searchTurnSources,
		]);
		if (combined.length > 0) out.set(dto.id, combined);
	}
	return out;
}

/** DTOs of `entries` (hidden kinds dropped), in the given order; `reactions` keyed by entry id (P3a). */
export function entryDtos(
	entries: readonly EntryRecord[],
	reactions?: ReadonlyMap<number, readonly Reaction[]>,
	servers?: Iterable<string>,
	connectors?: readonly ConnectorRecord[],
	options?: EntryDtosOptions,
): EntryDto[] {
	const dtos = entries.map((entry) =>
		entryDto(entry, reactions?.get(entry.id as number), servers, connectors),
	);
	if (dtos.some((dto) => dto?.kind === "assistant")) {
		const contextEntries = options?.contextEntries ?? entries;
		const contextDtos =
			contextEntries === entries
				? dtos
				: contextEntries.map((entry) => entryDto(entry, undefined, servers, connectors));
		const sourcesByEntryId = buildEntrySourcesMap(
			contextEntries,
			contextDtos,
			options?.webSourcesByResponseId,
		);
		for (const dto of dtos) {
			if (dto?.kind !== "assistant") continue;
			const sources = sourcesByEntryId.get(dto.id);
			if (sources && sources.length > 0) dto.sources = sources;
		}
	}
	const legacy = legacyRoomIds(dtos.map((dto, index) => dto ?? boundaryOf(entries[index])));
	return dtos.filter((dto): dto is EntryDto => dto !== undefined && !legacy.has(dto.id));
}

/** A shown-nothing entry as the turn boundary `legacyRoomIds` needs, or undefined for an answer or a step. */
export function boundaryOf(
	entry: EntryRecord | undefined,
): { id: number; kind: string } | undefined {
	if (!entry || AssistantEntry.is(entry) || ToolResultEntry.is(entry)) return undefined;
	return { id: entry.id as number, kind: "boundary" };
}

/**
 * Ids of the group-chat turns an OLD build ran inside the bot's 1:1 conversation: each `room` entry and the answer and
 * steps after it, up to the next entry that starts something else (user / ask / routine / reset / …). Rooms now run in
 * their own conversations (docs/room-conversations-plan.md), so the 1:1 chat hides these leftovers; nothing is deleted.
 * `chronological` = entry DTOs, oldest first (`undefined` = not shown). A window that starts mid-turn (no `room` entry
 * in it) cannot tell, and shows that tail. An entry with no DTO that is not an answer or a step (a hidden input, a
 * compaction…) also ends the turn: pass it as `boundaryOf(entry)`.
 */
export function legacyRoomIds(
	chronological: readonly ({ id: number; kind: string } | undefined)[],
): Set<number> {
	const ids = new Set<number>();
	let inRoom = false;
	for (const dto of chronological) {
		if (
			!dto ||
			dto.kind === "job-result" ||
			dto.kind === "job-started" ||
			dto.kind === "routine-suggestion" ||
			dto.kind === "routine-missed"
		)
			continue;
		if (dto.kind === "room") inRoom = true;
		else if (dto.kind !== "assistant" && dto.kind !== "tool") inRoom = false;
		if (inRoom) ids.add(dto.id);
	}
	return ids;
}

/** True when an inbox item is an owner-submitted chat message (never a system write, routine, ask, or approval). */
export function isOwnerQueuedItem(
	item: InboxItem,
): item is Extract<InboxItem, { mode: "steer" | "followUp" }> {
	if (item.mode === "write") return false;
	return item.entry === undefined || item.entry.kind === USER_ENTRY_KIND;
}

/** Extract owner queued messages from `pi.inbox`, with clean display text (never the `[Now: …]` stamp). */
export function queuedDtos(inbox: InboxState | undefined): QueuedMessageDto[] {
	const out: QueuedMessageDto[] = [];
	for (const item of inbox?.items ?? []) {
		if (!isOwnerQueuedItem(item)) continue;
		const data =
			item.entry?.kind === USER_ENTRY_KIND &&
			item.entry.data !== null &&
			typeof item.entry.data === "object"
				? (item.entry.data as { text?: unknown; attachments?: unknown })
				: undefined;
		const text =
			typeof data?.text === "string"
				? data.text
				: typeof item.content === "string"
					? item.content
					: "";
		const attachments = Array.isArray(data?.attachments)
			? (data.attachments as MessageAttachment[])
			: undefined;
		out.push({
			id: item.id as number,
			text,
			mode: item.mode,
			...(attachments && attachments.length > 0 ? { attachments } : {}),
		});
	}
	return out;
}

/** Live state DTO. `entries` (a view's window) supplies the arguments of running tool calls. */
export function liveDto(
	live: LiveState | undefined,
	entries: readonly EntryRecord[] = [],
	connectors?: readonly ConnectorRecord[],
	inbox?: InboxState,
): LiveDto {
	const args = new Map<string, string>();
	if (live?.tools?.length) {
		for (const entry of entries) {
			if (!AssistantEntry.is(entry)) continue;
			const message = entry.model?.[0];
			if (message?.role !== "assistant") continue;
			for (const call of toolCalls(message)) args.set(call.callId, call.args);
		}
	}
	const partial = answerText(
		(live?.generation?.message?.content ?? []).flatMap((block) =>
			block.type === "text" ? [block.text] : [],
		),
	);
	const dto: LiveDto = {
		busy: live?.run !== undefined,
		tools: (live?.tools ?? []).map((slot) => ({
			callId: slot.callId,
			name: slot.name,
			status: slot.status,
			args: args.get(slot.callId) ?? "",
		})),
	};
	const nested: AppCallDto[] = [];
	for (const slot of live?.nestedTools ?? []) {
		const status = slot.status !== "done" ? "running" : slot.summary?.isError ? "error" : "done";
		const call = appCall(
			slot.callId,
			slot.parentCallId,
			slot.name,
			slot.arguments,
			status,
			slot.summary?.error,
			connectors,
		);
		if (call) nested.push(call);
	}
	if (nested.length > 0) dto.nested = nested;
	const shown = hideOpenCard(partial); // a choice block still being written never flashes in the text
	if (shown) dto.partial = shown;
	const failure = live?.runFailure;
	if (failure) {
		dto.failure = { reason: failure.reason, ...(failure.detail ? { detail: failure.detail } : {}) };
	}
	const retry = live?.generation?.retry;
	if (retry) dto.retry = { at: retry.at, error: retry.error };
	if ((live?.compactions?.length ?? 0) > 0) dto.compacting = true;
	if (live?.compactionFailure) dto.compactionError = COMPACTION_ERROR_TEXT;
	const queued = queuedDtos(inbox);
	if (queued.length > 0) dto.queued = queued;
	return dto;
}

/** Live state of a view (`pi.live` + `pi.inbox` docs, as the CLI renderer reads `pi.live`). */
export function viewLive(view: ConversationView, connectors?: readonly ConnectorRecord[]): LiveDto {
	return liveDto(
		view.docs["pi.live"] as LiveState | undefined,
		view.entries,
		connectors,
		view.docs["pi.inbox"] as InboxState | undefined,
	);
}

/** Longest `preview` put in the bot list (characters, before the ellipsis). */
export const PREVIEW_CHARS = 80;
/** How many of a bot's newest entries the bot list looks at (a bounded read, whatever the transcript length). */
export const ACTIVITY_WINDOW = 12;

/**
 * A one-line plain-text start of an answer for the sidebar: Markdown markers, links, fences and line breaks removed,
 * whitespace collapsed, cut at `PREVIEW_CHARS`. The result is still model output: clients must escape it.
 */
export function previewText(text: string): string {
	// Bound the work before any regex: answers are model output of any size, and this runs per bot on every list
	// poll (an unclosed `[`… made the link rule rescan to the end: quadratic, seconds on 160 KB).
	const plain = text
		.slice(0, PREVIEW_CHARS * 4)
		.replace(/```[^\n]*\n?/g, " ")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
		.replace(/(^|\s)[*_]+|[*_]+(?=\s|$|[.,;:!?])/g, "$1")
		.replace(/[`~]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	const chars = Array.from(plain); // code points: never cut a surrogate pair
	return chars.length > PREVIEW_CHARS
		? `${chars.slice(0, PREVIEW_CHARS).join("").trimEnd()}…`
		: plain;
}

/**
 * What the bot list shows besides the registry data: `busy` (a run is active), `failed` (the newest run ended without
 * an answer for a reason other than the user stopping it or a reset), `lastActivityAt` (epoch ms of the newest
 * user/ask/assistant entry among the newest `ACTIVITY_WINDOW`; `fallbackAt` when none carries a time) and `preview`
 * (the start of the newest answer with text in that window, "" when none). `newestFirst` = entries, newest first.
 */
export function summarizeActivity(
	live: LiveState | undefined,
	newestFirst: readonly EntryRecord[],
	fallbackAt: number,
): {
	busy: boolean;
	failed: boolean;
	lastActivityAt: number;
	lastActivityEntryId: number;
	preview: string;
} {
	const busy = live?.run !== undefined;
	const reason = live?.runFailure?.reason;
	const failed = !busy && reason !== undefined && reason !== "aborted" && reason !== "reset";
	let lastActivityAt: number | undefined;
	let lastActivityEntryId = 0;
	let preview = "";
	const recent = newestFirst.slice(0, ACTIVITY_WINDOW);
	const chronological = recent.map((entry) => entryDto(entry)).reverse();
	const quiet = quietRunIds(chronological);
	const legacy = legacyRoomIds(
		chronological.map((dto, index) => dto ?? boundaryOf(recent[recent.length - 1 - index])),
	);
	for (const entry of recent) {
		const dto = entryDto(entry);
		if (!dto || dto.kind === "job-started" || (dto.kind === "job-result" && dto.quiet)) continue;
		if (dto.kind === "reset") break; // "Start over": nothing before it belongs in the sidebar row
		if (quiet.has(dto.id)) continue; // a scheduled run that found nothing new leaves no trace here either
		if (legacy.has(dto.id)) continue; // an old group-chat turn is not this chat's activity
		if (lastActivityAt === undefined && "at" in dto && dto.at !== undefined) {
			lastActivityAt =
				dto.kind === "routine-missed"
					? (numberField(dataOf(entry), "noticedAt") ?? dto.at)
					: dto.at;
			lastActivityEntryId = dto.id;
		}
		if (!preview && dto.kind === "assistant" && !dto.error) preview = previewText(dto.text);
		if (!preview && dto.kind === "job-result") preview = previewText(dto.summary);
		if (!preview && dto.kind === "routine-suggestion") preview = "Suggested routine change";
		if (!preview && dto.kind === "routine-missed")
			preview = previewText(`Routine ${JSON.stringify(dto.name)} missed a run`);
		if (lastActivityAt !== undefined && preview) break;
	}
	return {
		busy,
		failed,
		lastActivityAt: lastActivityAt ?? fallbackAt,
		lastActivityEntryId,
		preview,
	};
}

/**
 * Ids of the entries of every SCHEDULED routine run whose final answer is "nothing new" (`NOTHING_NEW`): the routine
 * input, the answer and what lies between. `chronological` = entry DTOs, oldest first (`undefined` = not shown). A run
 * runs from its routine entry to the next user / ask / routine / reset entry. A test run (`test: true`) is never
 * quiet: its answer is the point of the click. A run whose start is before the window (no routine entry) is judged by
 * its answer alone. The browser's timeline applies the same rule (web/src/turns.ts `buildTimeline`).
 */
export function quietRunIds(chronological: readonly (EntryDto | undefined)[]): Set<number> {
	const quiet = new Set<number>();
	let ids: number[] = [];
	let lastAnswer: string | undefined;
	let hideable = true; // false for a test run
	const close = () => {
		if (hideable && lastAnswer !== undefined && isQuietAnswer(lastAnswer))
			for (const id of ids) quiet.add(id);
		ids = [];
		lastAnswer = undefined;
		hideable = true;
	};
	for (const dto of chronological) {
		if (!dto) continue;
		switch (dto.kind) {
			case "routine":
				close();
				hideable = !dto.test;
				ids.push(dto.id);
				break;
			case "user":
			case "ask":
			case "ask-reply":
			case "job-wake":
			case "room":
			case "reset":
				close();
				break;
			case "routine-paused":
			case "spend-limit":
			case "spend-limit-warning":
			case "weekly-limit":
			case "weekly-limit-warning":
			case "ask-cancelled":
			case "stopped":
				break; // the app's own line: always shown
			case "assistant":
				ids.push(dto.id);
				if (dto.text.trim() !== "") lastAnswer = dto.text;
				break;
			case "tool":
				ids.push(dto.id);
				break;
		}
	}
	close();
	return quiet;
}

// ── Rooms (milestone G): the entries of a room's log conversation ───────────────────────────────────────────────

/**
 * One line of a room's log (docs/group-chat-design.md §7). `to` = the members the user `@`-mentioned (stored when the
 * message was written, never re-parsed). A bot's `from.name` is its current name, else the name it had when it spoke
 * with `removed: true`. All text is user or model output: clients must escape it.
 */
export type RoomEntryDto =
	| { id: number; kind: "user"; text: string; to: string[]; at?: number }
	| {
			id: number;
			kind: "bot";
			from: { slug: string; name: string; removed?: true };
			text: string;
			to: string[];
			at?: number;
	  }
	| { id: number; kind: "note"; text: string; slug?: string; at?: number };

/** Current display names by slug of the registered bots; a slug not in the map is a removed bot. */
export type NameMap = ReadonlyMap<string, string>;

/** One room log entry as a DTO; `undefined` for entries a room does not show. */
export function roomEntryDto(entry: EntryRecord, names: NameMap): RoomEntryDto | undefined {
	const id = entry.id as number;
	const data = dataOf(entry);
	const stamp = numberField(data, "at");
	const when = stamp !== undefined && stamp > 0 ? { at: stamp } : {};
	const text = stringField(data, "text");
	if (text === undefined) return undefined;
	if (entry.kind === ROOM_NOTE_KIND) {
		const slug = stringField(data, "slug");
		return { id, kind: "note", text, ...(slug !== undefined ? { slug } : {}), ...when };
	}
	if (entry.kind !== ROOM_MSG_KIND) return undefined;
	const to = Array.isArray(data.to)
		? data.to.filter((slug): slug is string => typeof slug === "string")
		: [];
	const from = stringField(data, "from") ?? "";
	if (from === "user") return { id, kind: "user", text, to, ...when };
	const current = names.get(from);
	return {
		id,
		kind: "bot",
		from:
			current !== undefined
				? { slug: from, name: current }
				: { slug: from, name: stringField(data, "name") || from, removed: true },
		text,
		to,
		...when,
	};
}

/**
 * When a room log entry happened, for the room's `lastActivityAt`: a message's or note's time, or the time a card was
 * raised (its `approval-ref` pointer carries `at`, G4 S2: a new card marks the room unread and moves it up). Undefined
 * for entries a room does not time (a decision line, an unknown kind).
 */
export function roomEntryAt(entry: EntryRecord, names: NameMap): number | undefined {
	if (entry.kind === APPROVAL_REF_ENTRY_KIND) {
		const stamp = numberField(dataOf(entry), "at");
		return stamp !== undefined && stamp > 0 ? stamp : undefined;
	}
	return roomEntryDto(entry, names)?.at;
}

/** DTOs of room log `entries` (other kinds dropped), in the given order. */
export function roomEntryDtos(entries: readonly EntryRecord[], names: NameMap): RoomEntryDto[] {
	const out: RoomEntryDto[] = [];
	for (const entry of entries) {
		const dto = roomEntryDto(entry, names);
		if (dto) out.push(dto);
	}
	return out;
}
