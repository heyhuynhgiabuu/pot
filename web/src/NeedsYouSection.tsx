// The "Needs you" sidebar section (issue 31, Needs you v2; docs/design.md "Needs you v2" › Sidebar section): what waits on the
// owner, above the bot list — and nothing else: it is not there at all while no ask is pending. The heading is one button to
// the inbox page; the snoozed and resolved-today asks live on that page (Inbox.tsx). Pure words live in inbox.ts; this file
// is layout only.
import type { RefObject } from "react";
import { ApprovalAskDetails } from "./ApprovalCard.tsx";
import type { BotInfo, NeedsYouItem } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { itemBot, itemKey, itemTitle } from "./inbox.ts";
import { dayLabel } from "./rooms.ts";

/** How many pending rows the section shows before "View all" hands over to the inbox page. */
const SECTION_MAX = 6;

/** The sidebar's "Needs you" section (issue 31): up to six pending asks under one button to the inbox page — layout only, words in inbox.ts. Nothing renders while nothing is pending, except while `held`. */
export function NeedsYouSection(props: {
	/** The section element (the sidebar's hold asks it for the focus, useHeldWhileHovered): only a focus on it or in it keeps the section. */
	sectionRef?: RefObject<HTMLElement | null>;
	/** Pending asks, oldest first (`GET /api/needs-you` `items`). */
	items: readonly NeedsYouItem[];
	/** The sidebar keeps the section on screen though its last ask just left, until the pointer leaves the sidebar or the focus
	 *  leaves the section (useHeldWhileHovered): the heading stays, the rows are live. */
	held?: boolean;
	bots: readonly BotInfo[] | undefined;
	now: number;
	/** Open the focused card of an item. */
	onOpenItem: (item: NeedsYouItem) => void;
	/** Open the full inbox page (the heading, "View all"). */
	onOpenInbox: () => void;
}) {
	const { items, bots, now } = props;
	if (items.length === 0 && props.held !== true) return null;
	const nameOf = (slug: string): string => {
		const bot = bots?.find((b) => b.slug === slug);
		return bot === undefined ? slug : displayName(bot);
	};
	const shown = items.slice(0, SECTION_MAX);
	return (
		<section className="needs-you-section" aria-label={tr("Needs you")} ref={props.sectionRef}>
			<h2 className="needs-you-head">
				{/* One button: its accessible name says the count, so the badge and the chevron are decoration. */}
				<button
					type="button"
					className="needs-you-open"
					aria-label={tr("Needs you, {count} waiting", { count: items.length })}
					onClick={props.onOpenInbox}
				>
					<span className="needs-you-title">{tr("Needs you")}</span>
					{items.length > 0 ? <span className="inbox-badge tnum">{items.length}</span> : null}
					<Icon name="chevron-right" size={14} />
				</button>
			</h2>
			{shown.length > 0 ? (
				<ul className="needs-you-list">
					{shown.map((item) => {
						const slug = itemBot(item);
						return (
							<li key={itemKey(item)}>
								<button
									type="button"
									className="needs-you-row"
									onClick={() => props.onOpenItem(item)}
								>
									<Avatar slug={slug} name={nameOf(slug)} size={20} />
									<span className="needs-you-text">
										<span className="needs-you-line">
											<span className="needs-you-name">{nameOf(slug)}</span>
											<span className="needs-you-when">{dayLabel(item.at, now)}</span>
										</span>
										<span className="needs-you-title-line">{itemTitle(item, nameOf(slug))}</span>
									</span>
								</button>
								{item.kind === "approval" && item.approval.kind === "tool" ? (
									<ApprovalAskDetails approval={item.approval} botName={nameOf(slug)} />
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
			{items.length > SECTION_MAX ? (
				<button type="button" className="ghost needs-you-all" onClick={props.onOpenInbox}>
					{tr("View all {count}", { count: items.length })}
				</button>
			) : null}
		</section>
	);
}
