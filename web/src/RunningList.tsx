// The rows under the sidebar's "N tasks running" button (lazy chunk; docs/design.md "Running now"): bot, time, title, what it
// is doing, Open (the row) and Stop. Order and membership freeze while the pointer or the focus is inside, as in Desk.
import { type FocusEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api, type BotInfo, type RunningTask, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";
import {
	nextRunningSnapshot,
	type RunningSnapshot,
	runningKey,
	runningLine,
	stoppedWords,
} from "./running-rows.ts";
import { relativeTime } from "./sidebar.ts";

/** The open list of running and queued tasks; every word from a task is shown as plain text. */
export function RunningList(props: {
	tasks: readonly RunningTask[];
	bots: readonly BotInfo[] | undefined;
	now: number;
	/** Tasks beyond the listed ones. */
	more?: number;
	onOpen: (task: RunningTask) => void;
	/** What the sidebar says aloud after a Stop. */
	onStopped: (words: string) => void;
	onChanged: () => void;
	onUnauthorized: () => void;
}) {
	const [snapshot, setSnapshot] = useState<RunningSnapshot>({ tasks: props.tasks, now: props.now });
	const { tasks, now } = props;
	const latest = useRef<RunningSnapshot>(snapshot);
	latest.current = { tasks, now };
	const hold = useRef({ pointer: false, focus: false });
	const flush = useCallback(() => {
		if (hold.current.pointer || hold.current.focus) return;
		setSnapshot((current) => nextRunningSnapshot(current, latest.current, false));
	}, []);
	useEffect(() => {
		if (hold.current.pointer || hold.current.focus) return;
		setSnapshot((current) => nextRunningSnapshot(current, { tasks, now }, false));
	}, [tasks, now]);
	// A task the owner just stopped leaves at once (their own action); what else changes waits for the release.
	const [stopped, setStopped] = useState<ReadonlySet<string>>(new Set());
	const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});
	const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
	// Read by the guard: two clicks in one task would both see the same render's `busy`.
	const inflight = useRef<Set<string>>(new Set());

	const list = useRef<HTMLUListElement>(null);
	// The stopped row's button leaves the page: keep a keyboard user in the list, else on the button that opened it.
	const keepFocus = (key: string): void => {
		const items = [...(list.current?.querySelectorAll<HTMLElement>("li[data-key]") ?? [])];
		const at = items.findIndex((item) => item.dataset.key === key);
		const neighbour = items[at + 1] ?? items[at - 1];
		setTimeout(() => {
			const target =
				neighbour?.querySelector<HTMLElement>(".desk-row") ??
				list.current?.closest(".running-now")?.querySelector<HTMLElement>(".running-toggle");
			target?.focus();
		}, 0);
	};

	const stop = async (task: RunningTask): Promise<void> => {
		const key = runningKey(task);
		if (inflight.current.has(key)) return;
		inflight.current.add(key);
		const hadFocus = list.current?.contains(document.activeElement) === true;
		setBusy((current) => new Set(current).add(key));
		setProblems((current) => ({ ...current, [key]: "" }));
		try {
			const after = await api.stopJob(task.bot, task.id);
			if (hadFocus) keepFocus(key);
			setStopped((current) => new Set(current).add(key));
			props.onStopped(stoppedWords(task.title, after.status));
			props.onChanged();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) props.onUnauthorized();
			else {
				const message =
					cause instanceof ApiError ? cause.message : tr("Couldn't stop it. Try again.");
				setProblems((current) => ({ ...current, [key]: message }));
			}
		} finally {
			inflight.current.delete(key);
			setBusy((current) => {
				const next = new Set(current);
				next.delete(key);
				return next;
			});
		}
	};
	const onBlur = (event: FocusEvent<HTMLElement>): void => {
		if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
			return;
		hold.current.focus = false;
		flush();
	};
	const rows = snapshot.tasks.filter((task) => !stopped.has(runningKey(task)));
	return (
		<ul
			ref={list}
			className="desk-list running-list"
			onPointerEnter={() => {
				hold.current.pointer = true;
			}}
			onPointerLeave={() => {
				hold.current.pointer = false;
				flush();
			}}
			onFocus={() => {
				hold.current.focus = true;
			}}
			onBlur={onBlur}
		>
			{rows.map((task) => {
				const key = runningKey(task);
				const bot = props.bots?.find((candidate) => candidate.slug === task.bot);
				const name = bot === undefined ? task.bot : displayName(bot);
				return (
					<li key={key} className="running-item" data-key={key}>
						<button type="button" className="desk-row" onClick={() => props.onOpen(task)}>
							<Avatar slug={task.bot} name={name} size={20} />
							<span className="desk-text">
								<span className="desk-line">
									<span className="desk-name">{name}</span>
									{task.status === "queued" ? null : (
										<time className="desk-when tnum">
											{relativeTime(task.startedAt, snapshot.now)}
										</time>
									)}
								</span>
								<span className="desk-title-line">{task.title}</span>
								<span className="desk-summary">{runningLine(task, snapshot.now)}</span>
							</span>
						</button>
						<button
							type="button"
							className="ghost small running-stop"
							// aria-disabled, not disabled: a disabled button drops the keyboard user's focus to the page.
							aria-disabled={busy.has(key)}
							aria-label={tr("Stop {title}", { title: task.title })}
							onClick={() => void stop(task)}
						>
							{tr("Stop")}
						</button>
						{problems[key] ? (
							<p className="running-problem" role="alert">
								{problems[key]}
							</p>
						) : null}
					</li>
				);
			})}
			{props.more ? (
				<li className="running-more">{tr("{count} more not shown", { count: props.more })}</li>
			) : null}
		</ul>
	);
}
