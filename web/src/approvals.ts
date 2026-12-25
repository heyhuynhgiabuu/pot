// Egress approval cards (M3b; docs/m3-design.md "M3b — approvals", docs/design.md "Approval card"), pure: no React, no DOM.
// A card reaches the chat as a `kind: "approval"` entry at the place it was raised and, on the live stream, as one or more
// `kind: "approval-update"` entries; every word shown comes from here. The host, method and path are what the bot tried to
// reach, so they are only ever shown as React text children. The copy never says or implies that a model reviews the action.
import type { ApprovalInfo } from "./api.ts";
import { dateLocale, tr } from "./i18n.ts";
import type { RoomEntryDto } from "./rooms.ts";
import type { EntryDto } from "./state.ts";

/** The pending list is re-read this often while the tab is visible (also after every decision and every raised card). */
export const APPROVALS_POLL_MS = 30_000;
/** A card that expired is re-read this long after its `expiresAt` (the server expires on read, never on a clock). */
export const EXPIRY_SLACK_MS = 1000;
/** The line every card carries: the floor cannot be turned off by any answer. */
export const SAFETY_LINE = "Safety checks always apply";
/** The words under a bot's name in the sidebar while a card waits. */
export const WAITING_WORDS = "Waiting for your OK";

/**
 * Every card of the entries by `conversation:id` (ids repeat across conversations — a job's `a1` mirrored into the
 * parent chat is not the parent's own `a1`), with its newest status. The same card can arrive as its `approval` entry
 * and as several `approval-update` entries (and a reconnect replays them): entries are folded in entry-id order and a
 * later one wins, except that a card already decided never goes back to pending (a refetched `approval` entry may be
 * newer than an older update).
 */
export function foldApprovals(
	entries: readonly (EntryDto | RoomEntryDto)[],
): Map<string, ApprovalInfo> {
	const cards = new Map<string, ApprovalInfo>();
	const placed = new Set<string>();
	for (const entry of entries) {
		if (entry.kind === "approval") placed.add(cardKey(entry.approval));
	}
	for (const entry of entries) {
		if (entry.kind !== "approval" && entry.kind !== "approval-update") continue;
		const next = entry.approval;
		const key = cardKey(next);
		// An update for a card whose `approval` entry is not loaded (outside the page) changes nothing visible.
		if (!placed.has(key)) continue;
		const before = cards.get(key);
		if (before && before.status !== "pending" && next.status === "pending") continue;
		cards.set(key, next);
	}
	return cards;
}

/** The card's question: it names the scope (the bot and the website or app). */
export function approvalTitle(
	botName: string,
	approval: Pick<ApprovalInfo, "kind" | "method" | "host" | "appApproval">,
): string {
	if (approval.kind === "computer") return tr("Run on its computer");
	if (approval.kind === "tool")
		return tr("Allow {bot} to {action}?", { bot: botName, action: appAction(approval) });
	if (approval.kind === "skill")
		return approval.host === "shared"
			? tr("Save skill {name} for all bots?", { name: approval.method })
			: tr("Save skill {name} for {bot}?", { name: approval.method, bot: botName });
	if (approval.kind === "bot") return tr("Make a new bot: {name}?", { name: approval.method });
	if (approval.kind === "app")
		return approval.method === "update"
			? tr("Update app pack {name}?", { name: approval.host })
			: tr("Install app pack {name}?", { name: approval.host });
	if (approval.kind === "web") {
		if (approval.method === "SEARCH")
			return tr("Allow {bot} to run this web search?", { bot: botName });
		if (approval.method === "ACT")
			return tr("Allow {bot} to act on {host}?", { bot: botName, host: approval.host });
		if (approval.method === "UPLOAD")
			return tr("Allow {bot} to upload a file to {host}?", { bot: botName, host: approval.host });
		if (approval.method === "OPEN")
			return tr("Allow {bot} to open a page on {host} in its browser?", {
				bot: botName,
				host: approval.host,
			});
		return tr("Allow {bot} to open a page on {host}?", { bot: botName, host: approval.host });
	}
	if (approval.kind === "login")
		return tr("Allow {bot} to sign in to {host} with your saved login?", {
			bot: botName,
			host: approval.host,
		});
	if (approval.kind === "memory") return tr("Allow {bot} to update its memory?", { bot: botName });
	return tr("Allow {bot} to send data to {host}?", { bot: botName, host: approval.host });
}

/**
 * The full address a `kind: "web"` card is about (P0-6), or undefined for the other kinds.
 *
 * The whole URL is the point of the card: the bot chose it, and only the address (query string included) tells the user
 * where their data would go. It is shown on the card itself, never only inside a collapsed Details block.
 */
export function approvalUrl(approval: ApprovalInfo): string | undefined {
	if (approval.kind !== "web") return undefined;
	return approval.pathPreview || undefined;
}

/** The full skill body a `kind: "skill"` card asks to save, or undefined for the other kinds. Shown as plain text on the card. */
export function approvalSkillBody(approval: ApprovalInfo): string | undefined {
	return approval.kind === "skill" ? (approval.body ?? "") : undefined;
}

/** What a `bot` card's "What it can do on its own" says: a new bot has no websites list of its own to widen (web_fetch ignores it), Computer asks, no apps. */
export const BOT_CAN_DO_LINE =
	"Asks you before using its computer or opening pages you did not give it. No apps connected.";
/** What a `bot` card's "It can see" says (the shared notes every bot reads). */
export const BOT_CAN_SEE_LINE = "Things you told all your bots";

/** The name and the full role a `kind: "bot"` card asks to make, or undefined for the other kinds. */
export function approvalBotProposal(
	approval: ApprovalInfo,
): { name: string; role: string } | undefined {
	return approval.kind === "bot"
		? (approval.botProposal ?? { name: approval.method, role: "" })
		: undefined;
}

/** Whether a card supports an extra "Allow <host> in this chat" read grant button. */
export function canAllowHostInChat(approval: ApprovalInfo): boolean {
	return (
		approval.kind === "web" &&
		(approval.method === "GET" || approval.method === "OPEN") &&
		approval.origin === "chat" &&
		approval.room === undefined &&
		Boolean(approval.host)
	);
}

/** The rule line a card carries: the matched rule's words, or the "couldn't check" note; undefined when no rule was consulted. */
export function approvalRuleLine(approval: ApprovalInfo): string | undefined {
	if (approval.rule === undefined) return undefined;
	return approval.rule.kind === "matched"
		? tr('Matches your rule: "{text}"', { text: approval.rule.text })
		: tr("Couldn't check your rules, so this asks first.");
}

/** The safety-guard reason line a card carries when a built-in guard paused the action; undefined otherwise. */
export function approvalReasonLine(approval: ApprovalInfo): string | undefined {
	if (approval.reason === undefined) return undefined;
	switch (approval.reason.kind) {
		case "secret":
			return tr("Paused because the request looks like it includes {detail}.", {
				detail: approval.reason.detail,
			});
		case "outbound-pii":
			return tr("Paused because the request looks like it shares {detail}.", {
				detail: approval.reason.detail,
			});
		case "outbound-money":
			return tr("Paused because the request looks like it involves {detail}.", {
				detail: approval.reason.detail,
			});
		case "browser-sensitive-input":
			return tr("Paused because typing into this page looks like it includes {detail}.", {
				detail: approval.reason.detail,
			});
		case "browser-mutating":
			return tr("Paused because this page action looks like {detail}.", {
				detail: approval.reason.detail,
			});
	}
}

/** The one plain line under the question. */
export function approvalPlain(approval: ApprovalInfo): string {
	if (approval.kind === "computer")
		return tr("{method}: {preview}. Nothing runs until you answer.", {
			method: approval.method,
			preview: approval.pathPreview || tr("(no command or path)"),
		});
	if (approval.kind === "skill")
		return tr("{preview} Nothing is saved until you answer.", {
			preview: approval.pathPreview || tr("(no description)"),
		});
	if (approval.kind === "bot") return tr("Nothing is made until you answer.");
	if (approval.kind === "app")
		return tr("{preview} Nothing is installed until you answer.", {
			preview: approval.pathPreview || tr("App pack {name}.", { name: approval.host }),
		});
	if (approval.kind === "tool")
		return approval.appApproval?.summary
			? tr("{summary} This action has not run.", { summary: approval.appApproval.summary })
			: tr("This action has not run.");
	if (approval.kind === "web") {
		if (approval.method === "SEARCH")
			return tr(
				"It wants to send the search text below to {provider}. Nothing is searched until you answer.",
				{ provider: approval.host },
			);
		if (approval.method === "ACT")
			return tr("It wants to take the browser action below. Nothing runs until you answer.");
		if (approval.method === "UPLOAD")
			return tr("It wants to upload a file to the page below. Nothing is sent until you answer.");
		if (approval.method === "OPEN")
			return tr(
				"It wants to open the address below in its browser. Nothing opens until you answer.",
			);
		return tr("It wants to open the address below. Nothing is fetched until you answer.");
	}
	if (approval.kind === "login")
		return tr(
			"It wants to use your Vault login for {site}. It never sees the password, and it won't ask again for this login.",
			{ site: approval.pathPreview },
		);
	if (approval.kind === "memory")
		return tr("{preview} Nothing is saved until you answer.", {
			preview: approval.pathPreview || tr("Memory change from untrusted content."),
		});
	return tr("It wants to send a {method} request. Nothing is sent until you answer.", {
		method: approval.method,
	});
}

/** The one quiet line a card that is no longer pending collapses to; the scope (the host) is in it. */
export function approvalLine(approval: ApprovalInfo): string {
	if (approval.kind === "computer") {
		switch (approval.status) {
			case "allowed":
				return tr("Allowed once: {method} on its computer — {preview}", {
					method: approval.method,
					preview: approval.pathPreview,
				});
			case "denied":
				return tr("Denied: {method} did not run on its computer", { method: approval.method });
			case "expired":
				return tr("Expired: nothing ran on its computer");
			case "cancelled":
				return tr("Cancelled: nothing ran on its computer");
			default:
				return "";
		}
	}
	if (approval.kind === "tool") {
		switch (approval.status) {
			case "allowed":
				return tr("Allowed once: {action}", { action: appAction(approval) });
			case "denied":
				return tr("Denied: the request to {action} did not run", { action: appAction(approval) });
			case "expired":
				return tr("Expired: nothing ran");
			case "cancelled":
				return tr("Cancelled: nothing ran");
			default:
				return "";
		}
	}
	if (approval.kind === "skill") {
		switch (approval.status) {
			case "allowed":
				return tr("Saved: skill {name}", { name: approval.method });
			case "denied":
				return tr("Denied: skill {name} was not saved", { name: approval.method });
			case "expired":
				return tr("Expired: the skill was not saved");
			case "cancelled":
				return tr("Cancelled: the skill was not saved");
			default:
				return "";
		}
	}
	if (approval.kind === "bot") {
		switch (approval.status) {
			case "allowed":
				return tr("Made: {name} is in the sidebar", { name: approval.method });
			case "denied":
				return tr("Not now: {name} was not made", { name: approval.method });
			case "expired":
				return tr("Expired: the bot was not made");
			case "cancelled":
				return tr("Withdrawn: the bot was not made");
			default:
				return "";
		}
	}
	if (approval.kind === "app") {
		switch (approval.status) {
			case "allowed":
				return tr("Installed: app pack {name}", { name: approval.host });
			case "denied":
				return tr("Denied: app pack {name} was not installed", { name: approval.host });
			case "expired":
				return tr("Expired: app pack {name} was not installed", { name: approval.host });
			case "cancelled":
				return tr("Withdrawn: app pack {name} was not installed", { name: approval.host });
			default:
				return "";
		}
	}
	if (approval.kind === "login") {
		switch (approval.status) {
			case "allowed":
				return tr("Allowed: the bot may sign in with your login for {site}", {
					site: approval.pathPreview,
				});
			case "denied":
				return tr("Denied: the login for {site} was not used", { site: approval.pathPreview });
			case "expired":
				return tr("Expired: the login was not used");
			case "cancelled":
				return tr("Cancelled: the login was not used");
			default:
				return "";
		}
	}
	if (approval.kind === "web") {
		const isSearch = approval.method === "SEARCH";
		const isAct = approval.method === "ACT";
		const isUpload = approval.method === "UPLOAD";
		switch (approval.status) {
			case "allowed":
				if (approval.grantScope === "chat")
					return tr("Allowed {host} in this chat", { host: approval.host });
				return isSearch
					? tr("Allowed once: web search on {provider}", { provider: approval.host })
					: isAct
						? tr("Allowed once: browser action on {host}", { host: approval.host })
						: isUpload
							? tr("Allowed once: uploading to {host}", { host: approval.host })
							: tr("Allowed once: opening {host} this time", { host: approval.host });
			case "denied":
				return isSearch
					? tr("Denied: web search on {provider} did not run", { provider: approval.host })
					: isAct
						? tr("Denied: browser action on {host} did not run", { host: approval.host })
						: isUpload
							? tr("Denied: nothing was uploaded to {host}", { host: approval.host })
							: tr("Denied: {host} was not opened", { host: approval.host });
			case "expired":
				return isSearch
					? tr("Expired: the web search did not run")
					: isAct
						? tr("Expired: the browser action did not run")
						: isUpload
							? tr("Expired: nothing was uploaded")
							: tr("Expired: the page was not opened");
			case "cancelled":
				return isSearch
					? tr("Cancelled: the web search did not run")
					: isAct
						? tr("Cancelled: the browser action did not run")
						: isUpload
							? tr("Cancelled: nothing was uploaded")
							: tr("Cancelled: the page was not opened");
			default:
				return "";
		}
	}
	if (approval.kind === "memory") {
		switch (approval.status) {
			case "allowed":
				return tr("Allowed: memory updated — {preview}", {
					preview: approval.pathPreview || approval.method,
				});
			case "denied":
				return tr("Denied: memory was not changed");
			case "expired":
				return tr("Expired: memory was not changed");
			case "cancelled":
				return tr("Cancelled: memory was not changed");
			default:
				return "";
		}
	}
	switch (approval.status) {
		case "allowed":
			return tr("Allowed once: sending to {host} this time", { host: approval.host });
		case "denied":
			return tr("Denied: nothing was sent to {host}", { host: approval.host });
		case "expired":
			return tr("Expired: nothing was sent");
		case "cancelled":
			return tr("Cancelled: nothing was sent");
		default:
			return "";
	}
}

/** When the card expires, in local time ("14:05", or "11/3/2026, 14:05" on another day), or undefined for a card that never expires (a 1:1 card). */
export function expiryText(approval: ApprovalInfo, now: number): string | undefined {
	if (approval.expiresAt === null || approval.expiresAt <= 0) return undefined;
	const at = new Date(approval.expiresAt);
	const time = at.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
	return at.toDateString() === new Date(now).toDateString()
		? time
		: `${at.toLocaleDateString(dateLocale())}, ${time}`;
}

function appAction(approval: Pick<ApprovalInfo, "appApproval">): string {
	return approval.appApproval?.action ?? tr("use a connected app");
}

/** The bots that have at least one pending card: "Needs you". */
export function waitingBots(pending: readonly ApprovalInfo[]): Set<string> {
	return new Set(pending.filter((card) => card.status === "pending").map((card) => card.bot));
}

/** The earliest `expiresAt` among the cards shown as pending, or undefined (nothing to wait for). */
export function nextExpiry(cards: Iterable<ApprovalInfo>): number | undefined {
	let first: number | undefined;
	for (const card of cards) {
		if (card.status !== "pending" || card.expiresAt === null || card.expiresAt <= 0) continue;
		if (first === undefined || card.expiresAt < first) first = card.expiresAt;
	}
	return first;
}

/**
 * The pending cards of a bot that its chat does not show (a card raised in a group-chat conversation shows in the group
 * chat's thread, not here, and a 1:1 card outside the loaded page is not in the timeline): they get the strip above the composer. `shown` = the
 * `conversation:id` keys of the cards on screen — ids are unique per conversation only, so a room's `a1` and the chat's
 * `a1` are different cards.
 */
export function cardKey(card: Pick<ApprovalInfo, "conversation" | "id">): string {
	return `${card.conversation}:${card.id}`;
}

/** Stable focus target for the rendered card in the transcript or above the composer. */
export function approvalCardId(card: Pick<ApprovalInfo, "conversation" | "id">): string {
	return `approval-${cardKey(card)}`;
}

/** What the chat's live region says about cards: the newest one that arrived live, until it stops waiting. */
export type ApprovalAnnouncement = { key: string; text: string } | undefined;

/**
 * The next live-region words for a chat. `known` is the pending set the chat last saw (undefined on the first read,
 * when the loaded history is never announced). A card that leaves the pending view (decided, cancelled, expired) takes
 * its words with it, so a screen reader that reads the region later does not hear a question already answered.
 */
export function nextApprovalAnnouncement(
	botName: string,
	current: ApprovalAnnouncement,
	known: ReadonlySet<string> | undefined,
	pending: readonly ApprovalInfo[],
): ApprovalAnnouncement {
	const fresh =
		known === undefined ? undefined : pending.findLast((card) => !known.has(cardKey(card)));
	if (fresh)
		return {
			key: cardKey(fresh),
			text: `${botName} is waiting for your OK. ${approvalTitle(botName, fresh)}`,
		};
	if (current && pending.some((card) => cardKey(card) === current.key)) return current;
	return undefined;
}

export function stripCards(
	pending: readonly ApprovalInfo[],
	slug: string,
	shown: ReadonlySet<string>,
): ApprovalInfo[] {
	return pending.filter(
		(card) => card.bot === slug && card.status === "pending" && !shown.has(cardKey(card)),
	);
}
