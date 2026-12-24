// Needs you inbox polling, owner timezone fetch, undo pruning, and active-job sync.
import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type ApprovalInfo,
	api,
	type DeskList,
	type NeedsYouList,
	UnauthorizedError,
} from "./api.ts";
import { APPROVALS_POLL_MS, waitingBots } from "./approvals.ts";
import { inboxWakeDelay, liveInboxKeys } from "./inbox.ts";
import { activeJobsFell } from "./job-poll.ts";
import type { Loaded } from "./Panels.tsx";
import type { Place } from "./settings.ts";
import { type InboxDecisions, useInboxDecisions } from "./useInboxDecisions.ts";
import { useJobResource } from "./useJobs.ts";
import type { SyncBus } from "./useSyncStream.ts";

export interface InboxPollingState {
	ownerZone: string | undefined;
	setOwnerZone: Dispatch<SetStateAction<string | undefined>>;
	inbox: Loaded<NeedsYouList>;
	desk: Loaded<DeskList>;
	pending: readonly ApprovalInfo[] | undefined;
	onApprovalsChanged: () => void;
	inboxDecisions: InboxDecisions;
	waiting: ReadonlySet<string>;
}

/** Poll the Needs you inbox, fetch the owner timezone, prune undo windows, and reload on job count or inbox entry. */
export function useInboxPolling(options: {
	signedOut: "expired" | "logout" | undefined;
	expired: () => void;
	activeJobsData: number | undefined;
	page: Place["page"];
	sync?: SyncBus;
}): InboxPollingState {
	const { signedOut, expired, activeJobsData, page, sync } = options;

	// The "Needs you" inbox (issue 29): ONE read of every pending ask of every bot — approval cards and needs-you jobs.
	// The chat asks again through `onApprovalsChanged` (SSE approval/job events of the open bot), a change of the global
	// job count asks too, and the loop re-reads every APPROVALS_POLL_MS while the tab is visible. `pending` (the cards
	// every chat's strip and the sidebar's "Waiting for your OK" read) is derived from the same list, so the two never disagree.
	// The owner's timezone (the one routines use): the snooze menu's "Tomorrow 9:00" is the owner's morning, wherever
	// the browser is (issue 31).
	const [ownerZone, setOwnerZone] = useState<string | undefined>();
	useEffect(() => {
		if (signedOut) return;
		let stopped = false;
		api
			.timezone()
			.then((info) => {
				if (!stopped) setOwnerZone((current) => current ?? info.timezone);
			})
			.catch((cause: unknown) => {
				if (cause instanceof UnauthorizedError) expired();
			});
		return () => {
			stopped = true;
		};
	}, [signedOut, expired]);

	const inbox = useJobResource<NeedsYouList>(
		!signedOut ? "needs-you" : undefined,
		api.needsYou,
		{
			kind: "dynamic",
			ms: (data, polling) =>
				inboxWakeDelay(data, Date.now(), polling ? APPROVALS_POLL_MS : undefined),
			retryMs: APPROVALS_POLL_MS,
		},
		expired,
		sync ? { bus: sync, topic: "inbox" } : undefined,
	);

	const desk = useJobResource<DeskList>(
		!signedOut ? "desk" : undefined,
		api.desk,
		{ kind: "every", ms: APPROVALS_POLL_MS },
		expired,
		sync ? { bus: sync, topic: "desk" } : undefined,
	);

	// Every undecided card, snoozed ones included: the chat's strips and jump targets must still find them. The
	// "waiting" surfaces (badge, counts) read `items` only — a snooze leaves those.
	const pending = useMemo(() => {
		if (inbox.data === undefined) return undefined;
		return [
			...inbox.data.items.flatMap((item) => (item.kind === "approval" ? [item.approval] : [])),
			...inbox.data.snoozed.flatMap((entry) =>
				entry.item.kind === "approval" ? [entry.item.approval] : [],
			),
		];
	}, [inbox.data]);

	const waitingItems = useMemo(
		() => inbox.data?.items.flatMap((item) => (item.kind === "approval" ? [item.approval] : [])),
		[inbox.data],
	);
	const onApprovalsChanged = useCallback(() => inbox.reload(), [inbox.reload]);

	// The undo windows live HERE, not in the inbox page: a toast keeps Undo reachable after leaving the page, and logout
	// (or an expired session) cancels what is still waiting before it can be sent.
	const inboxDecisions = useInboxDecisions(onApprovalsChanged, expired);

	// A request that leaves both lists (decided, expired, cancelled elsewhere) takes its window, "Sent" and problem with it.
	useEffect(() => {
		if (inbox.data === undefined) return;
		inboxDecisions.prune(liveInboxKeys(inbox.data));
	}, [inbox.data, inboxDecisions.prune]);

	// The first run only repeats the count the inbox's own first read covered; a later change is what can add a row.
	const jobsCounted = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a job-count change is when the inbox's list can change; the body only reloads
	useEffect(() => {
		if (!jobsCounted.current) {
			jobsCounted.current = true;
			return;
		}
		inbox.reload();
	}, [activeJobsData, inbox.reload]);

	// Desk reloads whenever the active-job count drops (a job finished or stopped).
	const prevActiveJobs = useRef<number | undefined>(undefined);
	useEffect(() => {
		const previous = prevActiveJobs.current;
		prevActiveJobs.current = activeJobsData;
		if (activeJobsFell(previous, activeJobsData)) desk.reload();
	}, [activeJobsData, desk.reload]);

	// Entering the inbox reads fresh: what changed while another page was open shows at once, not at the next tick.
	useEffect(() => {
		if (page === "inbox") inbox.reload();
	}, [page, inbox.reload]);

	const waiting = useMemo(() => waitingBots(waitingItems ?? []), [waitingItems]);

	return {
		ownerZone,
		setOwnerZone,
		inbox,
		desk,
		pending,
		onApprovalsChanged,
		inboxDecisions,
		waiting,
	};
}
