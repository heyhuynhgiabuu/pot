// The sidebar's "N tasks running" button (docs/design.md "Running now"): the only part in the first load. The list under it is
// a lazy chunk, fetched when the pointer or the focus first reaches the button, and opens in place.
import { Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import type { BotInfo, RunningTask } from "./api.ts";
import { Icon } from "./icons.tsx";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { runningButtonText } from "./running.ts";

const load = () => import("./RunningList.tsx");
const [RunningList, resetRunningList] = lazyScreen(() => load().then((m) => m.RunningList));
const prefetch = (): void => void load().catch(() => {});

/** The count line as a disclosure button, with the list opening under it. */
export function RunningNow(props: {
	count: number;
	tasks: readonly RunningTask[];
	bots: readonly BotInfo[] | undefined;
	now: number;
	more?: number;
	onOpen: (task: RunningTask) => void;
	onStopped: (words: string) => void;
	onChanged: () => void;
	onUnauthorized: () => void;
}) {
	const [open, setOpen] = useState(false);
	const listId = useId();
	const root = useRef<HTMLDivElement>(null);
	// The last Stop removes this whole control; a keyboard user there goes to the open chat's row (else the sidebar's first button), not to the page.
	useLayoutEffect(() => {
		const el = root.current;
		return () => {
			if (el?.contains(document.activeElement))
				(
					document.querySelector<HTMLElement>('aside [aria-current="true"]') ??
					document.querySelector<HTMLElement>('aside [aria-current="page"]') ??
					document.querySelector<HTMLElement>("aside button")
				)?.focus();
		};
	}, []);
	return (
		<div className="running-now" ref={root}>
			<button
				type="button"
				className="ghost sidebar-jobs running-toggle"
				aria-expanded={open}
				aria-controls={listId}
				onPointerEnter={prefetch}
				onFocus={prefetch}
				onClick={() => setOpen(!open)}
			>
				<Icon name="clock" size={16} />
				<span>{runningButtonText(props.count)}</span>
				<Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
			</button>
			<div id={listId} hidden={!open}>
				<LazyBoundary
					title="Running now"
					active={open}
					onClose={() => setOpen(false)}
					onReset={resetRunningList}
				>
					<Suspense fallback={null}>
						{open ? (
							<RunningList
								tasks={props.tasks}
								bots={props.bots}
								now={props.now}
								more={props.more}
								onOpen={props.onOpen}
								onStopped={props.onStopped}
								onChanged={props.onChanged}
								onUnauthorized={props.onUnauthorized}
							/>
						) : null}
					</Suspense>
				</LazyBoundary>
			</div>
		</div>
	);
}
