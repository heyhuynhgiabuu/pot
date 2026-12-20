// The words of Settings › Permissions (docs/settings-design.md, M3b): what a card's status is called, the one line that
// names a request, and when it happened. Pure functions, so the page's tests do not need a browser.
// (The card in the thread has its own words: approvals.ts.)
import type { ApprovalInfo, ApprovalMode, ComputerRule } from "./api.ts";
import { dateLocale, tr } from "./i18n.ts";

/** Grok's approval choices, with fixed rules rather than an AI reviewer. */
export const APPROVAL_CHOICES: ReadonlyArray<{ value: ApprovalMode; label: string }> = [
	{ value: "ask", label: "Ask every time" },
	{ value: "auto", label: "Auto-review" },
	{ value: "allow-all", label: "Allow everything" },
];

/** Computer choices apply to commands and file changes, never reading files. */
export const COMPUTER_CHOICES: ReadonlyArray<{ value: ComputerRule; label: string }> = [
	{ value: "allow", label: "Always allow" },
	{ value: "ask", label: "Ask every time" },
	{ value: "never", label: "Never allow" },
];

/** Exact scopes of the three owner-wide modes, in plain words. */
export const APPROVAL_DESCRIPTIONS: Record<ApprovalMode, string> = {
	ask: "Ask every time: website sends, enabled app tools, and commands or file changes need your OK. App tools set to Blocked and Computer set to Never allow stay blocked; reading files never asks.",
	auto: "Auto-review: website sends and app tools set to Needs approval need your OK. App tools set to Always allow run. App tools set to Auto-review run only when one of your Allow without asking rules matches (checked by your default model; otherwise it asks). Computer follows its own rule: Always allow runs, Ask every time asks, Never allow blocks.",
	"allow-all":
		"Allow everything: enabled app tools set to Always allow run; Computer runs without a card unless set to Never allow. It still asks before sending data out, using a login the first time, saving skills, and app tools set to Needs approval. App tools set to Needs approval act on your accounts, for example email or payments. App tools set to Auto-review run only when one of your Allow without asking rules matches. Opening a web address the bot found in untrusted text still asks. App tools set to Blocked stay blocked.",
};

/** The interaction of the global approval mode with the Computer rule. */
export const COMPUTER_INTERPLAY =
	"With Approvals on Auto-review, this setting decides. On Ask every time, a bot asks even when this is Always allow. On Allow everything, a bot runs even when this is Ask every time. Never allow always blocks. Reading files never asks.";

/** The rule, in the order the page says it (each line is one sentence; "Allow once" is the card's own button). */
export const PERMISSION_RULES: readonly string[] = [
	"In every approvals mode, a bot asks you before it sends your data to a website: any request that is not a plain read.",
	"Reading a web address from you or a web search does not ask. Opening an address found in untrusted text still asks in every mode.",
	"For website sends, app tools, commands and file changes, each answer counts for that one request. Allow once does not allow the next one.",
	"Global Approvals mode is a fixed rule. Your rules are checked by your default model; if the check fails, it asks first. App tools set to Auto-review also use your default model and run only when an Allow without asking rule matches and safety checks pass. Always ask rules take priority. First use of a saved login and saving a skill still ask in every mode; allowing a login remembers that choice for that bot and login.",
	"Safety checks always apply, whatever you answer.",
];

/** Shown between Approvals and the rule lists when Allow everything is selected. */
export const ALLOW_ALL_RULES_NOTICE =
	"Always ask rules still apply. Allow without asking rules only apply to app tools set to Auto-review.";

/** What the empty states say. */
export const NO_REQUESTS = "No requests yet.";

const STATUS_WORDS: Record<ApprovalInfo["status"], string> = {
	pending: "Waiting",
	allowed: "Allowed once",
	"auto-allowed": "Auto-allowed",
	denied: "Denied",
	expired: "Expired",
	cancelled: "Cancelled",
};

/** A status in words (a status this client does not know is shown as the server wrote it). */
export function statusWords(status: ApprovalInfo["status"]): string {
	const raw = STATUS_WORDS[status];
	return raw ? tr(raw) : status;
}

/** Status text shown in the History list, including the matched rule for auto-reviewed calls. */
export function historyStatusWords(
	card: Pick<ApprovalInfo, "status" | "decidedBy" | "rule"> &
		Partial<Pick<ApprovalInfo, "kind" | "host" | "grantScope">>,
): string {
	if (card.status === "auto-allowed" || card.decidedBy === "auto-review") {
		return card.rule?.kind === "matched"
			? tr("Auto-allowed by rule: {rule}", { rule: card.rule.text })
			: tr("Auto-allowed");
	}
	if (card.status === "allowed" && card.kind === "web" && card.grantScope === "chat" && card.host) {
		return tr("Allowed {host} in this chat", { host: card.host });
	}
	return statusWords(card.status);
}

function joinHostPath(host: string, pathPreview: string): string {
	const cleanHost = host.endsWith("/") && pathPreview.startsWith("/") ? host.slice(0, -1) : host;
	return `${cleanHost}${pathPreview}`;
}

/** One-line summary of what the approval request asked to run, send, open, or configure. */
export function requestLine(
	card: Pick<ApprovalInfo, "method" | "host" | "pathPreview"> & Partial<Pick<ApprovalInfo, "kind">>,
): string {
	const { kind, method, host, pathPreview } = card;
	if (kind === "computer") return pathPreview ? `${method}: ${pathPreview}` : method;
	if (kind === "tool")
		return pathPreview ? `${host}: ${method} ${pathPreview}` : `${host}: ${method}`;
	if (kind === "web") {
		if (!pathPreview) return `${method} ${host}`.trimEnd();
		if (pathPreview.startsWith("/") || pathPreview.startsWith("?")) {
			return `${method} ${joinHostPath(host, pathPreview)}`;
		}
		return `${method} ${pathPreview}`;
	}
	if (kind === "login") return `${method} ${pathPreview || host}`.trimEnd();
	if (kind === "skill" || kind === "bot" || kind === "app" || kind === "memory") {
		const target = host ? `${host}: ${method}` : method;
		return pathPreview ? `${target} — ${pathPreview}` : target;
	}
	if (/^https?:\/\//i.test(pathPreview)) return `${method} ${pathPreview}`;
	if (
		host &&
		!pathPreview.startsWith("/") &&
		(pathPreview === host ||
			pathPreview.startsWith(`${host}/`) ||
			pathPreview.startsWith(`${host}?`) ||
			pathPreview.startsWith(`${host}:`))
	) {
		return `${method} ${pathPreview}`;
	}
	return `${method} ${joinHostPath(host, pathPreview)}`.trimEnd();
}

/** When a card was answered, else raised. */
export function cardTime(card: Pick<ApprovalInfo, "decidedAt" | "createdAt">): number {
	return card.decidedAt ?? card.createdAt;
}

/** "Just now", "12 min ago", "3 h ago", else the local date ("Nov 3, 2026"). */
export function whenWords(at: number, now: number): string {
	const ms = now - at;
	if (!Number.isFinite(ms) || ms < 60_000) return tr("Just now");
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 60) return tr("{n} min ago", { n: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return tr("{n} h ago", { n: hours });
	return new Date(at).toLocaleDateString(dateLocale(), {
		year: "numeric",
		month: "short",
		day: "numeric",
	});
}

/** The full local date and time, for a `title`. */
export function fullDate(at: number): string {
	return new Date(at).toLocaleString(dateLocale());
}
