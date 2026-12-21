// The chat timeline model (pure, no React, no DOM): transcript entries → turns → plain-language steps and summaries.
// Spec: docs/ux-tool-groups.md (A turn layout, B grouping, C titles, D errors, G summary grammar). Users are not
// technical: nothing here puts a raw tool name, exit code or JSON into a title or into the rendered UI. Everything in
// the DTOs is model/tool output: these functions only build strings, the UI renders them as text.

import { normalizeWebSources, type WebSourceDto } from "../../src/shared/web-sources.ts";
import type { AppCallDto, ApprovalInfo } from "./api.ts";
import { cardKey, foldApprovals } from "./approvals.ts";
import type { Card } from "./cards.ts";
import { tr, trPlural } from "./i18n.ts";
import {
	type AttachmentDto,
	type EntryDto,
	IDLE_LIVE,
	type LiveDto,
	type ReactionDto,
} from "./state.ts";
import { monthlyWarningNotice, weeklyWarningNotice } from "./usage-words.ts";

// ───────────────────────────── types ─────────────────────────────

/**
 * What a tool call did, for titles and summaries. `web` = a bash `curl`/`wget` of a URL. Old transcripts keep their
 * old tool names (`subagent`, `team_list`, `memory_list`, `forget`, `remember`, `team_ask`): they all still get a
 * category. `team_ask` also covers `ask_bot`; `remember` covers `memory` add and `forget` covers `memory` remove.
 */
export type Category =
	| "read"
	| "write"
	| "edit"
	| "bash"
	| "web"
	| "web_search"
	| "web_fetch"
	| "browser"
	| "generate_image"
	| "start_job"
	| "follow_up_job"
	| "read_job"
	| "cancel_job"
	| "routine"
	| "subagent"
	| "team_ask"
	| "remember"
	| "forget"
	| "memory_list"
	| "team_list"
	| "share"
	| "search_chat"
	| "app"
	| "script"
	| "other";

/** Calls of one family in a row become one step. `bash`, `subagent`, `team_ask` and the rest never merge (spec B). */
export type Family = "read" | "change" | "remember" | Category;

export type StepStatus = AppCallDto["status"];

export type Call = {
	callId: string;
	/** The raw tool name (Details / Detailed level only). */
	name: string;
	/** The arguments as sent on the wire (JSON text, maybe clipped). */
	args: string;
	status: StepStatus;
	/** The tool result text; undefined while running. */
	output?: string;
	/** Execution time in ms from pi-durable; absent for running, legacy, or nested app calls. */
	durationMs?: number;
	category: Category;
	/** Basename of the file (read/write/edit), the note text (remember) or the bot slug (team_ask/ask_bot). */
	subject?: string;
	/** The file path as given (identity for "unique files"; never shown in the simple view). */
	path?: string;
	/** Host of a `curl`/`wget` URL. */
	host?: string;
	/** The shell command (bash/web). */
	command?: string;
	/** Plain connected-app action projected by the server. */
	appCall?: AppCallDto;
	/** Current resolution of the card raised by this call, if loaded. */
	appDecision?: Exclude<ApprovalInfo["status"], "pending">;
	/** Images generated and saved to the workspace by a successful `generate_image` call. */
	images?: readonly AttachmentDto[];
};

export type Explanation = {
	text: string;
	/** `edit-hosts`: the UI offers a button that opens the bot's Settings page at its Websites section. */
	action?: "edit-hosts";
};

export type Step = {
	key: string;
	family: Family;
	status: StepStatus;
	/** Plain-language title ("Looked at 3 files", "Opening example.com…"). */
	title: string;
	/** Muted text after the title (file names); never a command or a path. */
	detail?: string;
	explanation?: Explanation;
	calls: Call[];
};

export type TurnItem =
	| { type: "commentary"; key: string; entryId?: number; text: string }
	| { type: "step"; key: string; step: Step };

export type Turn = {
	type: "turn";
	key: string;
	/** What started the turn; absent when the turn begins before the loaded history does (or is the synthetic open one). */
	prompt?: {
		id: number;
		kind: "user" | "ask" | "ask-reply" | "routine" | "job-wake";
		text: string;
		from?: string;
		askId?: number;
		/** routine: the routine's name, its id and whether this run was a test the user asked for. */
		name?: string;
		routineId?: string;
		test?: boolean;
		at?: number;
		/** The owner's reactions on this message (P3a; user and ask messages only). */
		reactions?: ReactionDto[];
		/** The files sent with this user message (a bot's own chat only). */
		attachments?: AttachmentDto[];
		/** A message forwarded from another chat (M9): someone else's words; never retried as the owner's. */
		forwarded?: { from?: string; text: string };
		/** The routine suggestion this user message opened. */
		reviewSuggestion?: number;
	};
	/** Commentary and steps in order. Commentary = assistant text before the last tool call. */
	items: TurnItem[];
	steps: Step[];
	/** The text after the last tool call (or the whole text of a turn without tools). */
	answer?: {
		id: number;
		/** Every assistant entry ID merged into this final answer (for jump-to-message anchors). */
		entryIds?: number[];
		text: string;
		at?: number;
		reactions?: ReactionDto[];
		/** The choices or role proposal the answer ends with (docs/cards-design.md); absent for plain answers. */
		card?: Card;
		/** The text of the first user message that answers the card (its `answers` names this entry); absent = still open. */
		answeredWith?: string;
		/** Grounded external web sources cited or fetched for this answer (PR 4). */
		sources?: WebSourceDto[];
	};
	/** Text streamed so far (open turn only). */
	partial?: string;
	/** The turn did not finish: why it stopped (used only to pick a plain message; never shown raw). `aborted` is the owner's Stop, under a cut-off answer too. */
	failure?: { reason: string; detail?: string };
	/** This is the running turn (the last one, while the bot is busy). */
	open: boolean;
	/** The model call failed and is being retried (open turn only). */
	retrying: boolean;
	/** A pending approval raised during this open turn needs the owner's answer. */
	waitingApproval: boolean;
	/** First timestamp of the turn. */
	startedAt?: number;
	/** First entry → answer, when both timestamps exist. */
	durationMs?: number;
	/** One sentence: "Looked at 3 files and ran a command" ("" when there are no steps). */
	summary: string;
	/** Generated images emitted during this turn, shown inline outside folded steps. */
	generatedImages?: AttachmentDto[];
};

/** A job's single position in the parent timeline and its durable fallback if it ages out of the list. */
export type JobTimelineItem = {
	type: "job";
	key: string;
	entry: number;
	jobId?: string;
	title: string;
	status: string;
	summary: string;
};

export type TimelineItem =
	| Turn
	| JobTimelineItem
	| {
			type: "routine-suggestion";
			key: string;
			suggestion: Extract<EntryDto, { kind: "routine-suggestion" }>;
			opened: boolean;
	  }
	| {
			type: "routine-missed";
			key: string;
			routineId: string;
			name: string;
			at: number;
			timezone?: string;
			pending: boolean;
	  }
	| { type: "reset"; key: string }
	/** A quiet line of the app itself ("Routine \"Morning news\" paused after 3 failed runs in a row."). */
	| { type: "notice"; key: string; text: string }
	/** An egress approval card (M3b) at the place its `approval` entry sits, with its newest status (approvals.ts `foldApprovals`). */
	| { type: "approval"; key: string; approval: ApprovalInfo }
	/** The monthly spend limit stopped or refused this bot's work (core usage.ts): a card with a way to Settings › Usage. */
	| { type: "spend-limit"; key: string; limitUsd: number; resetsOn: string }
	/** This bot's weekly spend limit stopped or refused its work (core usage.ts): a card linking to its Settings page. */
	| {
			type: "weekly-limit";
			key: string;
			bot: string;
			botName: string;
			limitUsd: number;
			resetsOn: string;
	  };

// ───────────────────────────── routines ─────────────────────────────

/** The sentinel a routine answers when there is nothing to report (core `QUIET_SENTINEL`, routines.ts). */
export const QUIET_SENTINEL = "NOTHING_NEW";

/**
 * True when an answer says "nothing new" (the sentinel alone, ignoring case, quotes and a final stop): the same rule as
 * the core's `isQuietAnswer` (routines.ts), copied here because the browser bundle cannot import server code. A test
 * keeps the two in step. The chat hides such an answer and the routine prompt before it.
 */
export function isQuietAnswer(answer: string): boolean {
	return (
		answer
			.trim()
			.replace(/^[\s"'`*_]+|[\s"'`*_.!]+$/gu, "")
			.toUpperCase() === QUIET_SENTINEL
	);
}

/**
 * True while a streamed answer could still become the sentinel (`NOTHING_NEW`): the text so far, ignoring case and
 * quotes, is a prefix of it. A scheduled routine run holds such text back so "NOTHING_NEW" never flashes before the
 * answer is known (the terminal does the same: src/core/render.ts `quiet`).
 */
export function mayBecomeQuiet(partial: string): boolean {
	const text = partial
		.trim()
		.replace(/^[\s"'`*_]+|[\s"'`*_.!]+$/gu, "")
		.toUpperCase();
	return text !== "" && QUIET_SENTINEL.startsWith(text);
}

/** The app paused a routine: one plain sentence for the chat ("…paused after 3 failed runs in a row."). */
export function pausedNotice(name: string, failures: number): string {
	return trPlural(
		failures,
		'Routine "{name}" paused after {n} failed run in a row. You can turn it back on in About.',
		'Routine "{name}" paused after {n} failed runs in a row. You can turn it back on in About.',
		{ name },
	);
}

function leadingHttpStatus(detail: string): number | undefined {
	// Matches Anthropic/OpenAI SDK ("400 {...}", "429: ...", "HTTP 429 ...") and
	// pi-ai's formatProviderError ("OpenAI API error (429): ...").
	const match =
		/^\s*(?:HTTP\s+)?([1-5]\d\d)(?=[\s:),]|$)/i.exec(detail) ??
		/^\s*[A-Za-z0-9 _.-]{1,40}\(([1-5]\d\d)\)\s*:/.exec(detail);
	return match ? Number(match[1]) : undefined;
}

/** A plain, non-technical sentence for a turn failure (technical reasons stay in the server log). */
export function failureMessage(failure: { reason: string; detail?: string }): string {
	if (failure.reason === "aborted") return tr("Stopped.");
	const detail = failure.detail ?? "";
	const status = leadingHttpStatus(detail);
	if (status !== undefined) {
		if (status === 429 || status === 529 || (status >= 500 && status < 600)) {
			return tr("The AI service is busy right now. Try again in a moment.");
		}
		if (
			status === 401 ||
			(status === 403 &&
				/\b(auth|authentication|api[- ]?key|x-api-key|unauthorized)\b/i.test(detail))
		) {
			return tr("The AI account needs attention. Check AI accounts in Settings.");
		}
		return tr("Something went wrong on our side. Try again.");
	}
	const text = `${failure.reason} ${detail}`;
	if (/overloaded_error|rate_limit_error|\boverloaded\b|\brate[\s_-]?limit\b/i.test(text)) {
		return tr("The AI service is busy right now. Try again in a moment.");
	}
	if (
		/authentication_error|invalid x-api-key|invalid api[- ]?key|no api[- ]?key|\bauthentication\b/i.test(
			text,
		)
	) {
		return tr("The AI account needs attention. Check AI accounts in Settings.");
	}
	return tr("Something went wrong on our side. Try again.");
}

// ───────────────────────────── arguments ─────────────────────────────

/** A JSON object's string fields, also from arguments clipped mid-way by the server (a truncated last value is kept). */
function stringArgs(args: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		const value: unknown = JSON.parse(args);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const [key, field] of Object.entries(value)) {
				if (typeof field === "string") out[key] = field;
			}
			return out;
		}
	} catch {
		// clipped: fall through to the field scan
	}
	for (const match of args.matchAll(/"([A-Za-z_]{1,40})":"((?:[^"\\]|\\.)*)("|$)/g)) {
		const key = match[1];
		let text = match[2] ?? "";
		if (key === undefined || key in out) continue;
		if (match[3] === "" && text.endsWith("…")) text = text.slice(0, -1);
		try {
			text = JSON.parse(`"${text}"`) as string;
		} catch {
			// keep the raw scan
		}
		out[key] = text;
	}
	return out;
}

function pick(fields: Record<string, string>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = fields[key];
		if (value !== undefined && value.trim() !== "") return value;
	}
	return undefined;
}

/** Last path segment: titles never show a directory. */
export function basename(path: string): string {
	const parts = path.split(/[\\/]/).filter((part) => part !== "");
	const name = parts.at(-1) ?? path;
	return name.length > 40 ? `${name.slice(0, 40)}…` : name;
}

/** `text` on one line, cut to `max` characters with an ellipsis. */
export function clipText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max).trimEnd()}…` : flat;
}

const URL_HOST = /\bhttps?:\/\/(?:[^\s/?#@'"]*@)?(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)/;

/** The host a `curl`/`wget` command opens (no credentials, no port), if the command does that. */
export function webHost(command: string): string | undefined {
	if (!/\b(?:curl|wget)\b/.test(command)) return undefined;
	return URL_HOST.exec(command)?.[1]?.toLowerCase();
}

function categoryOf(name: string): Category {
	switch (name) {
		case "read":
		case "write":
		case "edit":
		case "bash":
		case "web_search":
		case "web_fetch":
		case "browser":
		case "generate_image":
		case "start_job":
		case "follow_up_job":
		case "read_job":
		case "cancel_job":
		case "routine":
		case "subagent":
		case "team_ask":
		case "remember":
		case "forget":
		case "memory_list":
		case "search_chat":
		case "team_list":
			return name;
		case "stage_template":
			return "share";
		case "ask_bot":
			return "team_ask";
		case "memory":
			return "remember"; // `makeCall` turns action "remove" into "forget"
		case "codemode":
			return "script";
		default:
			return "other";
	}
}

const EGRESS_BLOCKED = /blocked by request policy/i;

function makeCall(callId: string, name: string, args: string): Call {
	const fields = stringArgs(args);
	const category = categoryOf(name);
	const call: Call = { callId, name, args, status: "running", category };
	if (name === "memory" && pick(fields, "action") === "remove") call.category = "forget";
	if (name === "job") {
		const action = pick(fields, "action");
		if (action === "start") call.category = "start_job";
		else if (action === "follow_up") call.category = "follow_up_job";
		else if (action === "cancel") call.category = "cancel_job";
		else call.category = "read_job";
	}
	switch (call.category) {
		case "web_fetch":
			call.host = URL_HOST.exec(pick(fields, "url") ?? "")?.[1]?.toLowerCase();
			break;
		case "browser": {
			call.host = URL_HOST.exec(pick(fields, "url") ?? "")?.[1]?.toLowerCase();
			const action = pick(fields, "action");
			if (action) call.subject = action;
			break;
		}
		case "start_job": {
			const title = pick(fields, "title");
			if (title) call.subject = clipText(title, 60);
			break;
		}
		case "read":
		case "write":
		case "edit": {
			const path = pick(fields, "path", "file_path", "filePath", "file");
			if (path) {
				call.path = path;
				call.subject = basename(path);
			}
			break;
		}
		case "bash": {
			const command = pick(fields, "command", "cmd");
			if (command) {
				call.command = command;
				const host = webHost(command);
				if (host) {
					call.category = "web";
					call.host = host;
				}
			}
			break;
		}
		case "team_ask": {
			const bot = pick(fields, "bot");
			if (bot) call.subject = clipText(bot, 40);
			break;
		}
		case "remember": {
			const text = pick(fields, "text");
			if (text) call.subject = clipText(text, 60);
			break;
		}
		default:
			break;
	}
	return call;
}

function finish(
	call: Call,
	result: { ok: boolean; text: string; durationMs?: number; images?: readonly AttachmentDto[] },
): void {
	call.output = result.text;
	if (result.durationMs !== undefined) call.durationMs = result.durationMs;
	if (result.ok && result.images?.length) call.images = result.images;
	// `curl -s` of a blocked host exits 0 with the policy's 403 body: still a failed step for the reader. Only for a
	// curl/wget call — fetched page text and commands that merely print the phrase are still successful.
	const blocked = call.category === "web" && EGRESS_BLOCKED.test(result.text);
	call.status = result.ok && !blocked ? "done" : "error";
}

function makeAppCall(appCall: AppCallDto): Call {
	return {
		callId: appCall.id,
		name: "app",
		args: "",
		category: "app",
		status: appCall.status,
		appCall,
	};
}

function toolStepCalls(
	callId: string,
	name: string,
	args: string,
	result?: Extract<EntryDto, { kind: "tool" }>,
	appCalls?: readonly AppCallDto[],
): Call[] {
	const calls = appCalls?.map(makeAppCall) ?? [];
	if (calls.length && (result?.ok !== false || result.scriptFailureCovered)) return calls;
	const call = makeCall(callId, name, args);
	if (result) finish(call, result);
	return [...calls, call];
}

// ───────────────────────────── steps ─────────────────────────────

function familyOf(call: Call): Family {
	return call.category === "write" || call.category === "edit" ? "change" : call.category;
}

function plural(n: number, one: string, many: string): string {
	return n === 1 ? one : `${n} ${many}`;
}

/** File names of `calls`, unique, at most 5 then "+N more". */
function fileList(calls: readonly Call[]): string | undefined {
	const names = [...new Set(calls.flatMap((call) => (call.subject ? [call.subject] : [])))];
	if (names.length === 0) return undefined;
	const shown = names.slice(0, 5).join(", ");
	return names.length > 5 ? `${shown} +${names.length - 5} more` : shown;
}

/** How many files `calls` touch: unique paths; a call with no readable path counts as one. */
function fileCount(calls: readonly Call[]): number {
	const paths = new Set<string>();
	let unnamed = 0;
	for (const call of calls) {
		if (call.path) paths.add(call.path);
		else unnamed++;
	}
	return Math.max(1, paths.size + unnamed);
}

/** Known causes get a plain explanation (spec D). */
function explain(step: { status: StepStatus; calls: Call[] }): Explanation | undefined {
	if (step.status === "asked") {
		const decision = step.calls[0]?.appDecision;
		return { text: decision ? APP_DECISIONS[decision] : "Waiting for your answer on the card" };
	}
	if (step.status !== "error") return undefined;
	for (const call of step.calls) {
		const output = call.output ?? "";
		if ((call.category === "bash" || call.category === "web") && EGRESS_BLOCKED.test(output)) {
			const host = call.host ?? URL_HOST.exec(output)?.[1]?.toLowerCase();
			return {
				text: `This bot isn't allowed to reach ${host ?? "that site"} from commands. Add it under Websites scripts & commands may reach.`,
				action: "edit-hosts",
			};
		}
		if (call.category === "team_ask" && /\bis busy\b/i.test(output)) {
			return { text: `${call.subject ?? "That bot"} is busy right now — try again in a moment.` };
		}
	}
	return undefined;
}

/** App and script steps for a standalone code mode result in a job's transcript. */
export function codemodeResultSteps(entry: Extract<EntryDto, { kind: "tool" }>): Step[] {
	const turn = emptyTurn(String(entry.id));
	const calls = toolStepCalls(entry.callId, entry.name, "", entry, entry.calls);
	fillTurn(
		turn,
		calls.map((call) => ({ type: "call", call })),
		undefined,
		new Map(),
	);
	return turn.steps;
}

const APP_DECISIONS: Record<NonNullable<Call["appDecision"]>, string> = {
	allowed: "You approved this on the card",
	"auto-allowed": "Your rules approved this",
	denied: "You declined this on the card",
	expired: "The request expired",
	cancelled: "The request was cancelled",
};

const APP_VERBS: Record<AppCallDto["verb"], readonly [string, string, string]> = {
	read: ["looking at", "looked at", "look at"],
	create: ["creating", "created", "create"],
	update: ["updating", "updated", "update"],
	complete: ["completing", "completed", "complete"],
	delete: ["deleting", "deleted", "delete"],
	move: ["moving", "moved", "move"],
	duplicate: ["duplicating", "duplicated", "duplicate"],
	use: ["using", "used", "use"],
};

function appPhrase(
	call: AppCallDto,
	status: StepStatus,
	count = call.count ?? 1,
	decided = false,
): string {
	const [running, done, action] = APP_VERBS[call.object ? call.verb : "use"];
	const object = call.object;
	const many =
		object === "person" ? "people" : /(?:s|ch|sh|x)$/.test(object) ? `${object}es` : `${object}s`;
	const noun =
		count === 1 ? `${/^[aeiou]/i.test(object) ? "an" : "a"} ${object}` : `${count} ${many}`;
	const target = object ? `${noun} in ${call.app}` : call.app;
	if (status === "error") return `couldn't ${action} ${target}`;
	if (status === "asked") return `${decided ? "asked" : "waiting"} to ${action} ${target}`;
	return status === "running" ? `${running} ${target}…` : `${done} ${target}`;
}

function appTitle(status: StepStatus, calls: readonly Call[], first: AppCallDto): string {
	if (calls.length === 1)
		return appPhrase(first, status, undefined, calls[0]?.appDecision !== undefined);
	if (first.object && calls.every((call) => call.appCall?.object === first.object)) {
		const count = calls.reduce((total, call) => total + (call.appCall?.count ?? 1), 0);
		return appPhrase(first, status, count);
	}
	return `${status === "running" ? "looking" : "looked"} in ${first.app} ${calls.length} times${status === "running" ? "…" : ""}`;
}

/** The title row of spec C (running → done → error); `detail` is the muted names list. */
function titleOf(
	family: Family,
	status: StepStatus,
	calls: readonly Call[],
): { title: string; detail?: string } {
	const first = calls[0] as Call;
	const n = calls.length;
	const pickTitle = (running: string, done: string, error: string) => ({
		title: status === "running" ? running : status === "error" ? error : done,
	});
	switch (family) {
		case "app": {
			if (!first.appCall) return pickTitle("Working…", "Worked something out", "That didn't work");
			const title = joinPhrases([appTitle(status, calls, first.appCall)]);
			const detail = n === 1 ? first.appCall.subject : undefined;
			return { title, ...(detail ? { detail } : {}) };
		}
		case "script":
			return pickTitle("Working it out…", "Worked something out", "That didn't work");
		case "read": {
			const files = fileCount(calls);
			const names = fileList(calls);
			return {
				...pickTitle(
					`Reading ${plural(files, "a file", "files")}…`,
					`Looked at ${plural(files, "a file", "files")}`,
					"Couldn't open that file",
				),
				...(names && status !== "error" ? { detail: names } : {}),
			};
		}
		case "change": {
			const files = fileCount(calls);
			const allWrite = calls.every((call) => call.category === "write");
			const allEdit = calls.every((call) => call.category === "edit");
			const names = fileList(calls);
			const verbing = allWrite ? "Creating" : allEdit ? "Editing" : "Changing";
			const verbed = allWrite ? "Created" : allEdit ? "Edited" : "Changed";
			const one = files === 1 ? first.subject : undefined;
			return {
				...pickTitle(
					`${verbing} ${plural(files, "a file", "files")}…`,
					one ? `${verbed} ${one}` : `${verbed} ${files} files`,
					allWrite ? "Couldn't create that file" : "Couldn't make that change",
				),
				...(names && !one && status === "done" ? { detail: names } : {}),
			};
		}
		case "web_search":
			return pickTitle("Searching the web…", "Searched the web", "Couldn't search the web");
		case "generate_image": {
			const created = first.images?.length ?? 0;
			return pickTitle(
				"Creating an image…",
				created > 1 ? `Created ${created} images` : "Created an image",
				"Couldn't create that image",
			);
		}
		case "start_job":
			return pickTitle(
				first.subject ? `Starting "${first.subject}"…` : "Starting a background job…",
				"Started a background job",
				"Couldn't start that job",
			);
		case "follow_up_job":
			return pickTitle(
				"Updating a background job…",
				"Updated a background job",
				"Couldn't update that job",
			);
		case "read_job":
			return pickTitle(
				"Checking a background job…",
				"Checked a background job",
				"Couldn't check that job",
			);
		case "cancel_job":
			return pickTitle(
				"Cancelling a background job…",
				"Cancelled a background job",
				"Couldn't cancel that job",
			);
		case "routine":
			return pickTitle(
				"Setting up a routine…",
				"Updated a routine",
				"Couldn't change that routine",
			);
		case "web_fetch":
		case "web": {
			const host = first.host ?? "a site";
			return pickTitle(`Opening ${host}…`, `Opened ${host}`, `Couldn't open ${host}`);
		}
		case "browser": {
			if (first.host) {
				return pickTitle(
					`Opening ${first.host}…`,
					`Opened ${first.host}`,
					`Couldn't open ${first.host}`,
				);
			}
			switch (first.subject) {
				case "handoff":
					return pickTitle(
						"Waiting for you in Browser…",
						"Continued from Browser",
						"Cancelled Browser step",
					);
				case "fill_login":
					return pickTitle("Signing in…", "Signed in with saved login", "Couldn't sign in");
				case "upload":
					return pickTitle("Uploading a file…", "Uploaded a file", "Couldn't upload file");
				case "screenshot":
					return pickTitle("Taking a screenshot…", "Took a screenshot", "Couldn't take screenshot");
				case "close":
					return pickTitle("Closing browser…", "Closed browser", "Couldn't close browser");
				default:
					return pickTitle("Using browser…", "Used browser", "Couldn't use browser");
			}
		}
		case "bash":
			return pickTitle("Running a command…", "Ran a command", "A command didn't work");
		case "subagent":
			return pickTitle("Asking a helper…", "A helper looked into it", "The helper couldn't finish");
		case "team_ask": {
			const bot = first.subject ?? "a bot";
			return pickTitle(
				`Asking ${bot}…`,
				`Asked ${bot}`,
				/\bis busy\b/i.test(first.output ?? "")
					? `${bot} is busy right now`
					: `${bot} couldn't answer`,
			);
		}
		case "remember":
			return pickTitle(
				n === 1 ? "Saving that…" : `Saving ${n} notes…`,
				n === 1
					? first.subject
						? `Remembered: ${first.subject}`
						: "Remembered a note"
					: `Remembered ${n} notes`,
				"Couldn't save that",
			);
		case "forget":
			return pickTitle("Removing that…", "Forgot a note", "Couldn't remove that");
		case "memory_list":
			return pickTitle("Checking notes…", "Checked notes", "Couldn't check notes");
		case "search_chat":
			return pickTitle("Searching this chat…", "Searched this chat", "Couldn't search this chat");
		case "share":
			return pickTitle("Staging a template…", "Staged a template", "Couldn't stage a template");
		case "team_list":
			return pickTitle("Checking the team…", "Checked the team", "Couldn't check the team");
		default:
			return pickTitle("Working…", "Did a step", "A step didn't work");
	}
}

function makeStep(key: string, family: Family, calls: Call[]): Step {
	const status = calls.some((call) => call.status === "running")
		? "running"
		: calls.some((call) => call.status === "error")
			? "error"
			: calls.some((call) => call.status === "asked")
				? "asked"
				: "done";
	const explanation = explain({ status, calls });
	return {
		key,
		family,
		status,
		...titleOf(family, status, calls),
		...(explanation ? { explanation } : {}),
		calls,
	};
}

// ───────────────────────────── summary ─────────────────────────────

/** "a", "a and b", "a, b and c", "a, b, c and N more"; first letter capitalised. */
function joinPhrases(parts: readonly string[]): string {
	const shown = parts.slice(0, 3);
	const more = parts.length - shown.length;
	const list = more > 0 ? [...shown, `${more} more`] : shown;
	const last = list[list.length - 1] ?? "";
	const text = list.length <= 1 ? last : `${list.slice(0, -1).join(", ")} and ${last}`;
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The outcome sentence of a turn (spec G): verb phrases in order of first appearance, joined with "and", at most
 * three then "and N more". Files are counted once however often they are touched; commands count calls; a failed call
 * is not an outcome (they add "N steps didn't work"). The transcript has no thinking entries: it is never counted.
 */
export function summarize(calls: readonly Call[]): string {
	const buckets = new Map<Category, Call[]>();
	let failed = 0;
	for (const call of calls) {
		if (call.status === "asked") continue;
		if (call.status === "error") {
			failed++;
			continue;
		}
		const category = call.category === "web_fetch" ? "web" : call.category;
		const list = buckets.get(category);
		if (list) list.push(call);
		else buckets.set(category, [call]);
	}
	const parts: string[] = [];
	for (const [category, list] of buckets) {
		const n = list.length;
		switch (category) {
			case "app": {
				const apps = new Map<string, AppCallDto[]>();
				for (const { appCall } of list) {
					if (!appCall) continue;
					const seen = apps.get(appCall.server);
					if (seen) seen.push(appCall);
					else apps.set(appCall.server, [appCall]);
				}
				const singles: string[] = [];
				for (const group of apps.values()) {
					const first = group[0];
					if (!first) continue;
					if (apps.size === 1 && group.length === 1) parts.push(appPhrase(first, "done"));
					else if (group.length === 1) singles.push(first.app);
					else parts.push(`used ${first.app} ${group.length} times`);
				}
				if (singles.length > 0) parts.push(`used ${joinNames(singles)}`);
				break;
			}
			case "script":
				parts.push("worked something out");
				break;
			case "web_search":
				parts.push("searched the web");
				break;
			case "generate_image": {
				const count = list.reduce((sum, call) => sum + (call.images?.length || 1), 0);
				parts.push(`created ${plural(count, "an image", "images")}`);
				break;
			}
			case "start_job":
				parts.push(`started ${plural(n, "a background job", "background jobs")}`);
				break;
			case "follow_up_job":
				parts.push(`updated ${plural(n, "a background job", "background jobs")}`);
				break;
			case "read_job":
				parts.push("checked a background job");
				break;
			case "cancel_job":
				parts.push(`cancelled ${plural(n, "a background job", "background jobs")}`);
				break;
			case "routine":
				parts.push("updated a routine");
				break;
			case "read":
				parts.push(`looked at ${plural(fileCount(list), "a file", "files")}`);
				break;
			case "write":
				parts.push(`created ${plural(fileCount(list), "a file", "files")}`);
				break;
			case "edit":
				parts.push(`edited ${plural(fileCount(list), "a file", "files")}`);
				break;
			case "bash":
				parts.push(`ran ${plural(n, "a command", "commands")}`);
				break;
			case "web": {
				const hosts = [...new Set(list.flatMap((call) => (call.host ? [call.host] : [])))];
				const unnamed = list.filter((call) => !call.host).length;
				const count = hosts.length + unnamed;
				parts.push(count === 1 ? `opened ${hosts[0] ?? "a site"}` : `opened ${count} sites`);
				break;
			}
			case "browser": {
				const hosts = [...new Set(list.flatMap((call) => (call.host ? [call.host] : [])))];
				parts.push(hosts.length === 1 && n === 1 ? `opened ${hosts[0]}` : "used the browser");
				break;
			}
			case "subagent":
				parts.push(`asked ${plural(n, "a helper", "helpers")}`);
				break;
			case "team_ask": {
				const bots = [...new Set(list.flatMap((call) => (call.subject ? [call.subject] : [])))];
				parts.push(
					bots.length === 1 ? `asked ${bots[0]}` : `asked ${Math.max(2, bots.length)} bots`,
				);
				break;
			}
			case "remember":
				parts.push(`remembered ${plural(n, "a note", "notes")}`);
				break;
			case "forget":
				parts.push(`forgot ${plural(n, "a note", "notes")}`);
				break;
			case "memory_list":
				parts.push("checked notes");
				break;
			case "search_chat":
				parts.push("searched this chat");
				break;
			case "share":
				parts.push(`staged ${plural(n, "a template", "templates")}`);
				break;
			case "team_list":
				parts.push("checked the team");
				break;
			default:
				parts.push(`did ${plural(n, "a step", "steps")}`);
		}
	}
	const summary = joinPhrases(parts);
	const failure = `${plural(failed, "1 step", "steps")} didn't work`;
	return failed === 0 ? summary : summary ? `${summary} and ${failure}` : failure;
}

function joinNames(names: readonly string[]): string {
	const last = names.at(-1) ?? "";
	return names.length <= 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
}

// ───────────────────────────── duration ─────────────────────────────

/** "32s", "1m 5s", "2h 3m"; never "0s". */
export function formatDuration(ms: number): string {
	const total = Math.max(1, Math.round(ms / 1000));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return total % 60 === 0 ? `${minutes}m` : `${minutes}m ${total % 60}s`;
	const hours = Math.floor(minutes / 60);
	return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

// ───────────────────────────── helpers ─────────────────────────────

/** Steps follow the turn's live state until the reader chooses for that turn. */
export function stepsExpanded(
	turn: Pick<Turn, "key" | "open">,
	choices: ReadonlyMap<string, boolean>,
): boolean {
	return choices.get(turn.key) ?? turn.open;
}

/** The present-progressive line of the open turn's status row ("Looking at 3 files…"). */
export function statusLine(turn: Turn): string {
	if (turn.retrying) return tr("Having trouble — trying again…");
	if (turn.waitingApproval) return tr("Waiting for your approval…");
	const running = turn.steps.filter((step) => step.status === "running");
	return running.at(-1)?.title ?? tr("Working…");
}

/**
 * The one working line of the open turn (the transcript's status row; nothing else repeats it): a retry says so, a running
 * step names itself (`statusLine`), partial prose says "Writing…", else "Thinking…". Deliberately stable — the phrase
 * never rotates with elapsed time (owner decision 2026-11-22, assistant-style chat); the seconds beside the line carry the time.
 */
export function workingPhrase(turn: Turn | undefined): string {
	if (
		turn &&
		(turn.retrying || turn.waitingApproval || turn.steps.some((step) => step.status === "running"))
	) {
		return statusLine(turn);
	}
	if (turn?.partial) return tr("Writing…");
	return tr("Thinking…");
}

// ───────────────────────────── turns ─────────────────────────────

type Segment =
	| {
			type: "text";
			id: number;
			text: string;
			at?: number;
			reactions?: ReactionDto[];
			card?: Card;
			sources?: WebSourceDto[];
	  }
	| { type: "call"; call: Call };

function emptyTurn(key: string): Turn {
	return {
		type: "turn",
		key,
		items: [],
		steps: [],
		open: false,
		retrying: false,
		waitingApproval: false,
		summary: "",
	};
}

/** Segments → merged steps, commentary and answer. */
function fillTurn(
	turn: Turn,
	segments: readonly Segment[],
	firstAt: number | undefined,
	answeredBy: ReadonlyMap<number, string>,
): void {
	let lastCall = -1;
	segments.forEach((segment, index) => {
		if (segment.type === "call") lastCall = index;
	});
	const answers: {
		id: number;
		text: string;
		at?: number;
		reactions?: ReactionDto[];
		card?: Card;
		sources?: WebSourceDto[];
	}[] = [];
	let tail: { family: Family; calls: Call[]; key: string } | undefined;
	const flush = (): void => {
		if (!tail) return;
		const step = makeStep(tail.key, tail.family, tail.calls);
		turn.items.push({ type: "step", key: tail.key, step });
		turn.steps.push(step);
		tail = undefined;
	};
	segments.forEach((segment, index) => {
		if (segment.type === "call") {
			const call = segment.call;
			const family = familyOf(call);
			const appRead = call.appCall?.verb === "read";
			const mergeable =
				family === "read" ||
				family === "change" ||
				family === "remember" ||
				(appRead &&
					tail?.calls[0]?.appCall?.verb === "read" &&
					tail.calls[0].appCall.server === call.appCall?.server);
			// Same family, same outcome, nothing in between: one row. A failed call stays its own row.
			if (
				tail &&
				mergeable &&
				tail.family === family &&
				call.status !== "error" &&
				call.status !== "asked" &&
				tail.calls.every((other) => other.status === call.status)
			) {
				tail.calls.push(call);
			} else {
				flush();
				tail = { family, calls: [call], key: `s${turn.key}-${index}` };
			}
			return;
		}
		if (segment.text.trim() === "" && !segment.card) return;
		if (index < lastCall) {
			flush();
			turn.items.push({
				type: "commentary",
				key: `c${segment.id}-${index}`,
				entryId: segment.id,
				text: segment.text,
			});
		} else {
			answers.push({
				id: segment.id,
				text: segment.text,
				...(segment.at ? { at: segment.at } : {}),
				...(segment.reactions ? { reactions: segment.reactions } : {}),
				...(segment.card ? { card: segment.card } : {}),
				...(segment.sources?.length ? { sources: segment.sources } : {}),
			});
		}
	});
	flush();
	const last = answers.at(-1);
	if (last) {
		const sources = normalizeWebSources(answers.flatMap((answer) => answer.sources ?? []));
		turn.answer = {
			id: last.id,
			...(answers.length > 1 ? { entryIds: answers.map((answer) => answer.id) } : {}),
			text: answers
				.map((answer) => answer.text)
				.filter((text) => text.trim() !== "")
				.join("\n\n"),
			...(last.at ? { at: last.at } : {}),
			...(last.reactions ? { reactions: last.reactions } : {}),
			...(last.card ? { card: last.card } : {}),
			...(last.card && answeredBy.has(last.id) ? { answeredWith: answeredBy.get(last.id) } : {}),
			...(sources.length > 0 ? { sources } : {}),
		};
	}
	turn.summary = summarize(turn.steps.flatMap((step) => step.calls));
	const seenImages = new Set<string>();
	const generatedImages: AttachmentDto[] = [];
	for (const step of turn.steps) {
		for (const call of step.calls) {
			if (call.status === "error" || !call.images?.length) continue;
			for (const image of call.images) {
				if (seenImages.has(image.path)) continue;
				seenImages.add(image.path);
				generatedImages.push(image);
			}
		}
	}
	if (generatedImages.length > 0) turn.generatedImages = generatedImages;
	if (firstAt !== undefined) {
		turn.startedAt = firstAt;
		if (last?.at !== undefined && last.at > firstAt) turn.durationMs = last.at - firstAt;
	}
}

/** Quiet timeline line in the asking bot's chat when Stop cancelled an ask (unknown outcomes fall back safely). */
export function askCancelledNotice(bot: string, outcome: string): string {
	const name = bot.trim() || tr("the teammate");
	switch (outcome) {
		case "stopped":
		case "queued-withdrawn":
			return tr("Stopped asking {name}.", { name });
		case "already-done":
			return tr("{name} had already answered.", { name });
		case "shared-run":
			return tr("{name} kept working on another message, so its answer was not delivered.", {
				name,
			});
		default:
			return tr("{name} could not be stopped.", { name });
	}
}

/**
 * Entries (+ live state) → what the chat shows. A turn is a user or ask message and everything the bot produced until
 * the next user/ask message or reset; a reset is its own marker. While the bot is busy the last turn is `open`: its
 * calls without a result are `running`, live tool slots not yet in the transcript become running steps, and the
 * streamed text is `partial`. In finished turns a call without a result counts as done (the run was interrupted).
 */
export function buildTimeline(
	entries: readonly EntryDto[],
	live: LiveDto = IDLE_LIVE,
	botNames?: ReadonlyMap<string, string>,
): TimelineItem[] {
	const results = new Map<string, Extract<EntryDto, { kind: "tool" }>>();
	const nested = new Map<string, AppCallDto[]>();
	if (live.busy) {
		for (const appCall of live.nested ?? []) {
			const siblings = nested.get(appCall.parentCallId);
			if (siblings) siblings.push(appCall);
			else nested.set(appCall.parentCallId, [appCall]);
		}
	}
	const called = new Set<string>();
	/** Answer entry id → the first user message that answers it (a later entry annotating an earlier one). */
	const answeredBy = new Map<number, string>();
	const starts = new Set<string>();
	const finishes = new Map<string, Extract<EntryDto, { kind: "job-result" }>>();
	for (const entry of entries) {
		if (entry.kind === "job-started" && entry.jobId && (!entry.routine || entry.test))
			starts.add(entry.jobId);
		if (entry.kind === "job-result" && entry.jobId) finishes.set(entry.jobId, entry);
		if (entry.kind === "user" && entry.answers !== undefined && !answeredBy.has(entry.answers))
			answeredBy.set(entry.answers, entry.text);
		if (entry.kind === "tool") results.set(entry.callId, entry);
		else if (entry.kind === "assistant")
			for (const call of entry.toolCalls) called.add(call.callId);
	}

	const cards = foldApprovals(entries);
	const appDecisions = new Map<string, NonNullable<Call["appDecision"]>>();
	for (const card of cards.values()) {
		if (
			card.kind === "tool" &&
			card.jobId === undefined &&
			card.toolCallId &&
			card.status !== "pending"
		)
			appDecisions.set(card.toolCallId, card.status);
	}
	const askedAppCallIds = new Set<string>();
	for (const result of results.values()) {
		for (const appCall of result.calls ?? []) {
			if (appCall.status === "asked") askedAppCallIds.add(appCall.id);
		}
	}
	for (const list of nested.values()) {
		for (const appCall of list) {
			if (appCall.status === "asked") askedAppCallIds.add(appCall.id);
		}
	}
	const absorbedCards = new Set<string>();
	for (const card of cards.values()) {
		if (
			card.kind === "tool" &&
			card.jobId === undefined &&
			card.toolCallId &&
			card.status !== "pending" &&
			askedAppCallIds.has(card.toolCallId)
		) {
			absorbedCards.add(cardKey(card));
		}
	}
	const shownCards = new Set<string>();
	const timeline: TimelineItem[] = [];
	let turn: Turn | undefined;
	let segments: Segment[] = [];
	let firstAt: number | undefined;
	let modelError: string | undefined;
	/** The owner's Stop ended the turn being built (a `stopped` marker sits in it): its "Stopped." line stays for good. */
	let stopped = false;
	/** Lines of the app that arrived while a turn was open: shown after it, so they never split it. */
	const notices: TimelineItem[] = [];
	/**
	 * The open turn is a user or ask message a steer put INTO a scheduled routine run (a steer lands between the run's
	 * tool rounds: pi-durable dist/harness/inbox.d.ts:49-52 `applyBoundary` at `postTools`): the run's answer is the
	 * answer of the whole run, so a "nothing new" answer is hidden there too.
	 */
	let joinedRun = false;

	const close = (open: boolean): void => {
		if (!turn) return;
		if (!open) {
			for (const segment of segments) {
				if (segment.type === "call" && segment.call.status === "running")
					segment.call.status = "done";
			}
		}
		fillTurn(turn, segments, firstAt, answeredBy);
		turn.open = open;
		// A stopped turn keeps its line under whatever it holds (a cut-off answer too); an unanswered turn whose model
		// call failed says so. `live.failure` below is only for the newest turn, and the server drops it when the next
		// run starts: the marker is what makes "Stopped." stay across later messages and after a reload.
		if (stopped) turn.failure = { reason: "aborted" };
		else if (!open && !turn.answer && modelError !== undefined) {
			turn.failure = { reason: "error", detail: modelError };
		}
		// A SCHEDULED routine run that found nothing new leaves no trace: its prompt and its "nothing new" answer are
		// hidden. A test run is never hidden (its answer is why the user clicked), and a steered-in user turn only
		// loses the sentinel, never the user's own message.
		const scheduled = turn.prompt?.kind === "routine" && turn.prompt.test !== true;
		const quiet = turn.answer !== undefined && isQuietAnswer(turn.answer.text);
		// (Still running: keep the turn so the "Working" state has something to show, but never the sentinel.)
		if (quiet && (joinedRun || (scheduled && open))) turn.answer = undefined;
		if (!(scheduled && quiet && !open)) timeline.push(turn);
		timeline.push(...notices.splice(0));
		turn = undefined;
		segments = [];
		firstAt = undefined;
		modelError = undefined;
		stopped = false;
		joinedRun = false;
	};
	const current = (id: number): Turn => {
		turn ??= emptyTurn(String(id));
		return turn;
	};
	const stamp = (at: number | undefined): void => {
		if (at !== undefined && firstAt === undefined) firstAt = at;
	};
	const addCall = (callId: string, name: string, args: string): void => {
		const result = results.get(callId);
		const appCalls = name === "codemode" ? (result ? result.calls : nested.get(callId)) : undefined;
		nested.delete(callId);
		for (const call of toolStepCalls(callId, name, args, result, appCalls)) {
			if (call.status === "asked") {
				const decision = appDecisions.get(call.callId);
				if (decision) call.appDecision = decision;
			}
			segments.push({ type: "call", call });
		}
	};

	for (const entry of entries) {
		switch (entry.kind) {
			case "job-started": {
				const finish = finishes.get(entry.jobId);
				if ((entry.routine && !entry.test) || finish?.quiet) break;
				const item: JobTimelineItem = {
					type: "job",
					key: `job-${entry.id}`,
					entry: entry.id,
					jobId: entry.jobId,
					title: entry.title,
					status: finish?.status ?? "queued",
					summary: finish?.summary ?? "",
				};
				if (turn) notices.push(item);
				else timeline.push(item);
				break;
			}
			case "routine-suggestion": {
				const item: TimelineItem = {
					type: "routine-suggestion",
					key: `rs${entry.id}`,
					suggestion: entry,
					opened: answeredBy.has(entry.id),
				};
				if (turn) notices.push(item);
				else timeline.push(item);
				break;
			}
			case "routine-missed": {
				const item: TimelineItem = {
					type: "routine-missed",
					key: `rm${entry.id}`,
					routineId: entry.routineId,
					name: entry.name,
					at: entry.at,
					timezone: entry.timezone,
					pending: entry.pending,
				};
				if (turn) notices.push(item);
				else timeline.push(item);
				break;
			}
			case "job-result": {
				if (entry.quiet || (entry.jobId && starts.has(entry.jobId))) break;
				const result: JobTimelineItem = {
					type: "job",
					key: `job-${entry.id}`,
					entry: entry.id,
					jobId: entry.jobId,
					title: entry.title,
					status: entry.status,
					summary: entry.summary,
				};
				if (turn) notices.push(result);
				else timeline.push(result);
				break;
			}
			case "reset":
				close(false);
				timeline.push({ type: "reset", key: `r${entry.id}` });
				break;
			case "routine": {
				close(false);
				current(entry.id).prompt = {
					id: entry.id,
					kind: "routine",
					text: "",
					name: entry.name,
					routineId: entry.routineId,
					test: entry.test,
					...(entry.at ? { at: entry.at } : {}),
				};
				stamp(entry.at);
				break;
			}
			case "spend-limit": {
				const card: TimelineItem = {
					type: "spend-limit",
					key: `s${entry.id}`,
					limitUsd: entry.limitUsd,
					resetsOn: entry.resetsOn,
				};
				// Written while the stopped run ends: after its turn, never splitting it (as the paused notice).
				if (turn) notices.push(card);
				else timeline.push(card);
				break;
			}
			case "spend-limit-warning": {
				const notice: TimelineItem = {
					type: "notice",
					key: `mw${entry.id}`,
					text: monthlyWarningNotice(entry.limitUsd, entry.spent, entry.resetsOn),
				};
				if (turn) notices.push(notice);
				else timeline.push(notice);
				break;
			}
			case "weekly-limit": {
				const card: TimelineItem = {
					type: "weekly-limit",
					key: `wl${entry.id}`,
					bot: entry.bot,
					botName: botNames?.get(entry.bot) ?? entry.botName,
					limitUsd: entry.limitUsd,
					resetsOn: entry.resetsOn,
				};
				if (turn) notices.push(card);
				else timeline.push(card);
				break;
			}
			case "weekly-limit-warning": {
				const botName = botNames?.get(entry.bot) ?? entry.botName;
				const notice: TimelineItem = {
					type: "notice",
					key: `ww${entry.id}`,
					text: weeklyWarningNotice(botName, entry.limitUsd, entry.spent, entry.resetsOn),
				};
				if (turn) notices.push(notice);
				else timeline.push(notice);
				break;
			}
			case "routine-paused": {
				const notice: TimelineItem = {
					type: "notice",
					key: `n${entry.id}`,
					text: pausedNotice(entry.name, entry.failures),
				};
				// Not a boundary: it is written when a run is recorded, possibly in the middle of a user's turn.
				if (turn) notices.push(notice);
				else timeline.push(notice);
				break;
			}
			case "stopped": {
				// The marker the server wrote as the owner's Stop ended the run (core stopped.ts), right after the run's last
				// entry: it belongs to the turn still being built. A window that starts mid-turn has nothing to hang it on.
				if (turn) stopped = true;
				break;
			}
			case "ask-cancelled": {
				const botName = botNames?.get(entry.from) ?? entry.from;
				const notice: TimelineItem = {
					type: "notice",
					key: `ac${entry.id}`,
					text: askCancelledNotice(botName, entry.outcome),
				};
				if (turn) notices.push(notice);
				else timeline.push(notice);
				break;
			}
			case "approval": {
				// One card once, at its own entry; updates (and replays) only change its status.
				// Resolved tool approvals already attached to an asked step stay inside the turn.
				const card = cards.get(cardKey(entry.approval));
				const key = card ? cardKey(card) : undefined;
				if (!card || !key || shownCards.has(key) || absorbedCards.has(key)) break;
				shownCards.add(key);
				const item: TimelineItem = {
					type: "approval",
					key: `a${cardKey(card)}`,
					approval: card,
				};
				// Raised in the middle of a turn: after it, never splitting it (as the paused notice).
				if (turn) notices.push(item);
				else timeline.push(item);
				break;
			}
			case "job-wake":
			case "user":
			case "ask":
			case "ask-reply": {
				const before = timeline.length;
				const interrupted = turn?.prompt?.kind === "routine" && turn.prompt.test !== true;
				close(false);
				// A steer that landed in the middle of a scheduled routine run: the routine turn ended without its
				// answer, which comes after the user's message. No bare provenance line, and no raw sentinel later.
				const cut = interrupted ? timeline[before] : undefined;
				if (cut?.type === "turn" && !cut.answer) {
					if (cut.items.length === 0 && !cut.failure) timeline.splice(before, 1);
					joinedRun = true;
				}
				current(entry.id).prompt = {
					id: entry.id,
					kind: entry.kind,
					text: entry.text,
					...(entry.kind === "ask" || entry.kind === "ask-reply" ? { from: entry.from } : {}),
					...(entry.kind === "ask-reply" && entry.askId !== undefined
						? { askId: entry.askId }
						: {}),
					...(entry.at ? { at: entry.at } : {}),
					...((entry.kind === "user" || entry.kind === "ask") && entry.reactions
						? { reactions: entry.reactions }
						: {}),
					...(entry.kind === "user" && entry.attachments?.length
						? { attachments: entry.attachments }
						: {}),
					...(entry.kind === "user" && entry.forwarded ? { forwarded: entry.forwarded } : {}),
					...(entry.kind === "user" && entry.reviewSuggestion !== undefined
						? { reviewSuggestion: entry.reviewSuggestion }
						: {}),
				};
				stamp(entry.at);
				break;
			}
			case "assistant": {
				current(entry.id);
				stamp(entry.at);
				if (entry.text.trim() !== "" || entry.card) {
					segments.push({
						type: "text",
						id: entry.id,
						text: entry.text,
						...(entry.at ? { at: entry.at } : {}),
						...(entry.reactions ? { reactions: entry.reactions } : {}),
						...(entry.card ? { card: entry.card } : {}),
						...(entry.sources?.length ? { sources: entry.sources } : {}),
					});
				}
				for (const call of entry.toolCalls) {
					addCall(call.callId, call.name, call.args);
				}
				modelError = entry.error;
				break;
			}
			case "tool":
				// A result whose call is not in the loaded history (an older page is missing): its own step.
				if (!called.has(entry.callId)) {
					current(entry.id);
					addCall(entry.callId, entry.name, "");
				}
				break;
		}
	}

	if (!live.busy) {
		close(false);
		// A run that ended without an answer says why (shown only for the newest turn).
		const last = timeline.findLast(
			(item) => item.type !== "job" && item.type !== "routine-missed" && item.type !== "notice",
		);
		if (live.failure && last?.type === "turn" && !last.answer && !last.failure) {
			last.failure = {
				reason: live.failure.reason,
				...(live.failure.detail ? { detail: live.failure.detail } : {}),
			};
		}
		return timeline;
	}

	// Busy: the last turn is the running one (a synthetic one when its first entry has not arrived yet).
	if (!turn) turn = emptyTurn("live");
	turn.waitingApproval = notices.some(
		(item) =>
			item.type === "approval" &&
			item.approval.status === "pending" &&
			item.approval.jobId === undefined,
	);
	for (const slot of live.tools) {
		if (called.has(slot.callId) || results.has(slot.callId)) continue;
		addCall(slot.callId, slot.name, slot.args);
	}
	for (const parentCallId of nested.keys()) addCall(parentCallId, "codemode", "");
	const holdsQuiet = joinedRun || (turn.prompt?.kind === "routine" && turn.prompt.test !== true);
	close(true);
	const running = timeline.findLast((item) => item.type === "turn");
	if (running?.type === "turn" && running.open) {
		// A scheduled routine run may still answer "nothing new": hold its text back while it could become that.
		if (live.partial && !(holdsQuiet && mayBecomeQuiet(live.partial)))
			running.partial = live.partial;
		running.retrying = live.retry !== undefined;
	}
	return timeline;
}
