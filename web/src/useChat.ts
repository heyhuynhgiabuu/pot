// One bot's chat state in React: the SSE stream feeds the pure reducers of state.ts; older history is paged in.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, UnauthorizedError } from "./api.ts";
import { jobEntriesChanged } from "./job-poll.ts";
import {
	applyNewestPage,
	applyOlderPage,
	applyReactions,
	applyRefresh,
	applySnapshot,
	applyUpdate,
	type ChatState,
	emptyChat,
} from "./state.ts";
import { openStream, type StreamStatus } from "./stream.ts";

/** One "load older" click fetches pages until this many new entries arrived (or history ends / MAX_PAGES). */
const WANT_ENTRIES = 20;
const MAX_PAGES = 10;

export type Chat = {
	chat: ChatState;
	status: StreamStatus;
	error: string | undefined;
	loadingOlder: boolean;
	loadOlder(): Promise<void>;
	/** Toggle one of the five fixed reactions on message `id` (P3a): the server's list is applied to the timeline. */
	react(id: number, emoji: string): Promise<void>;
	/** Read the newest page again: what the stream does not carry (a card a new message cancelled, an expired one) shows. */
	refresh(): Promise<void>;
};

export function useChat(
	slug: string,
	onUnauthorized: () => void,
	onJobsChanged?: () => void,
	initial?: ChatState,
): Chat {
	const [chat, setChat] = useState<ChatState>(() => initial ?? emptyChat());
	const [status, setStatus] = useState<StreamStatus>("connecting");
	const [error, setError] = useState<string | undefined>();
	const [loadingOlder, setLoadingOlder] = useState(false);
	const state = useRef<ChatState>(chat);
	const epoch = useRef(0);
	const paging = useRef(false);
	const unauthorized = useRef(onUnauthorized);
	unauthorized.current = onUnauthorized;
	const jobsChanged = useRef(onJobsChanged);
	jobsChanged.current = onJobsChanged;

	const apply = useCallback((change: (previous: ChatState) => ChatState) => {
		state.current = change(state.current);
		setChat(state.current);
	}, []);

	const fail = useCallback((cause: unknown) => {
		if (cause instanceof UnauthorizedError) unauthorized.current();
		else setError(cause instanceof Error ? cause.message : String(cause));
	}, []);

	useEffect(() => {
		const mine = ++epoch.current;
		apply(() => emptyChat());
		setError(undefined);
		setStatus("connecting");
		paging.current = false;
		setLoadingOlder(false);

		// A gap (more happened than the stream window holds): the newest page replaces the hole.
		// Retried with backoff (1, 2, 4, 8 s): a failed refetch would otherwise leave the hole with no "Load older".
		const refetch = async (): Promise<void> => {
			for (let attempt = 0; epoch.current === mine; attempt++) {
				try {
					const page = await api.messages(slug);
					if (epoch.current === mine) apply((previous) => applyNewestPage(previous, page));
					return;
				} catch (cause) {
					if (epoch.current !== mine) return;
					if (cause instanceof UnauthorizedError || attempt >= 4) {
						fail(cause);
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
				}
			}
		};
		const close = openStream(slug, {
			cursor: () => state.current.cursor,
			onSnapshot(event, eventId) {
				if (epoch.current !== mine) return;
				apply((previous) => applySnapshot(previous, event, eventId));
				if (jobEntriesChanged(event.entries)) jobsChanged.current?.();
				if (state.current.needsRefetch) void refetch();
			},
			onUpdate(event, eventId) {
				if (epoch.current !== mine) return;
				apply((previous) => applyUpdate(previous, event, eventId));
				if (jobEntriesChanged(event.entries)) jobsChanged.current?.();
			},
			onStatus(next) {
				if (epoch.current === mine) setStatus(next);
			},
			onUnauthorized() {
				if (epoch.current === mine) unauthorized.current();
			},
		});
		return () => {
			epoch.current++;
			close();
		};
	}, [slug, apply, fail]);

	const loadOlder = useCallback(async (): Promise<void> => {
		if (paging.current) return;
		const mine = epoch.current;
		paging.current = true;
		setLoadingOlder(true);
		setError(undefined);
		try {
			let added = 0;
			for (let pages = 0; pages < MAX_PAGES; pages++) {
				const before = state.current.nextBefore;
				if (before === undefined) break;
				const page = await api.messages(slug, before);
				if (epoch.current !== mine) return;
				const size = state.current.entries.length;
				apply((previous) => applyOlderPage(previous, before, page));
				added += state.current.entries.length - size;
				// A short or empty page with `nextBefore` still set is not the end: keep paging.
				if (added >= WANT_ENTRIES || state.current.nextBefore === before) break;
			}
		} catch (cause) {
			if (epoch.current === mine) fail(cause);
		} finally {
			if (epoch.current === mine) {
				paging.current = false;
				setLoadingOlder(false);
			}
		}
	}, [slug, apply, fail]);

	// A reaction is a document, not an entry: the live stream does not carry it, so the API's reply is applied here
	// (the next timeline load and a stream snapshot embed the same list: `GET …/messages`). A failure throws: the chat
	// shows its own one-line notice, as a failed send does (this is not a broken transcript).
	const react = useCallback(
		async (id: number, emoji: string): Promise<void> => {
			const mine = epoch.current;
			const { reactions } = await api.react(slug, id, emoji);
			if (epoch.current === mine) apply((previous) => applyReactions(previous, id, reactions));
		},
		[slug, apply],
	);

	// A background read: a failure is silent (the next trigger asks again); only a lost session matters.
	const refresh = useCallback(async (): Promise<void> => {
		const mine = epoch.current;
		try {
			const page = await api.messages(slug);
			if (epoch.current === mine) apply((previous) => applyRefresh(previous, page));
		} catch (cause) {
			if (cause instanceof UnauthorizedError && epoch.current === mine) unauthorized.current();
		}
	}, [slug, apply]);

	return { chat, status, error, loadingOlder, loadOlder, react, refresh };
}
