// Jobs S5 receipts from executed tool events, structured approval records, and provider-reported usage.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	Harness,
	ToolExecutionApi,
	ToolRegistration,
} from "@earendil-works/pi-durable";
import { AssistantEntry, defineDoc } from "@earendil-works/pi-durable";
import { type ApprovalKind, type ApprovalStatus, listApprovals } from "./approval-store.ts";
import { type Job, JobMetaDoc } from "./job-store.ts";
import { looksLikeSecret } from "./secret-guard.ts";

type Command = { name: "bash" | "write" | "edit"; preview: string };
type Activity = { command: Command & { format?: "hostname-only" } } | { hosts: string[] };
type Run = Pick<Job, "conversation" | "startedAt" | "endedAt" | "review">;
type Cost = { costUsd: number; costKnown: boolean };

/** Display-only activity in a job's child. Task keys make writes idempotent on replay. */
const RunActivityDoc = defineDoc<{ events: Record<string, Activity>; auxiliary?: Cost }>({
	kind: "pibot.run-activity",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ events: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** Server-assembled activity and the optional plain-text self-check of a routine. */
export type RunReceipt = {
	commands: Command[];
	approvals: {
		id: string;
		kind: ApprovalKind;
		askedAt: number;
		status: ApprovalStatus;
		decidedAt: number;
	}[];
	web: { host: string; count: number }[];
	durationMs: number;
	costUsd: number;
	costKnown: boolean;
	review?: string;
};

const ctx = BACKGROUND_CONTEXT;
const REDACTED = "[redacted]";
// Adjacent quoted, escaped and bare characters can belong to the same shell word.
const QUOTED = /\$'(?:\\.|[^'\\])*'?|"(?:\\.|[^"\\])*"?|'[^']*'?/u.source;
const SHELL_VALUE = String.raw`(?:${QUOTED}|\\.|[^\s"'\\;|&<>])+`;
const HIDDEN = "[details hidden]";
const ELLIPSIS = "…";
const PREVIEW_LIMIT = 100;
const HOST_LIMIT = 3;
const HOSTNAME = /^(?:[a-z\d_.-]+|\[[\da-f:.]+\])$/u;
const HOSTNAME_PREFIX = /^(?:[a-z\d_.-]+|\[[\da-f:.]*\]?),?$/u;
const CLIENT_SUMMARY = /^(curl(?:, wget)?|wget) → (.+)$/u;
const HTTP_URL = /(\bhttps?:\/\/([^/\s"'`<>?#]+))(?:[/?#][^\s"'`<>]*)?/giu;
// URL queries can contain ampersands and semicolons, including in here-documents.
const QUERY_WORD = new RegExp(String.raw`(?:${QUOTED}|\\.|[^\s"'\\<>])+`, "gu");
const FULLY_QUOTED = /^(?:\$'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|'[^']*')$/u;
const SECRET_NAME = /key|token|secret|pass|sig|auth|cred|^--(?:proxy-)?user$/iu;
const ASSIGNMENT_NAME = /(?<![\w-])([\w-]+)=/gu;
const ASSIGNMENT = new RegExp(`${ASSIGNMENT_NAME.source}(${SHELL_VALUE})`, "gu");

function normalizeCommand(value: string, bash: boolean): string {
	return value
		.replace(/\\\r?\n/gu, "")
		.replace(/\r\n|[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
			bash && (char.startsWith("\r") || char === "\n") ? "\n" : " ",
		)
		.trim();
}

/** Scrub query strings, secret assignments and secret-looking text from a command or path without clipping. */
export function scrubCommand(value: string, bash: boolean): string {
	const clean = normalizeCommand(value, bash);
	const scrubbed = clean
		.replace(QUERY_WORD, (word) => {
			const query = word.indexOf("?");
			if (query < 0) return word;
			const separator = bash && word.endsWith(";") ? ";" : "";
			const argument = separator ? word.slice(0, -1) : word;
			const closing = FULLY_QUOTED.test(argument) ? argument.slice(-1) : "";
			return `${word.slice(0, query + 1)}${REDACTED}${closing}${separator}`;
		})
		.replace(ASSIGNMENT, redactAssignment);
	return looksLikeSecret(scrubbed) || (scrubbed === clean && looksLikeSecret(value))
		? REDACTED
		: scrubbed;
}

/** Build a redacted display preview or reapply the same rules to a stored preview. */
export function commandPreview(
	value: string,
	name: Command["name"],
	source: "command" | "preview" = "command",
): string {
	const bash = name === "bash";
	const clipped = value.endsWith(ELLIPSIS);
	const raw = clipped ? value.slice(0, -1) : value;
	if (bash) {
		const clean = normalizeCommand(raw, true);
		const storedSummary = source === "preview" ? storedClientSummary(clean, clipped) : undefined;
		if (storedSummary) return clipPreview(storedSummary, clipped);
		const summary = clientPreview(value, clean);
		if (summary) return clipPreview(summary);
	}
	const safe = scrubCommand(raw, bash);
	// Keep command boundaries when the stored preview is redacted again on read.
	const preview = bash
		? safe
				.split(/\n+/u)
				.map((line) => line.trim())
				.filter(Boolean)
				.join("\n")
				.replace(/;?\n/gu, "; ")
		: safe;
	return preview === REDACTED ? preview : clipPreview(preview, clipped);
}

/** Record just the executed command or file target, with redaction before shortening. */
export function withCommandReceipt<T extends ToolRegistration>(tool: T): T {
	const name = tool.name;
	if (name !== "bash" && name !== "write" && name !== "edit") return tool;
	return {
		...tool,
		execute: async (args, api, context) => {
			try {
				return await tool.execute(args, api, context);
			} finally {
				const fields = args as Record<string, unknown>;
				const value = name === "bash" ? fields.command : fields.path;
				if (typeof value === "string") {
					await recordActivity(api, {
						command: { name, preview: commandPreview(value, name), format: "hostname-only" },
					});
				}
			}
		},
	};
}

/** Record hostnames reached by the server's web fetch, including redirect responses. */
export async function recordRunFetch(api: ToolExecutionApi, hosts: string[]): Promise<void> {
	if (hosts.length) await recordActivity(api, { hosts });
}

/** Record usage that has no assistant entry, such as the permission judge's provider calls. */
export async function recordRunAuxiliaryCost(
	harness: Harness,
	conversation: ConversationId,
	costUsd: number,
): Promise<void> {
	if (!(await harness.snapshot(JobMetaDoc, conversation, ctx))?.jobId) return;
	await harness.commit(async (tx) => {
		const doc = await tx.doc(RunActivityDoc, conversation);
		doc.auxiliary ??= { costUsd: 0, costKnown: true };
		doc.auxiliary.costUsd += costUsd;
		if (costUsd === 0) doc.auxiliary.costKnown = false;
	}, ctx);
}

/** Build a run receipt from server-written records in the attributed child conversation. */
export async function readRunReceipt(harness: Harness, run: Run, now: number): Promise<RunReceipt> {
	const out: RunReceipt = {
		...(run.review ? { review: run.review } : {}),
		commands: [],
		approvals: [],
		web: [],
		durationMs: run.startedAt ? Math.max(0, (run.endedAt || now) - run.startedAt) : 0,
		costUsd: 0,
		costKnown: true,
	};
	if (!run.conversation) return out;
	const id = run.conversation as ConversationId;
	const [activity, approvals, child] = await Promise.all([
		harness.snapshot(RunActivityDoc, id, ctx),
		listApprovals(harness, id),
		harness.conversation(id, ctx),
	]);
	out.costUsd = activity?.auxiliary?.costUsd ?? 0;
	out.costKnown = activity?.auxiliary?.costKnown ?? true;
	const hosts = new Map<string, number>();
	for (const event of Object.values(activity?.events ?? {})) {
		if ("command" in event) {
			const { name, preview, format } = event.command;
			// A legacy preview could contain raw text that happens to look like a hostname summary.
			const source = format === "hostname-only" ? "preview" : "command";
			out.commands.push({ name, preview: commandPreview(preview, name, source) });
		} else for (const host of event.hosts) hosts.set(host, (hosts.get(host) ?? 0) + 1);
	}
	out.web = [...hosts].map(([host, count]) => ({ host, count }));
	out.approvals = approvals.map(({ id, kind, at, status, decidedAt }) => ({
		id,
		kind,
		askedAt: at,
		status,
		decidedAt,
	}));
	if (child) {
		let cursor: Cursor | undefined;
		do {
			const page = await child.entries({}, 100, cursor, ctx);
			for (const entry of page.items) {
				if (!AssistantEntry.is(entry)) continue;
				const message = entry.model?.[0];
				if (message?.role !== "assistant") continue;
				const usage = message.usage;
				const cost = usage?.cost?.total;
				if (Number.isFinite(cost)) out.costUsd += cost;
				if (usage && !cost && (usage.input || usage.output || usage.cacheRead || usage.cacheWrite))
					out.costKnown = false;
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
	return out;
}

function clipPreview(preview: string, alreadyClipped = false): string {
	const chars = Array.from(preview);
	if (!alreadyClipped && chars.length <= PREVIEW_LIMIT) return preview;
	return `${chars
		.slice(0, PREVIEW_LIMIT - 1)
		.join("")
		.trimEnd()}${ELLIPSIS}`;
}

function storedClientSummary(preview: string, clipped: boolean): string | undefined {
	// Only server-written summaries can contain hosts without URL schemes.
	const hosts = CLIENT_SUMMARY.exec(preview)?.[2]?.split(", ");
	if (!hosts || hosts.length > HOST_LIMIT) return undefined;
	// The clipping boundary can fall inside the last host or its following comma.
	if (clipped && !HOSTNAME_PREFIX.test(hosts.pop() ?? "")) return undefined;
	if (
		new Set(hosts).size === hosts.length &&
		hosts.every((host) => validHostname(host) && URL.parse(`https://${host}`)?.hostname === host)
	)
		return preview;
}

function clientPreview(command: string, clean: string): string | undefined {
	const lower = clean.toLowerCase();
	const clients = ["curl", "wget"].filter((client) => lower.includes(client));
	if (clients.length === 0) return undefined;
	const hosts = new Set<string>();
	for (const match of command.matchAll(HTTP_URL)) {
		const [, prefix, authority] = match;
		if (prefix === undefined || authority === undefined) continue;
		const end = match.index + prefix.length;
		const literal = authority.split(/[;|&()]/u, 1)[0] ?? "";
		// Quoted URL userinfo can contain shell delimiters followed by more authority text.
		if (authority.includes("\\") || /^["'`<>][^\s]/u.test(command.slice(end, end + 2))) continue;
		// An operator can be part of URL userinfo. Don't report the text before it as a host.
		if (authority.includes("@", literal.length)) continue;
		const host = URL.parse(`https://${literal}`)?.hostname;
		if (host && validHostname(host)) hosts.add(host);
		if (hosts.size === HOST_LIMIT) break;
	}
	return clients.join(", ") + (hosts.size ? ` → ${[...hosts].join(", ")}` : ` ${HIDDEN}`);
}

function validHostname(host: string): boolean {
	return host.length <= 254 && HOSTNAME.test(host);
}

function redactAssignment(match: string, name: string, value: string): string {
	if (SECRET_NAME.test(name)) return `${name}=${REDACTED}`;
	// An option or benign assignment can wrap a named value, as in --data=api_key=…
	for (const nested of value.matchAll(ASSIGNMENT_NAME)) {
		const nestedName = nested[1];
		if (nestedName !== undefined && SECRET_NAME.test(nestedName))
			return `${name}=${value.slice(0, nested.index)}${nested[0]}${REDACTED}`;
	}
	return match;
}

async function recordActivity(api: ToolExecutionApi, event: Activity): Promise<void> {
	if (!(await api.snapshot(JobMetaDoc, api.conversationId, ctx))?.jobId) return;
	await api.commit(async (tx) => {
		const doc = await tx.doc(RunActivityDoc, api.conversationId);
		doc.events[String(api.taskId)] ??= event;
	}, ctx);
}
