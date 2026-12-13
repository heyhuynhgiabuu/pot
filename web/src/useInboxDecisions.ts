// The Needs you inbox's decisions (issue 29), owned by App — NOT by the inbox page: the undo window survives navigation,
// the persistent toast keeps Undo reachable, and a tab close warns while a decision is still waiting. A decision is only
// SENT when its window ends; Undo (or leaving the page with the toast) means it is never sent, so nothing is reversed
// after the fact. Logout cancels every open window before it can send.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type NeedsYouItem, UnauthorizedError } from "./api.ts";
import {
	createUndoQueue,
	itemKey,
	type PendingDecision,
	rowApproval,
	sentLabel,
	type UndoQueue,
} from "./inbox.ts";

/** The inbox's decisions and their undo windows, owned by App so they survive leaving the inbox page. */
export type InboxDecisions = {
	/** The decisions still inside their undo window. */
	windows: readonly PendingDecision[];
	/** Rows whose decision is on its way to the server. */
	sending: ReadonlySet<string>;
	/** Rows whose decision was sent, and what the row says about it: "Sent", or the card's own words when another tab
	 *  decided first (the server's returned card is the truth, never the click). */
	sent: Readonly<Record<string, string>>;
	/** Why the last decision of a row failed. */
	problems: Readonly<Record<string, string>>;
	/** The clock for the toast's countdown: ticks once a second while a window is open. */
	now: number;
	decide: (item: NeedsYouItem, decision: "allow" | "deny", scope?: "once" | "chat") => void;
	undo: (key: string) => void;
	/** Cancel every open window (logout): returns how many were cancelled — they are never sent. */
	cancelAll: () => number;
	/** Drop what belongs to rows that left the inbox list (decided on the card, expired): never sent. */
	prune: (liveKeys: ReadonlySet<string>) => void;
};

/** The inbox decision state and its undo windows; `onChanged` re-reads the inbox after a send. */
export function useInboxDecisions(
	onChanged: () => void,
	onUnauthorized: () => void,
): InboxDecisions {
	const [windows, setWindows] = useState<readonly PendingDecision[]>([]);
	const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
	const [sent, setSent] = useState<Readonly<Record<string, string>>>({});
	const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});
	const [now, setNow] = useState(() => Date.now());
	const changedRef = useRef(onChanged);
	changedRef.current = onChanged;
	const unauthorizedRef = useRef(onUnauthorized);
	unauthorizedRef.current = onUnauthorized;
	const sendRef = useRef<(decision: PendingDecision) => Promise<void>>(async () => {});
	sendRef.current = async (decision) => {
		const key = decision.key;
		const dropSending = () =>
			setSending((previous) => {
				const next = new Set(previous);
				next.delete(key);
				return next;
			});
		try {
			const after = await api.decideApproval(
				decision.approval.bot,
				decision.approval.conversation,
				decision.approval.id,
				decision.decision,
				decision.scope,
			);
			dropSending();
			setSent((previous) => ({ ...previous, [key]: sentLabel(after, decision.decision) }));
			changedRef.current();
		} catch (cause) {
			dropSending();
			if (cause instanceof UnauthorizedError) unauthorizedRef.current();
			else
				setProblems((previous) => ({
					...previous,
					[key]: cause instanceof Error ? cause.message : String(cause),
				}));
		}
	};
	const queue = useRef<UndoQueue | undefined>(undefined);
	if (queue.current === undefined) {
		queue.current = createUndoQueue((decision) => {
			setWindows(queue.current?.pending() ?? []);
			setSending((previous) => new Set(previous).add(decision.key));
			void sendRef.current(decision);
		});
	}
	const windowsOpen = windows.length > 0;
	useEffect(() => {
		if (!windowsOpen) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [windowsOpen]);
	// A pending decision must not die silently with the tab: the browser asks before unloading.
	useEffect(() => {
		if (!windowsOpen) return;
		const warn = (event: BeforeUnloadEvent): void => {
			event.preventDefault();
		};
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [windowsOpen]);
	const sync = useCallback(() => setWindows(queue.current?.pending() ?? []), []);
	const decide = useCallback(
		(item: NeedsYouItem, decision: "allow" | "deny", scope?: "once" | "chat"): void => {
			const approval = rowApproval(item);
			if (approval === undefined) return;
			const key = itemKey(item);
			if (sending.has(key)) return;
			// A retry starts clean: the last failure's words go with the new window.
			setProblems((previous) => {
				if (previous[key] === undefined) return previous;
				const next = { ...previous };
				delete next[key];
				return next;
			});
			queue.current?.start({
				key,
				decision,
				...(scope !== undefined ? { scope } : {}),
				approval,
				at: Date.now(),
			});
			sync();
		},
		[sending, sync],
	);
	const undo = useCallback(
		(key: string): void => {
			queue.current?.undo(key);
			sync();
		},
		[sync],
	);
	const cancelAll = useCallback((): number => {
		const pending = queue.current?.pending() ?? [];
		for (const decision of pending) queue.current?.undo(decision.key);
		if (pending.length > 0) sync();
		return pending.length;
	}, [sync]);
	const prune = useCallback(
		(liveKeys: ReadonlySet<string>): void => {
			for (const decision of queue.current?.pending() ?? []) {
				if (!liveKeys.has(decision.key)) queue.current?.undo(decision.key);
			}
			sync();
			setSending((previous) => new Set([...previous].filter((key) => liveKeys.has(key))));
			setSent((previous) =>
				Object.fromEntries(Object.entries(previous).filter(([key]) => liveKeys.has(key))),
			);
			setProblems((previous) =>
				Object.fromEntries(Object.entries(previous).filter(([key]) => liveKeys.has(key))),
			);
		},
		[sync],
	);
	return { windows, sending, sent, problems, now, decide, undo, cancelAll, prune };
}
