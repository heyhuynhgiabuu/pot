// Server stderr log for failed bot turns: one line per failure, never repeated and never for user aborts.

import type {
	CommitObservation,
	ConversationId,
	Harness,
	LiveState,
	TaskId,
} from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";
import { looksLikeSecret } from "./secret-guard.ts";

const MAX_DETAIL_CHARS = 500;
const MAX_LOGGED_CONVERSATIONS = 1000;
const IGNORED_REASONS = new Set(["aborted", "reset", "nothing_to_answer"]);
const OAUTH_TOKEN_FIELDS =
	/(?:\\?["'])?\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|code[_-]?verifier|authorization[_-]?code|device[_-]?code|device[_-]?auth[_-]?id)(?:\\?["'])?\s*[:=]/i;
const URL_SECRET_PARAM =
	/([?&#](?:code|authorization_code|device_code|access_token|refresh_token|id_token|client_secret|code_verifier|api[_-]?key|token|key)=)[^&#\s"'<>]+/gi;
const AUTH_SCHEME_TOKEN = /\b(bearer|basic)(?:\s+|%20)[A-Za-z0-9._~+/=-]+/gi;
const SECRET_FIELD =
	/((?:\\?["'])?\b(?:(?:oauth|session|bearer|auth|access|refresh|id)[_-]?token|(?:client|app|oauth|api)[_-]?secret|[a-z0-9_-]*api[_-]?key|secret|password|token)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)[^\s"'\\,}]+/gi;
const PROVIDER_REQUEST_ID = /\b(?:req|resp|batch|trace)_[A-Za-z0-9]{16,}\b/g;

function sanitizeDetail(single: string): string {
	if (OAUTH_TOKEN_FIELDS.test(single)) return "[redacted auth/OAuth error detail]";
	const scrubbed = single
		.replace(URL_SECRET_PARAM, "$1[redacted]")
		.replace(AUTH_SCHEME_TOKEN, "$1 [redacted]")
		.replace(SECRET_FIELD, "$1[redacted]");
	if (looksLikeSecret(scrubbed.replace(PROVIDER_REQUEST_ID, "")) !== undefined) {
		return "[redacted secret error detail]";
	}
	return scrubbed;
}

/** Single-line, redacted, length-clipped error detail safe for server stderr logs. */
export function sanitizeErrorDetail(detail: string | undefined): string {
	if (!detail) return "";
	const single = sanitizeDetail(detail.replace(/\s+/g, " ").trim());
	if (single.length <= MAX_DETAIL_CHARS) return single;
	return `${single.slice(0, MAX_DETAIL_CHARS - 3)}...`;
}

/** Format one stderr line for a failed turn: `pi-bot: <slug>: turn failed: <reason>: <clipped detail>`. */
export function formatTurnFailure(slug: string, reason: string, detail?: string): string {
	const clipped = sanitizeErrorDetail(detail);
	return clipped
		? `pi-bot: ${slug}: turn failed: ${reason}: ${clipped}`
		: `pi-bot: ${slug}: turn failed: ${reason}`;
}

/** Watch commits on `harness` and emit one log line per failed turn (never on user aborts). */
export function watchTurnFailures(
	harness: Harness,
	log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): { close(): Promise<void> } {
	const loggedTasks = new Map<ConversationId, TaskId>();
	const pending = new Set<Promise<void>>();

	const emit = (conversationId: ConversationId, reason: string, detail?: string): void => {
		const task = (async () => {
			await Promise.resolve();
			const bot = await botForConversation(harness, conversationId);
			const slug = bot?.slug || `conversation-${conversationId}`;
			log(formatTurnFailure(slug, reason, detail));
		})()
			.catch(() => {})
			.finally(() => {
				pending.delete(task);
			});
		pending.add(task);
	};

	const rememberTask = (conversationId: ConversationId, taskId: TaskId): void => {
		if (!loggedTasks.has(conversationId) && loggedTasks.size >= MAX_LOGGED_CONVERSATIONS) {
			const oldest = loggedTasks.keys().next().value;
			if (oldest !== undefined) loggedTasks.delete(oldest);
		}
		loggedTasks.delete(conversationId);
		loggedTasks.set(conversationId, taskId);
	};

	const observation: CommitObservation = harness.observeCommits({
		advance: (publication) => {
			for (const change of publication.changes) {
				if (change.type !== "document" || change.kind !== "change") continue;
				if (change.record.kind !== "pi.live" || change.conversationId === undefined) continue;
				const live = change.value as LiveState | undefined;
				const failure = live?.runFailure;
				if (!failure || IGNORED_REASONS.has(failure.reason)) continue;
				if (loggedTasks.get(change.conversationId) === failure.taskId) continue;
				rememberTask(change.conversationId, failure.taskId);
				emit(change.conversationId, failure.reason, failure.detail);
			}
		},
		end: () => {},
	});

	return {
		close: async () => {
			observation.detach();
			await Promise.allSettled(pending);
		},
	};
}
