// The sidebar's "Done while you were away" section: finished jobs and scheduled routines above the bot tiles.
// Freezes row order and expanded state while pointer or keyboard focus is inside the section.
import { type FocusEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import type { BotInfo, DeskItem } from "./api.ts";
import {
	buildDeskRows,
	DESK_COLLAPSED_MAX,
	DESK_HEADING,
	type DeskSnapshot,
	deskCountLine,
	deskToggleLabel,
	deskVisibleRows,
	nextDeskSnapshot,
} from "./desk.ts";
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";

/** Sidebar section listing recent unseen finished work; returns null when empty. */
export function DeskSection(props: {
	items: readonly DeskItem[];
	bots: readonly BotInfo[] | undefined;
	now: number;
	onOpenItem: (item: DeskItem) => void;
	/** Test-only initial expanded state for SSR checks. */
	defaultExpanded?: boolean;
}) {
	const { items, bots, now } = props;
	const listId = useId();
	const [snapshot, setSnapshot] = useState<DeskSnapshot>(() => ({
		items,
		now,
		expanded: props.defaultExpanded === true && items.length > DESK_COLLAPSED_MAX,
	}));
	const latest = useRef({ items, now });
	latest.current = { items, now };
	const hold = useRef({ pointer: false, focus: false });

	const flush = useCallback(() => {
		if (hold.current.pointer || hold.current.focus) return;
		setSnapshot((current) => nextDeskSnapshot(current, latest.current, false));
	}, []);

	useEffect(() => {
		if (hold.current.pointer || hold.current.focus) return;
		setSnapshot((current) => nextDeskSnapshot(current, { items, now }, false));
	}, [items, now]);

	const onPointerEnter = (): void => {
		hold.current.pointer = true;
	};
	const onPointerLeave = (): void => {
		hold.current.pointer = false;
		flush();
	};
	const onFocus = (): void => {
		hold.current.focus = true;
	};
	const onBlur = (event: FocusEvent<HTMLElement>): void => {
		if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
			return;
		hold.current.focus = false;
		flush();
	};

	if (snapshot.items.length === 0) return null;

	const rows = buildDeskRows(snapshot.items, bots, snapshot.now);
	const visible = deskVisibleRows(rows, snapshot.expanded);
	const toggleLabel = deskToggleLabel(rows.length, snapshot.expanded);

	return (
		<section
			className="desk-section"
			aria-label={tr(DESK_HEADING)}
			onPointerEnter={onPointerEnter}
			onPointerLeave={onPointerLeave}
			onFocus={onFocus}
			onBlur={onBlur}
		>
			<h2 className="desk-head">
				<span className="desk-title">{tr(DESK_HEADING)}</span>
			</h2>
			<p className="desk-count tnum">{deskCountLine(snapshot.items)}</p>
			<ul className="desk-list" id={listId}>
				{visible.map((row) => (
					<li key={row.key}>
						<button
							type="button"
							className={row.failed ? "desk-row failed" : "desk-row"}
							onClick={() => props.onOpenItem(row.item)}
						>
							<Avatar slug={row.botSlug} name={row.botName} size={20} />
							<span className="desk-text">
								<span className="desk-line">
									<span className="desk-name">{row.botName}</span>
									<time className="desk-when tnum">{row.timeLabel}</time>
								</span>
								<span className="desk-title-line">{row.title}</span>
								{row.detail ? <span className="desk-summary">{row.detail}</span> : null}
							</span>
						</button>
					</li>
				))}
			</ul>
			{toggleLabel !== undefined ? (
				<button
					type="button"
					className="ghost desk-more"
					aria-expanded={snapshot.expanded}
					aria-controls={listId}
					onClick={() => setSnapshot((current) => ({ ...current, expanded: !current.expanded }))}
				>
					{toggleLabel}
				</button>
			) : null}
		</section>
	);
}
