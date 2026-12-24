// Polled bot list state, active bot selection, import payload handoff, and avatar/move merges.
import {
	type Dispatch,
	type SetStateAction,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { createAvatarChanges } from "./avatar-changes.ts";
import { type BotMoves, createBotMoves } from "./bot-moves.ts";
import { browserImportStorage, type ImportStorage, peekImport } from "./import-link.ts";
import type { SyncBus } from "./useSyncStream.ts";

export interface BotListState {
	bots: BotInfo[] | undefined;
	botsPollId: number;
	latestBotsPollId: () => number;
	setBots: Dispatch<SetStateAction<BotInfo[] | undefined>>;
	selected: string | undefined;
	setSelected: Dispatch<SetStateAction<string | undefined>>;
	now: number;
	error: string | undefined;
	setError: Dispatch<SetStateAction<string | undefined>>;
	importPayload: string | undefined;
	setImportPayload: Dispatch<SetStateAction<string | undefined>>;
	importStorage: ImportStorage | undefined;
	avatarChanges: ReturnType<typeof createAvatarChanges<BotInfo>>;
	botMoves: BotMoves;
}

/** Sync the bot list via `/api/sync/stream` (with 4s polling fallback when offline), keeping avatars, moves, and import handoff intact. */
export function useBotList(options: {
	signedOut: "expired" | "logout" | undefined;
	expired: () => void;
	onProblem: (message: string) => void;
	onAnnounce: (text: string) => void;
	sync?: SyncBus;
}): BotListState {
	const { signedOut, expired, onProblem, onAnnounce, sync } = options;
	const [bots, setBots] = useState<BotInfo[] | undefined>();
	const [botsPollId, setBotsPollId] = useState(0);
	const pollSeq = useRef(0);
	const appliedPoll = useRef(0);
	const latestBotsPollId = useCallback(() => pollSeq.current, []);
	const [selected, setSelected] = useState<string | undefined>();
	const [now, setNow] = useState(() => Date.now());
	const [error, setError] = useState<string | undefined>();
	/**
	 * The payload a published link handed over (docs/share-plan.md D5, slice S5). It waits in this tab's sessionStorage
	 * until a session proves itself (`bots` loading is that proof), and then the ordinary import dialog opens once.
	 */
	const [importPayload, setImportPayload] = useState<string | undefined>();
	const importStorage = useMemo(() => browserImportStorage(), []);
	/** The tab's stored payload is read ONCE (a dismissed dialog must not reopen on the next poll). */
	const importPeeked = useRef(false);

	const callbacksRef = useRef({ onProblem, onAnnounce });
	callbacksRef.current = { onProblem, onAnnounce };

	// The info pane's avatar changes: shown at once, saved one at a time per bot (avatar-changes.ts); the poll below goes through it.
	const avatarChanges = useMemo(
		() =>
			createAvatarChanges<BotInfo>({
				save: async (slug, avatar) => (await api.patchBot(slug, { avatar })).bot,
				send: async (slug, image) => (await api.uploadAvatar(slug, image)).bot,
				show: (slug, look) =>
					setBots((previous) =>
						previous?.map((bot) =>
							bot.slug === slug ? { ...bot, avatar: look.avatar, avatarImage: look.image } : bot,
						),
					),
				saved: (_slug, saved) =>
					setBots((previous) => previous?.map((bot) => (bot.slug === saved.slug ? saved : bot))),
			}),
		[],
	);

	// Move up / down / left / right (docs/grok-parity-plan.md §8 item 6): shown at once, PATCHed, the list read again.
	const listNow = useRef<BotInfo[] | undefined>(undefined);
	listNow.current = bots;
	const botMoves = useMemo(
		() =>
			createBotMoves({
				list: () => listNow.current,
				set: setBots,
				patch: (slug, body) => api.patchBot(slug, body),
				fetch: async () => {
					const since = avatarChanges.clock();
					return avatarChanges.merge(await api.bots(), since);
				},
				name: displayName,
				problem: (message) => callbacksRef.current.onProblem(message),
				expired,
				announce: (text) => callbacksRef.current.onAnnounce(text),
			}),
		[avatarChanges, expired],
	);

	const refreshRef = useRef<() => void>(() => {});
	const syncLive = sync?.live === true;
	const syncSubscribe = sync?.subscribe;

	useEffect(() => {
		if (signedOut) return;
		let live = true;
		let inFlight = false;
		let rerun = false;
		const refresh = async (): Promise<void> => {
			if (document.hidden) return;
			if (inFlight) {
				rerun = true;
				return;
			}
			inFlight = true;
			const pollId = ++pollSeq.current;
			try {
				// A bot whose avatar is being saved (or was, while this request ran) keeps the avatar on screen.
				const since = avatarChanges.clock();
				const epoch = botMoves.epoch();
				const fetched = await api.bots();
				// A move that settled while this request ran makes it stale (the next poll is fresh); one still in flight keeps its order.
				if (!live || epoch !== botMoves.epoch() || pollId < appliedPoll.current) return;
				appliedPoll.current = pollId;
				const list = avatarChanges.merge(botMoves.keep(fetched), since);
				setBots(list);
				setBotsPollId(pollId);
				setNow(Date.now());
				setError(undefined);
				// The list answering IS the session (D5, slice S5): a payload the import page left in this tab opens the
				// ordinary dialog now — once; dismissing it forgets the payload, so no reload reopens it.
				if (!importPeeked.current) {
					importPeeked.current = true;
					const kept = peekImport(importStorage);
					if (kept !== undefined) setImportPayload(kept);
				}
				// A bot that is gone (deleted from another tab or the CLI) is not kept open: back to the primary bot.
				setSelected((current) =>
					current && list.some((bot) => bot.slug === current)
						? current
						: (list.find((bot) => bot.primary) ?? list[0])?.slug,
				);
			} catch (cause) {
				if (!live) return;
				if (cause instanceof UnauthorizedError) expired();
				else setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				inFlight = false;
				if (live && rerun) {
					rerun = false;
					void refresh();
				}
			}
		};
		refreshRef.current = () => void refresh();
		void refresh();
		const nowTimer = setInterval(() => setNow(Date.now()), 60_000);
		return () => {
			live = false;
			clearInterval(nowTimer);
		};
	}, [signedOut, expired, avatarChanges, botMoves, importStorage]);

	useEffect(() => {
		if (signedOut || !syncSubscribe) return;
		return syncSubscribe("bots", () => refreshRef.current());
	}, [signedOut, syncSubscribe]);

	useEffect(() => {
		if (signedOut || syncLive) return;
		const onVisible = (): void => {
			if (!document.hidden) refreshRef.current();
		};
		const timer = setInterval(() => refreshRef.current(), 4000);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [signedOut, syncLive]);

	return {
		bots,
		botsPollId,
		latestBotsPollId,
		setBots,
		selected,
		setSelected,
		now,
		error,
		setError,
		importPayload,
		setImportPayload,
		importStorage,
		avatarChanges,
		botMoves,
	};
}
