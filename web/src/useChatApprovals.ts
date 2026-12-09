// Approval card tracking, live announcements, expiry timers, and pending list sync for a bot chat.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalInfo } from "./api.ts";
import {
	type ApprovalAnnouncement,
	approvalCardId,
	cardKey,
	EXPIRY_SLACK_MS,
	nextApprovalAnnouncement,
	nextExpiry,
	stripCards,
} from "./approvals.ts";
import type { buildTimeline } from "./turns.ts";
import type { Chat as ChatHandle } from "./useChat.ts";

/** Track approval cards in view and in the dock strip, announce live arrivals, and keep expiry/pending state synced. */
export function useChatApprovals(options: {
	slug: string;
	botName: string;
	chat: ChatHandle["chat"];
	timeline: ReturnType<typeof buildTimeline>;
	pending: readonly ApprovalInfo[] | undefined;
	onApprovalsChanged: (() => void) | undefined;
	refresh: () => Promise<void>;
}): {
	pendingInView: ApprovalInfo[];
	strip: ApprovalInfo[];
	jobApprovals: Map<string, string>;
	announcement: string;
} {
	const { slug, botName, chat, timeline, pending, onApprovalsChanged, refresh } = options;

	// Keyed by `conversation:id`: ids are unique per conversation only, so a room's `a1` and this chat's `a1` are
	// different cards. Each card's DTO carries its own conversation.
	const cardsInView = useMemo(
		() =>
			new Map(
				timeline.flatMap((item) =>
					item.type === "approval" ? [[cardKey(item.approval), item.approval]] : [],
				),
			),
		[timeline],
	);
	const pendingInView = useMemo(
		() => [...cardsInView.values()].filter((card) => card.status === "pending"),
		[cardsInView],
	);
	const viewKey = pendingInView.map(cardKey).join(",");
	const viewRef = useRef(pendingInView);
	viewRef.current = pendingInView;
	const [announcement, setAnnouncement] = useState<ApprovalAnnouncement>(undefined);
	const knownCards = useRef<Set<string> | undefined>(undefined);
	// A card raised: the sidebar's list is read now, and a card that arrives live (not in the loaded history) is announced.
	// biome-ignore lint/correctness/useExhaustiveDependencies: viewKey is the trigger; the cards are read from the ref
	useEffect(() => {
		if (!chat.loaded) return;
		if (viewRef.current.length > 0) onApprovalsChanged?.();
		const known = knownCards.current;
		knownCards.current = new Set(viewRef.current.map(cardKey));
		// The last card this chat held is gone from the view (decided, cancelled, expired): the inbox's list may have changed too.
		if (known !== undefined && known.size > 0 && viewRef.current.length === 0)
			onApprovalsChanged?.();
		const view = viewRef.current;
		setAnnouncement((current) => nextApprovalAnnouncement(botName, current, known, view));
	}, [viewKey, chat.loaded]);

	const boundary = useMemo(
		() =>
			chat.entries.findLast((entry) => entry.kind === "user" || entry.kind === "reset")?.id ?? 0,
		[chat.entries],
	);
	const seenBoundary = useRef<number | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the boundary is the trigger
	useEffect(() => {
		if (!chat.loaded) return;
		const before = seenBoundary.current;
		seenBoundary.current = boundary;
		if (before === undefined || before === boundary || viewRef.current.length === 0) return;
		// The server expires and cancels on read of the pending list, then the page shows the status.
		void refresh();
		onApprovalsChanged?.();
	}, [boundary, chat.loaded]);

	const strip = stripCards(pending ?? [], slug, new Set(cardsInView.keys()));
	const jobApprovals = new Map<string, string>();
	for (const card of [...pendingInView, ...strip])
		if (card.jobId && !jobApprovals.has(card.jobId))
			jobApprovals.set(card.jobId, approvalCardId(card));
	const expiry = nextExpiry([...pendingInView, ...strip]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: expiry is the trigger
	useEffect(() => {
		if (expiry === undefined) return;
		const wait = Math.min(2 ** 31 - 1, Math.max(0, expiry - Date.now()) + EXPIRY_SLACK_MS);
		// The pending list is read first: that read is what expires a card on the server.
		const timer = setTimeout(() => {
			onApprovalsChanged?.();
		}, wait);
		return () => clearTimeout(timer);
	}, [expiry]);

	// The pending list changed: a card this chat shows as pending that is not on it has been decided, cancelled or has expired.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the list is the trigger
	useEffect(() => {
		if (pending === undefined) return;
		const waiting = new Set(pending.map(cardKey));
		if (viewRef.current.some((card) => !waiting.has(cardKey(card)))) void refresh();
	}, [pending]);

	return { pendingInView, strip, jobApprovals, announcement: announcement?.text ?? "" };
}
