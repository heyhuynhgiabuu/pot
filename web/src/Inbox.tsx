// The "Needs you" inbox (issue 29, phase 2 of the assistant-style chat; docs/design.md "Needs you inbox"): one list of
// every pending ask of every bot, oldest first, and under it (issue 31) two always-open groups: the snoozed asks, whose
// rows open the focused card, and today's resolved ones, read-only. A pending row opens the bot's chat at the exact
// card; Allow once / Deny go through the same decision endpoint as the card itself. A decision clicked here is only SENT
// after UNDO_WINDOW_MS — Undo in that window means it is never sent, so nothing ever has to be reversed (docs/design.md).
// The undo windows live in App (useInboxDecisions) with a persistent toast: leaving this page never loses a pending decision.
import { useEffect, useMemo, useRef, useState } from "react";
import { ApprovalAskDetails } from "./ApprovalCard.tsx";
import type { BotInfo, NeedsYouItem, ResolvedNeedsYou, SnoozedNeedsYou } from "./api.ts";
import { approvalTitle, canAllowHostInChat } from "./approvals.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";
import {
	announceText,
	canDecide,
	decisionWords,
	itemBot,
	itemKey,
	itemMeta,
	itemPlain,
	itemReason,
	itemRule,
	itemTitle,
	itemUrl,
	type PendingDecision,
	resolvedMeta,
	resolvedOutcome,
	rowApproval,
	sameDay,
	snoozeWords,
	UNDO_WINDOW_MS,
	undoLeft,
} from "./inbox.ts";
import { NavToggle } from "./NavToggle.tsx";
import { dayLabel } from "./rooms.ts";

export function Inbox(props: {
	/** The inbox rows (`GET /api/needs-you`), oldest first; undefined while the first read is out. */
	items: readonly NeedsYouItem[] | undefined;
	/** Snoozed asks with their return time (issue 31); absent = none. A row opens the focused card. */
	snoozed?: readonly SnoozedNeedsYou[];
	/** Cards that left the pending list (issue 31); absent = none. Today's are the read-only "Done today" rows. */
	resolved?: readonly ResolvedNeedsYou[];
	bots: readonly BotInfo[] | undefined;
	/** Open the bot's chat at the exact approval card (the card's `conversation:id`). */
	onOpenApproval: (slug: string, conversation: number, id: string, room?: string) => void;
	/** Open the bot's chat at the job's card entry (undefined = the job card is not reachable: just open the chat). */
	onOpenJob: (slug: string, entry: number | undefined) => void;
	/** Open an ask's focused card (a snoozed row). */
	onOpenItem: (item: NeedsYouItem) => void;
	/** The decisions inside their undo window, owned by App: they survive leaving this page. */
	decisions: readonly PendingDecision[];
	/** Rows whose decision is on its way to the server. */
	sending: ReadonlySet<string>;
	/** Rows whose decision was sent, and what each says: "Sent", or the card's own words when another tab decided first. */
	sent: Readonly<Record<string, string>>;
	/** Why the last decision of a row failed. */
	problems: Readonly<Record<string, string>>;
	onDecide: (item: NeedsYouItem, decision: "allow" | "deny", scope?: "once" | "chat") => void;
	onUndo: (key: string) => void;
	/** Opens the sidebar drawer (narrow screens). */
	onOpenNav?: () => void;
	/** The clock, for tests; the live view reads Date.now(). */
	now?: number;
}) {
	const { items, bots } = props;
	const names = useMemo(() => {
		const map = new Map<string, string>();
		for (const bot of bots ?? []) map.set(bot.slug, displayName(bot));
		return map;
	}, [bots]);
	const nameOf = (slug: string): string => names.get(slug) ?? slug;

	// Re-render once a second while a window is open, for the countdown words (the windows themselves live in App).
	const [, setTick] = useState(0);
	const windowsOpen = props.decisions.length > 0;
	useEffect(() => {
		if (!windowsOpen) return;
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, [windowsOpen]);

	// A decided row moves focus to its Undo: the way back is where the eyes already are.
	const decide = (
		item: NeedsYouItem,
		decision: "allow" | "deny",
		scope?: "once" | "chat",
	): void => {
		props.onDecide(item, decision, scope);
		const key = itemKey(item);
		requestAnimationFrame(() => document.getElementById(`inbox-undo-${key}`)?.focus());
	};

	// The live region: announced when the count changes after the first load (a new ask, a settled one).
	const count = items?.length;
	const [announce, setAnnounce] = useState("");
	const seenCount = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (count === undefined) return;
		if (seenCount.current !== undefined && seenCount.current !== count)
			setAnnounce(announceText(count));
		seenCount.current = count;
	}, [count]);

	const now = props.now ?? Date.now();
	const snoozed = props.snoozed ?? [];
	const today = (props.resolved ?? []).filter((entry) => sameDay(entry.at, now));
	// A snoozed ask (issue 31): bot, time, title and when it comes back; the row opens the focused card.
	const snoozedRow = (entry: SnoozedNeedsYou) => {
		const item = entry.item;
		const slug = itemBot(item);
		return (
			<li key={`snoozed-${itemKey(item)}`}>
				<button
					type="button"
					className="needs-you-row snoozed"
					onClick={() => props.onOpenItem(item)}
				>
					<Avatar slug={slug} name={nameOf(slug)} size={20} />
					<span className="needs-you-text">
						<span className="needs-you-line">
							<span className="needs-you-name">{nameOf(slug)}</span>
							<span className="needs-you-when">{dayLabel(item.at, now)}</span>
						</span>
						<span className="needs-you-title-line">{itemTitle(item, nameOf(slug))}</span>
						<span className="needs-you-meta">{snoozeWords(entry.until, now)}</span>
					</span>
				</button>
				{item.kind === "approval" && item.approval.kind === "tool" ? (
					<ApprovalAskDetails approval={item.approval} botName={nameOf(slug)} />
				) : null}
			</li>
		);
	};
	// A resolved card (issue 31): read-only — bot, outcome, title, and where and by whom it was resolved.
	const doneRow = (entry: ResolvedNeedsYou) => {
		const approval = entry.approval;
		const slug = approval.bot;
		return (
			<li key={`resolved-${approval.conversation}-${approval.id}`}>
				<div className="needs-you-row resolved">
					<Avatar slug={slug} name={nameOf(slug)} size={20} />
					<span className="needs-you-text">
						<span className="needs-you-line">
							<span className="needs-you-name">{nameOf(slug)}</span>
							<span className="needs-you-when">{resolvedOutcome(approval)}</span>
						</span>
						<span className="needs-you-title-line">{approvalTitle(nameOf(slug), approval)}</span>
						<span className="needs-you-meta">
							{resolvedMeta(approval, entry.at, now, nameOf(slug))}
						</span>
					</span>
				</div>
			</li>
		);
	};
	return (
		<div className="inbox">
			<header className="inbox-head">
				{props.onOpenNav ? <NavToggle onClick={props.onOpenNav} size={20} /> : null}
				<h1>{tr("Needs you")}</h1>
				{count !== undefined && count > 0 ? <span className="inbox-count">{count}</span> : null}
			</header>
			<p className="sr-only" role="status">
				{announce}
			</p>
			{items === undefined ? (
				<div className="skeleton line" />
			) : items.length === 0 ? (
				<p className="quiet inbox-empty">{tr("Nothing needs you right now.")}</p>
			) : (
				<ul className="inbox-list">
					{items.map((item) => {
						const key = itemKey(item);
						const slug = itemBot(item);
						const name = nameOf(slug);
						const approval = rowApproval(item);
						const pending = props.decisions.find((decision) => decision.key === key);
						const problem = props.problems[key];
						const url = itemUrl(item);
						const rule = itemRule(item);
						const reason = itemReason(item);
						const title = itemTitle(item, name);
						return (
							<li className="inbox-item" key={key}>
								<button
									type="button"
									className="inbox-open"
									onClick={() => {
										if (item.kind === "approval")
											props.onOpenApproval(
												slug,
												item.approval.conversation,
												item.approval.id,
												item.approval.room,
											);
										else props.onOpenJob(slug, item.job.cardEntry);
									}}
								>
									<Avatar slug={slug} name={name} size={20} />
									<span className="inbox-text">
										<span className="inbox-bot">{name}</span>
										<span className="inbox-title">{title}</span>
										<span className="inbox-plain">{itemPlain(item)}</span>
										{url !== undefined ? <span className="inbox-url">{url}</span> : null}
										{rule !== undefined ? <span className="inbox-rule">{rule}</span> : null}
										{reason !== undefined ? <span className="inbox-rule">{reason}</span> : null}
										<span className="inbox-meta">{itemMeta(item, now)}</span>
									</span>
								</button>
								{approval?.kind === "tool" ? (
									<ApprovalAskDetails approval={approval} botName={name} />
								) : null}
								<div className="inbox-actions">
									{pending !== undefined ? (
										<>
											<span className="inbox-undo-note">
												{tr("{decision} — undo within {seconds}s", {
													decision: decisionWords(
														pending.decision,
														pending.approval,
														pending.scope,
													),
													seconds: Math.max(1, Math.ceil(undoLeft(pending, now) / 1000)),
												})}
											</span>
											<button
												type="button"
												id={`inbox-undo-${key}`}
												onClick={() => props.onUndo(key)}
											>
												{tr("Undo")}
											</button>
										</>
									) : props.sending.has(key) ? (
										<span className="quiet">{tr("Sending…")}</span>
									) : props.sent[key] !== undefined ? (
										<span className="quiet inbox-sent">{props.sent[key]}</span>
									) : approval !== undefined ? (
										<>
											{canDecide(item) ? (
												<>
													<button
														type="button"
														className="primary"
														aria-label={`${decisionWords("allow", approval)} — ${title}`}
														onClick={() => decide(item, "allow")}
													>
														{decisionWords("allow", approval)}
													</button>
													{canAllowHostInChat(approval) ? (
														<button
															type="button"
															aria-label={`${decisionWords("allow", approval, "chat")} — ${title}`}
															onClick={() => decide(item, "allow", "chat")}
														>
															{decisionWords("allow", approval, "chat")}
														</button>
													) : null}
												</>
											) : (
												<button
													type="button"
													aria-label={`${tr("Open card")} — ${title}`}
													onClick={() =>
														props.onOpenApproval(
															slug,
															approval.conversation,
															approval.id,
															approval.room,
														)
													}
												>
													{tr("Open card")}
												</button>
											)}
											<button
												type="button"
												aria-label={`${tr("Deny")} — ${title}`}
												onClick={() => decide(item, "deny")}
											>
												{tr("Deny")}
											</button>
										</>
									) : null}
								</div>
								{problem !== undefined ? (
									<p className="approval-problem" role="alert">
										{problem}
									</p>
								) : null}
							</li>
						);
					})}
				</ul>
			)}
			{/* Issue 31: the two groups that left the sidebar, always open — nothing here decides anything. */}
			{snoozed.length > 0 ? (
				<section className="inbox-group" aria-label={tr("Snoozed")}>
					<h2 className="inbox-group-head">{tr("Snoozed")}</h2>
					<ul className="needs-you-list">{snoozed.map(snoozedRow)}</ul>
				</section>
			) : null}
			{today.length > 0 ? (
				<section className="inbox-group" aria-label={tr("Done today")}>
					<h2 className="inbox-group-head">{tr("Done today")}</h2>
					<ul className="needs-you-list">{today.map(doneRow)}</ul>
				</section>
			) : null}
			<p className="quiet inbox-foot">
				{tr(
					"Answers here are the same as on the card — Undo stays available for {seconds} seconds, even if you leave this page.",
					{ seconds: UNDO_WINDOW_MS / 1000 },
				)}
			</p>
		</div>
	);
}
