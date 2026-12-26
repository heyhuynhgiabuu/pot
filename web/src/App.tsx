// The app shell (docs/design.md §1, docs/settings-design.md): the sidebar (bots) and the chat (one column), with the
// Settings dialog over them while it is open (the chat stays on screen behind the dimmed backdrop, so its draft, scroll
// position and live stream are where the user left them). State that crosses them lives here: the bot list (polled), the
// open bot, where the user is (the location hash: chat or a Settings page), the New bot dialog and the per-browser "last
// seen" of each bot (unread dots).
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserStatusView } from "../../src/shared/browser.ts";
import { attentionBadgeCount } from "../../src/shared/program-status.ts";
import { Alert } from "./Alert.tsx";
import {
	type ApprovalInfo,
	api,
	type BotInfo,
	type NeedsYouItem,
	type SearchMessageHit,
	UnauthorizedError,
} from "./api.ts";
import { syncAppBadge } from "./app-badge.ts";
import { displayName, type StoredAvatar, shownAvatar } from "./avatar.ts";
import { lookOf } from "./avatar-changes.ts";
import { Chat } from "./Chat.tsx";
import { DESK_LOAD_FAILED_MESSAGE, DESK_NOT_FOUND_MESSAGE, settleOpenEntry } from "./desk.ts";
import { focusChatHeadingIfLost } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { AvatarImagesContext, AvatarsContext, Icon, PrimaryContext } from "./icons.tsx";
import { browserImportStorage } from "./import-link.ts";
import { importResultNotice } from "./import-notice.ts";
import { cancelledNotice, itemKey, replyCancelledNotice } from "./inbox.ts";
import { isMacPlatform } from "./info-pane.ts";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { NavDotContext, NavToggle } from "./NavToggle.tsx";
import { hasNavDot } from "./nav-dot.ts";
import { noticeDismissal } from "./notice.ts";
import { clearReturn, peekReturn, takeLaunchBot } from "./oauth-callback.ts";
import type { OpenTarget } from "./open-target.ts";
import { isPasskeyBrowserSupported, signInWithPasskey } from "./passkey-signin.ts";
import { type RoomInfo, roleOf, roomFailures, roomsMayHaveNewCards } from "./rooms.ts";
import { activeCount } from "./running.ts";
import { Sidebar } from "./Sidebar.tsx";
import { roomSeenTarget } from "./seen-report.ts";
import { inSettings } from "./settings.ts";
import { shortcutBots } from "./shortcuts.ts";
import type { AttachmentDto, ChatState } from "./state.ts";
import {
	dismissAllNotifications,
	onSwPushReceived,
	reconcileApprovalNotifications,
} from "./sw-bridge.ts";
import { formatTabTitle } from "./tab-title.ts";
import { buildTimeline, type Turn } from "./turns.ts";
import { UndoToasts } from "./UndoToasts.tsx";
import { useBotList } from "./useBotList.ts";
import { useChat } from "./useChat.ts";
import { useConnectedApps } from "./useConnectedApps.ts";
import { closeDrawer, useDrawerEscape } from "./useDrawerEscape.ts";
import { useHashRoute } from "./useHashRoute.ts";
import { useInboxPolling } from "./useInboxPolling.ts";
import { useInfoPane } from "./useInfoPane.ts";
import { useJobCount, useJobs } from "./useJobs.ts";
import { platformName, useKeyboardShortcuts } from "./useKeyboardShortcuts.ts";
import { usePushNotifications } from "./usePushNotifications.ts";
import { useRoom } from "./useRoom.ts";
import { useRoomList } from "./useRoomList.ts";
import { useSeen } from "./useSeen.ts";
import { useSeenSync } from "./useSeenSync.ts";
import { useSidebarLayout } from "./useSidebarLayout.ts";
import { type SyncBus, useSyncStream } from "./useSyncStream.ts";
import { useVisualViewport } from "./useVisualViewport.ts";
import { useWide } from "./useWide.ts";

const [Settings, resetSettings] = lazyScreen(() =>
	import("./Settings.tsx").then((m) => m.Settings),
);
const [ConnectAppsDialog, resetConnectApps] = lazyScreen(() =>
	import("./ConnectApps.tsx").then((m) => m.ConnectAppsDialog),
);
const [BrowserPane, resetBrowserPane] = lazyScreen(() =>
	import("./BrowserPane.tsx").then((m) => m.BrowserPane),
);
const [Inbox, resetInbox] = lazyScreen(() => import("./Inbox.tsx").then((m) => m.Inbox));
const [NeedsYouCard, resetNeedsYouCard] = lazyScreen(() =>
	import("./NeedsYouCard.tsx").then((m) => m.NeedsYouCard),
);
const [RoomChat, resetRoomChat] = lazyScreen(() =>
	import("./RoomChat.tsx").then((m) => m.RoomChat),
);
const [BotInfoPane, resetBotInfoPane] = lazyScreen(() =>
	import("./InfoPane.tsx").then((m) => m.BotInfoPane),
);
const [ShortcutsDialog, resetShortcuts] = lazyScreen(() =>
	import("./ShortcutsDialog.tsx").then((m) => m.ShortcutsDialog),
);
const [ImportLink, resetImportLink] = lazyScreen(() =>
	import("./ImportLink.tsx").then((m) => m.ImportLink),
);
const [NewBotDialog, resetNewBot] = lazyScreen(() =>
	import("./NewBot.tsx").then((m) => m.NewBotDialog),
);
const [CommandPalette, resetPalette] = lazyScreen(() =>
	import("./CommandPalette.tsx").then((m) => m.CommandPalette),
);
const [NewRoom, resetNewRoom] = lazyScreen(() => import("./NewRoom.tsx").then((m) => m.NewRoom));
const [RoomInfoPane, resetRoomInfoPane] = lazyScreen(() =>
	import("./InfoPane.tsx").then((m) => m.RoomInfoPane),
);

function hostOf(raw: string): string {
	if (!raw) return "";
	try {
		return new URL(raw).hostname;
	} catch {
		return "";
	}
}

function itemTarget(item: NeedsYouItem): string {
	if (item.kind === "job") return item.job.bot;
	return item.approval.room !== undefined ? roomSeenTarget(item.approval.room) : item.approval.bot;
}

export function SignedOut({
	loggedOut,
	notice,
	onDismissNotice,
}: {
	loggedOut: boolean;
	/** A parting note (e.g. waiting inbox decisions cancelled on sign-out) — the shell's Notice is gone with it. */
	notice?: string;
	onDismissNotice?: () => void;
}) {
	const [token, setToken] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [passkeyBusy, setPasskeyBusy] = useState(false);
	const [canPasskey, setCanPasskey] = useState(false);
	const [error, setError] = useState<string | undefined>();

	useEffect(() => {
		setCanPasskey(isPasskeyBrowserSupported());
	}, []);

	const runPasskey = async (): Promise<void> => {
		if (passkeyBusy || submitting) return;
		setPasskeyBusy(true);
		setError(undefined);
		const result = await signInWithPasskey();
		if (result.ok) {
			window.location.replace("/");
			return;
		}
		setPasskeyBusy(false);
		switch (result.code) {
			case "none":
				setError(
					tr(
						"No passkey is registered for this address yet. Sign in with a token first, then add one in Settings.",
					),
				);
				break;
			case "rate_limited":
				setError(tr("Too many sign-in attempts. Wait a minute and try again."));
				break;
			case "unsupported":
				setError(tr("Open Pot over HTTPS or localhost (not 127.0.0.1) to use a passkey."));
				break;
			case "cancelled":
				break;
			default:
				setError(tr("Passkey sign-in failed. Try again or paste a sign-in token."));
				break;
		}
	};

	const submit = async (event: React.FormEvent<HTMLFormElement>): Promise<void> => {
		event.preventDefault();
		const trimmed = token.trim();
		if (!trimmed || submitting || passkeyBusy) return;
		setSubmitting(true);
		setError(undefined);
		try {
			// Use fetch (not a native HTML form POST): `/` sends `Referrer-Policy: no-referrer`, so a native form
			// submission would send `Origin: null` and be refused by the server's CSRF Origin check.
			const res = await fetch("/signin", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token: trimmed }).toString(),
			});
			if (res.ok) {
				window.location.replace("/");
				return;
			}
			if (res.status === 429) {
				setError(tr("Too many sign-in attempts. Wait a minute and try again."));
				return;
			}
			setError(
				tr("That token is invalid, expired, or already used. Run pot login for a fresh one."),
			);
		} catch {
			setError(tr("Couldn't reach Pot. Try again."));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<main className="signed-out">
			<h1>Pot</h1>
			{notice ? <Notice message={notice} onDismiss={onDismissNotice ?? (() => {})} /> : null}
			<p>
				{loggedOut ? tr("You signed out.") : tr("You are not signed in (or the session expired).")}
			</p>
			<p>
				{tr("Run ")}
				<code>pot login</code>
				{tr(" (or ")}
				<code>npm run login</code>
				{tr(
					") on the host computer for a fresh one-time link or token without restarting, or copy a token from Settings on a signed-in device.",
				)}
			</p>
			{canPasskey ? (
				<div className="signed-out-passkey">
					<button
						type="button"
						className="primary"
						aria-disabled={passkeyBusy || submitting || undefined}
						aria-busy={passkeyBusy}
						onClick={() => void runPasskey()}
					>
						{passkeyBusy ? tr("Signing in…") : tr("Sign in with passkey")}
					</button>
				</div>
			) : null}
			<form className="signed-out-form" onSubmit={(event) => void submit(event)}>
				<input
					type="text"
					name="token"
					value={token}
					onChange={(event) => setToken(event.target.value)}
					placeholder={tr("Paste sign-in token or link")}
					aria-label={tr("Sign-in token")}
					autoComplete="off"
					autoCapitalize="off"
					spellCheck={false}
					disabled={submitting || passkeyBusy}
					required
				/>
				<button
					type="submit"
					className={canPasskey ? "ghost" : "primary"}
					disabled={submitting || passkeyBusy || !token.trim()}
				>
					{submitting ? tr("Signing in…") : tr("Sign in")}
				</button>
			</form>
			{error ? <Alert message={error} live /> : null}
		</main>
	);
}

/** One bot's column: its chat over the info pane's job list, with the timeline built here from the bot list's display names. */
export function Workspace(props: {
	openEntry?: { id: number; fallbackId?: number; nonce: number };
	onEntryNotFound?: () => void;
	onEntryLoadFailed?: () => void;
	onEntryTooFar?: () => void;
	onEntrySettled?: (nonce: number) => void;
	onSeenAcknowledged?: (target: string, entryId: number) => void;
	onUnreadCleared?: (target: string) => void;
	/** The Needs you inbox's jump to an approval card (issue 29): `conversation:id` of the card to scroll to and focus. */
	openCard?: { conversation: number; id: string; nonce: number };
	onOpenEntry: (id: number) => void;
	onJobCountChanged: () => void;
	bots?: BotInfo[];
	bot: BotInfo;
	onOpenSites: () => void;
	onOpenNav: () => void;
	onBusy: (slug: string, busy: boolean) => void;
	onUnauthorized: () => void;
	onChanged: (bot: BotInfo) => void;
	/** The info pane (open state is App's, one per browser) and the avatar save it needs. */
	infoOpen: boolean;
	onInfo: (open: boolean, moveFocus?: boolean) => void;
	/** Optional controlled Live Browser Side Pane open state (lifted to App for ⌘⌥B / Ctrl+Alt+B). */
	browserOpen?: boolean;
	onBrowserOpen?: (open: boolean) => void;
	onAvatar: (bot: BotInfo, avatar: StoredAvatar | null) => Promise<void>;
	onUpload: (bot: BotInfo, image: Blob) => Promise<void>;
	onProblem: (message: string) => void;
	/** The cards still waiting (all bots) and the way to read them again. */
	pending: readonly ApprovalInfo[] | undefined;
	onApprovalsChanged: () => void;
	/** Open Connect apps at `server` (from a `connect:` card). */
	onConnectApp?: (server: string) => void;
	/** Initial chat state for SSR wiring tests (`useChat` starts from it). */
	initialChat?: ChatState;
	onHandoff?: (slug: string, active: boolean) => void;
	onHiddenDone?: () => void;
	onHiddenError?: () => void;
	onClearHiddenStatus?: () => void;
	sync?: SyncBus;
}) {
	const { bot, onOpenSites, onOpenNav, onBusy, onUnauthorized, infoOpen, onInfo, sync } = props;
	const jobs = useJobs(bot.slug, onUnauthorized, sync);
	const jobsChanged = () => {
		jobs.reload();
		props.onJobCountChanged();
	};
	const handle = useChat(bot.slug, onUnauthorized, jobsChanged, props.initialChat);
	const { entries, live } = handle.chat;
	const botNames = useMemo(
		() => new Map(props.bots?.map((one) => [one.slug, displayName(one)])),
		[props.bots],
	);
	const timeline = useMemo(() => buildTimeline(entries, live, botNames), [entries, live, botNames]);
	const jobCards = new Map<string, number>();
	for (const item of timeline)
		if (item.type === "job" && item.jobId) jobCards.set(item.jobId, item.entry);
	const busy = handle.chat.live.busy;
	const loaded = handle.chat.loaded;
	useSeen(bot.slug, handle.chat.cursor, props.onSeenAcknowledged, {
		loaded,
		markedUnread: bot.markedUnread === true,
		onCleared: props.onUnreadCleared,
	});
	useEffect(() => {
		if (loaded) onBusy(bot.slug, busy);
	}, [bot.slug, busy, loaded, onBusy]);
	const lastTurn = timeline.findLast((item): item is Turn => item.type === "turn");
	const turnFailed =
		loaded && !busy && lastTurn?.failure !== undefined && lastTurn.failure.reason !== "aborted";
	const lastUserId = entries.findLast((entry) => entry.kind === "user")?.id;
	const prevOutcome = useRef<{
		loaded: boolean;
		busy: boolean;
		cursor: number;
		failed: boolean;
		lastUserId: number | undefined;
	}>({
		loaded: false,
		busy: false,
		cursor: 0,
		failed: false,
		lastUserId: undefined,
	});
	const { onHiddenDone, onHiddenError, onClearHiddenStatus } = props;
	useEffect(() => {
		const prev = prevOutcome.current;
		prevOutcome.current = {
			loaded,
			busy,
			cursor: handle.chat.cursor,
			failed: turnFailed,
			lastUserId,
		};
		if (!loaded || !prev.loaded) return;
		if (lastUserId !== undefined && lastUserId !== prev.lastUserId) {
			onClearHiddenStatus?.();
		}
		if (typeof document === "undefined" || !document.hidden) return;
		if (turnFailed && (prev.busy || !prev.failed || handle.chat.cursor !== prev.cursor)) {
			onHiddenError?.();
			return;
		}
		if (prev.busy && !busy && lastTurn?.failure?.reason !== "aborted") {
			onHiddenDone?.();
		}
	}, [
		loaded,
		busy,
		handle.chat.cursor,
		turnFailed,
		lastUserId,
		lastTurn?.failure?.reason,
		onHiddenDone,
		onHiddenError,
		onClearHiddenStatus,
	]);
	// "Create a routine" in the pane: the chat puts the starter in its composer (the pane and the chat are siblings). Where the
	// pane covers the chat it closes without taking the focus back, so the composer is in sight and focused.
	const [compose, setCompose] = useState<{ text: string; n: number } | undefined>();
	const [incomingFile, setIncomingFile] = useState<{ file: File; n: number } | undefined>();
	const [attachedFiles, setAttachedFiles] = useState<
		{ items: readonly AttachmentDto[]; n: number } | undefined
	>();
	const [browserNav, setBrowserNav] = useState<{ url: string; n: number } | undefined>();
	const [browserStatus, setBrowserStatus] = useState<BrowserStatusView | null>(null);
	const shareOpenRef = useRef<(() => void) | null>(null);
	const [localBrowserOpen, setLocalBrowserOpen] = useState(false);
	const browserOpen = props.browserOpen ?? localBrowserOpen;
	const setBrowserOpen = props.onBrowserOpen ?? setLocalBrowserOpen;
	const sawHandoffAt = useRef<number | null>(null);
	const prevBrowserSlug = useRef(bot.slug);
	if (prevBrowserSlug.current !== bot.slug) {
		prevBrowserSlug.current = bot.slug;
		sawHandoffAt.current = null;
	}

	const browserPollRef = useRef<() => void>(() => {});
	const syncLive = sync?.live === true;
	const syncSubscribe = sync?.subscribe;

	useEffect(() => {
		let cancelled = false;
		let inFlight = false;
		let rerun = false;
		const poll = async () => {
			if (inFlight) {
				rerun = true;
				return;
			}
			inFlight = true;
			try {
				const res = await fetch(`/api/bots/${encodeURIComponent(bot.slug)}/browser`, {
					credentials: "same-origin",
				});
				if (cancelled) return;
				if (res.status === 401) {
					onUnauthorized();
					return;
				}
				if (!res.ok) return;
				const next = (await res.json()) as BrowserStatusView;
				if (cancelled) return;
				setBrowserStatus(next);
				if (next.handoff && sawHandoffAt.current !== next.handoff.at) {
					sawHandoffAt.current = next.handoff.at;
					setBrowserOpen(true);
					onInfo(false, false);
				} else if (!next.handoff) {
					sawHandoffAt.current = null;
				}
			} catch {
				// Ignore transient network errors while polling browser status.
			} finally {
				inFlight = false;
				if (!cancelled && rerun) {
					rerun = false;
					void poll();
				}
			}
		};
		browserPollRef.current = () => void poll();
		void poll();
		return () => {
			cancelled = true;
		};
	}, [bot.slug, onInfo, onUnauthorized, setBrowserOpen]);

	useEffect(() => {
		if (!syncSubscribe) return;
		return syncSubscribe("browser", () => browserPollRef.current());
	}, [syncSubscribe]);

	useEffect(() => {
		if (syncLive || (!busy && !browserStatus?.active && !browserStatus?.handoff)) return;
		const timer = setInterval(() => browserPollRef.current(), 4000);
		return () => clearInterval(timer);
	}, [syncLive, busy, browserStatus?.active, browserStatus?.handoff]);

	useEffect(() => {
		if (infoOpen && browserOpen) setBrowserOpen(false);
	}, [infoOpen, browserOpen, setBrowserOpen]);
	const hasHandoff = Boolean(browserStatus?.handoff);
	const onHandoff = props.onHandoff;
	useEffect(() => {
		onHandoff?.(bot.slug, hasHandoff);
		return () => onHandoff?.(bot.slug, false);
	}, [bot.slug, hasHandoff, onHandoff]);

	const showLiveBrowserPill = Boolean(
		browserStatus?.active || browserStatus?.handoff || browserOpen,
	);
	const browserHost = hostOf(browserStatus?.url ?? "");
	const browserShortcutHint = isMacPlatform(platformName())
		? tr("Open browser (⌘⌥B)")
		: tr("Open browser (Ctrl+Alt+B)");
	const browserPill = showLiveBrowserPill ? (
		<button
			type="button"
			className={
				browserStatus?.handoff
					? "browser-pill needs-you"
					: browserOpen
						? "browser-pill open"
						: "browser-pill"
			}
			aria-expanded={browserOpen}
			aria-controls="browser-pane"
			title={browserStatus?.url || browserShortcutHint}
			onClick={() => {
				const next = !browserOpen;
				setBrowserOpen(next);
				if (next) onInfo(false, false);
			}}
		>
			<span className="browser-pill-dot" aria-hidden="true" />
			<span className="browser-pill-label">
				{browserStatus?.handoff
					? tr("Browser · Needs you")
					: browserHost
						? `${tr("Browser")} · ${browserHost}`
						: tr("Browser")}
			</span>
		</button>
	) : (
		<button
			type="button"
			className="browser-pill idle"
			aria-expanded={false}
			aria-controls="browser-pane"
			aria-label={tr("Open browser")}
			title={browserShortcutHint}
			onClick={() => {
				setBrowserOpen(true);
				onInfo(false, false);
			}}
		>
			<Icon name="globe" size={14} />
		</button>
	);

	return (
		<div className="workspace">
			<Chat
				bot={bot}
				bots={props.bots}
				openEntry={props.openEntry}
				onEntryNotFound={props.onEntryNotFound}
				onEntryLoadFailed={props.onEntryLoadFailed}
				onEntryTooFar={props.onEntryTooFar}
				onEntrySettled={props.onEntrySettled}
				openCard={props.openCard}
				jobs={jobs}
				timeline={timeline}
				onJobsChanged={jobsChanged}
				handle={handle}
				onUnauthorized={onUnauthorized}
				onOpenSites={onOpenSites}
				onOpenNav={onOpenNav}
				onBotChanged={props.onChanged}
				infoOpen={infoOpen}
				onToggleInfo={() => {
					if (!infoOpen) setBrowserOpen(false);
					onInfo(!infoOpen);
				}}
				browserPill={browserPill}
				compose={compose}
				incomingFile={incomingFile}
				incomingAttachments={attachedFiles}
				onOpenBrowserUrl={(url) => {
					setBrowserOpen(true);
					onInfo(false, false);
					setBrowserNav((previous) => ({ url, n: (previous?.n ?? 0) + 1 }));
				}}
				shareOpenRef={shareOpenRef}
				pending={props.pending}
				onApprovalsChanged={props.onApprovalsChanged}
				onConnectApp={props.onConnectApp}
				onSend={onClearHiddenStatus}
			/>
			<LazyBoundary
				title="Live browser"
				active={browserOpen}
				onReset={resetBrowserPane}
				onClose={() => {
					resetBrowserPane();
					setBrowserOpen(false);
				}}
			>
				<Suspense fallback={null}>
					{browserOpen ? (
						<BrowserPane
							slug={bot.slug}
							botName={displayName(bot)}
							initialStatus={browserStatus}
							navigateTo={browserNav}
							onStatusChange={setBrowserStatus}
							onAttachScreenshot={(file) =>
								setIncomingFile((previous) => ({ file, n: (previous?.n ?? 0) + 1 }))
							}
							onCompose={(text) => setCompose((previous) => ({ text, n: (previous?.n ?? 0) + 1 }))}
							onUnauthorized={onUnauthorized}
							onClose={() => setBrowserOpen(false)}
						/>
					) : null}
				</Suspense>
			</LazyBoundary>
			<LazyBoundary
				title="Bot info"
				active={infoOpen}
				onReset={resetBotInfoPane}
				onClose={() => onInfo(false)}
			>
				<Suspense fallback={null}>
					{infoOpen ? (
						<BotInfoPane
							bot={bot}
							jobs={jobs}
							jobCards={jobCards}
							pendingJobs={[
								...timeline.flatMap((item) =>
									item.type === "approval" && item.approval.status === "pending"
										? [item.approval]
										: [],
								),
								...(props.pending ?? []),
							]}
							onJobsChanged={jobsChanged}
							onOpenJobApproval={() => onInfo(false, false)}
							onOpenJob={(id, closePane) => {
								if (closePane) onInfo(false, false);
								props.onOpenEntry(id);
							}}
							onCompose={(text, closePane) => {
								setCompose((previous) => ({ text, n: (previous?.n ?? 0) + 1 }));
								if (closePane) onInfo(false, false);
							}}
							onAttachFile={(file, closePane) => {
								setAttachedFiles((previous) => ({ items: [file], n: (previous?.n ?? 0) + 1 }));
								if (closePane) onInfo(false, false);
							}}
							onSendComments={
								bot.model !== null
									? async (text, requestId) => {
											await api.send(bot.slug, text, requestId, "messages");
											onClearHiddenStatus?.();
										}
									: undefined
							}
							onUnauthorized={onUnauthorized}
							onAvatar={(avatar) => props.onAvatar(bot, avatar)}
							onUpload={(image) => props.onUpload(bot, image)}
							onProblem={props.onProblem}
							onDismissOverlay={() => onInfo(false, false)}
							onOpenShare={() => {
								onInfo(false, false);
								shareOpenRef.current?.();
							}}
							onClose={() => onInfo(false)}
						/>
					) : null}
				</Suspense>
			</LazyBoundary>
		</div>
	);
}

/** The open group chat's column: its own stream (useRoom) under the same chat frame as a bot's. */
function RoomWorkspace(props: {
	room: RoomInfo;
	bots: readonly BotInfo[] | undefined;
	busyOf: (bot: BotInfo) => boolean;
	onOpenNav: () => void;
	onActivity: () => void;
	onRoomChanged: (room: RoomInfo) => void;
	onUnauthorized: () => void;
	infoOpen: boolean;
	onInfo: (open: boolean, moveFocus?: boolean) => void;
	openCard?: { conversation: number; id: string; nonce: number };
	openEntry?: { id: number; nonce: number };
	onEntrySettled?: (nonce: number) => void;
	onEntryNotice?: (text: string) => void;
	onHiddenDone?: () => void;
	onHiddenError?: () => void;
	onClearHiddenStatus?: () => void;
	onSeenAcknowledged?: (target: string, entryId: number) => void;
	onUnreadCleared?: (target: string) => void;
}) {
	const {
		room,
		bots,
		busyOf,
		onOpenNav,
		onActivity,
		onRoomChanged,
		onUnauthorized,
		infoOpen,
		onInfo,
	} = props;
	const handle = useRoom(room.id, onUnauthorized, onActivity);
	const roomLoaded = handle.log.loaded;
	useSeen(roomSeenTarget(room.id), handle.log.cursor, props.onSeenAcknowledged, {
		loaded: roomLoaded,
		markedUnread: room.markedUnread === true,
		onCleared: props.onUnreadCleared,
	});
	const roomCursor = handle.log.cursor;
	const roomEntries = handle.log.entries;
	const roomLastUserId = roomEntries.findLast((entry) => entry.kind === "user")?.id;
	const roomFailedCount = room.busy ? 0 : roomFailures(roomEntries, room.members).length;
	const prevRoomOutcome = useRef<{
		loaded: boolean;
		cursor: number;
		lastUserId: number | undefined;
		failedCount: number;
	}>({
		loaded: false,
		cursor: 0,
		lastUserId: undefined,
		failedCount: 0,
	});
	const { onHiddenDone, onHiddenError, onClearHiddenStatus } = props;
	useEffect(() => {
		const prev = prevRoomOutcome.current;
		prevRoomOutcome.current = {
			loaded: roomLoaded,
			cursor: roomCursor,
			lastUserId: roomLastUserId,
			failedCount: roomFailedCount,
		};
		if (!roomLoaded || !prev.loaded) return;
		if (roomLastUserId !== undefined && roomLastUserId !== prev.lastUserId) {
			onClearHiddenStatus?.();
		}
		if (typeof document === "undefined" || !document.hidden) return;
		if (
			roomFailedCount > 0 &&
			(roomFailedCount !== prev.failedCount || roomCursor !== prev.cursor)
		) {
			onHiddenError?.();
			return;
		}
		if (roomEntries.some((entry) => entry.id > prev.cursor && entry.kind === "bot")) {
			onHiddenDone?.();
		}
	}, [
		roomLoaded,
		roomCursor,
		roomEntries,
		roomLastUserId,
		roomFailedCount,
		onHiddenDone,
		onHiddenError,
		onClearHiddenStatus,
	]);
	return (
		<div className="workspace">
			<LazyBoundary title="Group chat" active onReset={resetRoomChat} onClose={() => {}}>
				<Suspense fallback={null}>
					<RoomChat
						room={room}
						bots={bots}
						busyOf={busyOf}
						handle={handle}
						onUnauthorized={onUnauthorized}
						onActivity={onActivity}
						onOpenNav={onOpenNav}
						infoOpen={infoOpen}
						onToggleInfo={() => onInfo(!infoOpen)}
						openCard={props.openCard}
						openEntry={props.openEntry}
						onEntrySettled={props.onEntrySettled}
						onEntryNotice={props.onEntryNotice}
						onSend={onClearHiddenStatus}
					/>
				</Suspense>
			</LazyBoundary>
			<LazyBoundary
				title="Group info"
				active={infoOpen}
				onReset={resetRoomInfoPane}
				onClose={() => onInfo(false)}
			>
				<Suspense fallback={null}>
					{infoOpen ? (
						<RoomInfoPane
							room={room}
							roles={(slug) => roleOf(bots, slug)}
							bots={bots ?? []}
							busyOf={busyOf}
							onClose={() => onInfo(false)}
							onRoomChanged={(updated) => {
								onRoomChanged(updated);
								void handle.refresh();
							}}
							onUnauthorized={onUnauthorized}
						/>
					) : null}
				</Suspense>
			</LazyBoundary>
		</div>
	);
}

/**
 * A quiet informational toast (a rename, a warning): note tone by default, or warn tone (`tone="warn"`),
 * auto-dismisses after 4.5 s — unless `stays` (a template import's result), which stays until Dismiss is pressed
 * (`noticeDismissal`).
 */
export function Notice(props: {
	message: string;
	onDismiss: () => void;
	live?: boolean;
	stays?: boolean;
	tone?: "note" | "warn";
}) {
	const { message, onDismiss, stays, tone = "note" } = props;
	// The shell re-renders on every poll and its callers pass an inline `onDismiss`: as an effect dependency it restarted
	// the 4.5 s timer on each render, so a transient notice never left. The latest callback is read through a ref; a
	// notice shown again remounts through the shell's `key`, so its timer starts each time it appears.
	const latestDismiss = useRef(onDismiss);
	latestDismiss.current = onDismiss;
	useEffect(() => noticeDismissal(stays ?? false, () => latestDismiss.current()), [stays]);
	return (
		<Alert
			message={message}
			tone={tone}
			action={{ label: "Dismiss", onClick: onDismiss }}
			live={props.live ?? tone !== "warn"}
		/>
	);
}

export function App() {
	useVisualViewport();
	const [liveBusy, setLiveBusy] = useState<Record<string, boolean>>({});
	const [signedOut, setSignedOut] = useState<"expired" | "logout" | undefined>();
	const [navOpen, setNavOpen] = useState(false);
	const hideDrawer = useCallback(() => setNavOpen(false), []);
	useDrawerEscape(navOpen, hideDrawer);
	// `stays` is set only by a template import's result (file or link): it stays until dismissed; every other notice
	// dismisses itself (notice.ts). `id` counts up at each set: the shell keys the toast by it, so a notice shown again
	// is a new one.
	const [notice, setNoticeState] = useState<
		{ id: number; message: string; stays: boolean; tone?: "note" | "warn" } | undefined
	>();
	const nextNoticeId = useRef(0);
	/** A transient notice (a rename, a problem); `undefined` clears what is shown. */
	const setNotice = useCallback(
		(message: string | undefined) =>
			setNoticeState(
				message === undefined ? undefined : { id: ++nextNoticeId.current, message, stays: false },
			),
		[],
	);
	/** A transient warning notice (alert icon, `role="status"`). */
	const setWarnNotice = useCallback(
		(message: string) =>
			setNoticeState({ id: ++nextNoticeId.current, message, stays: false, tone: "warn" }),
		[],
	);
	/** A template import's result (the server's lines, `importResultNotice`): stays until dismissed. */
	const showImportNotice = (message: string | undefined) =>
		setNoticeState(
			message === undefined ? undefined : { id: ++nextNoticeId.current, message, stays: true },
		);
	// P4: Move up / down (bot-moves.ts). The live region below announces a move.
	const [moved, setMoved] = useState("");
	const [newBot, setNewBot] = useState(false);
	const [connectApps, setConnectApps] = useState<
		| {
				server?: string;
				bot?: { slug: string; name: string };
				returned?: { presetId: string; outcome: string; account?: string };
				/** The bot whose chat was open as the dialog opened: an app page's per-tool switches are its (undefined: read-only). */
				openBot?: string;
		  }
		| undefined
	>(() => {
		// An app sign-in just came back (oauth-callback.ts): Connect apps opens on that app's page — for the bot whose
		// card sent it there (read once, so no later visit inherits it; a bot that is gone falls back to the picker).
		const returned = peekReturn(browserImportStorage());
		const openBot = takeLaunchBot(browserImportStorage(), returned, Date.now());
		return returned ? { returned, ...(openBot === undefined ? {} : { openBot }) } : undefined;
	});
	useEffect(() => clearReturn(browserImportStorage()), []);

	const {
		place,
		navigate,
		openSettings: openSettingsRoute,
		leaveSettings,
		replaceSettings,
		openChat,
	} = useHashRoute();
	const settingsOpen = inSettings(place);
	const openSettings = useCallback(
		(slug?: string) => {
			openSettingsRoute(slug);
			setNavOpen(false);
		},
		[openSettingsRoute],
	);

	const [openEntry, setOpenEntry] = useState<{
		slug: string;
		id: number;
		fallbackId?: number;
		nonce: number;
	}>();
	const [openRoomEntry, setOpenRoomEntry] = useState<{
		room: string;
		id: number;
		nonce: number;
	}>();
	const nextEntry = useRef(0);
	// The Needs you inbox's jump to an approval card (issue 29): like openEntry, but the target is the card's
	// `conversation:id` (approvalCardId), which may sit in the strip above the composer rather than the timeline.
	const [openCard, setOpenCard] = useState<
		{ slug: string; room?: string; conversation: number; id: string; nonce: number } | undefined
	>();
	const nextCard = useRef(0);
	// M7b2: a notification opens a chat, by `#/open/<target>` (a new window) or a worker message (an open one). The handler
	// is set after `showBot`/`showRoom` exist (like `digitKeys`); a target that is not a known bot or chat is corrected by the next bots/rooms refresh (back to the primary bot).
	const openTarget = useRef<(target: OpenTarget) => void>(() => {});
	const [pushStatus, setPushStatus] = usePushNotifications(openChat, (target) =>
		openTarget.current(target),
	);

	// Counts up when an error action asks for the Websites add field; the bot's page takes it and resets it.
	const [sitesAsk, setSitesAsk] = useState(0);
	const { shell, width, rail, narrow, compact, changeRail, changeWidth } = useSidebarLayout();
	const expired = useCallback(() => setSignedOut((previous) => previous ?? "expired"), []);
	const sync = useSyncStream(signedOut, expired);
	const { connectedApps, onConnectedChange } = useConnectedApps(signedOut, expired);
	const activeJobs = useJobCount(!signedOut, expired, sync);
	const { infoOpen, changeInfo } = useInfoPane();
	const wide = useWide();

	const onBusy = useCallback(
		(slug: string, busy: boolean) => setLiveBusy((previous) => ({ ...previous, [slug]: busy })),
		[],
	);

	const {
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
	} = useBotList({
		signedOut,
		expired,
		onProblem: setNotice,
		onAnnounce: setMoved,
		sync,
	});

	const {
		ownerZone,
		setOwnerZone,
		inbox,
		desk,
		pending,
		onApprovalsChanged,
		inboxDecisions,
		waiting,
	} = useInboxPolling({
		signedOut,
		expired,
		activeJobsData: activeCount(activeJobs.data),
		page: place.page,
		sync,
	});
	const notifyEntryNotFound = useCallback(() => {
		setWarnNotice(DESK_NOT_FOUND_MESSAGE);
		focusChatHeadingIfLost();
	}, [setWarnNotice]);
	const notifyEntryLoadFailed = useCallback(() => {
		setWarnNotice(DESK_LOAD_FAILED_MESSAGE);
		focusChatHeadingIfLost();
	}, [setWarnNotice]);
	const notifyEntryTooFar = useCallback(() => {
		setWarnNotice(tr("That message is further back — scroll up to load older messages."));
		focusChatHeadingIfLost();
	}, [setWarnNotice]);
	const notifyRoomEntryNotice = useCallback(
		(message: string) => {
			setWarnNotice(message);
			focusChatHeadingIfLost();
		},
		[setWarnNotice],
	);
	const settleEntry = useCallback((nonce: number) => {
		setOpenEntry((current) => settleOpenEntry(current, nonce));
	}, []);
	const settleRoomEntry = useCallback((nonce: number) => {
		setOpenRoomEntry((current) => settleOpenEntry(current, nonce));
	}, []);

	// Needs you v2 (issue 31): the focused card over the app. The key survives list refreshes; an item that leaves both
	// lists (decided, expired) closes the dialog. Snooze/reply/unsnooze reload the same inbox read as everything else.
	const [focusedKey, setFocusedKey] = useState<string | undefined>(undefined);
	const focusedNeedsYou = useMemo(() => {
		if (focusedKey === undefined || inbox.data === undefined) return undefined;
		const index = inbox.data.items.findIndex((item) => itemKey(item) === focusedKey);
		const item = index >= 0 ? inbox.data.items[index] : undefined;
		if (item !== undefined)
			return {
				item,
				position: { index, total: inbox.data.items.length },
				snoozedUntil: undefined as number | null | undefined,
			};
		const snoozed = inbox.data.snoozed.find((entry) => itemKey(entry.item) === focusedKey);
		if (snoozed !== undefined)
			return { item: snoozed.item, position: undefined, snoozedUntil: snoozed.until };
		return undefined;
	}, [focusedKey, inbox.data]);
	const navigateNeedsYou = (delta: number): void => {
		const position = focusedNeedsYou?.position;
		if (position === undefined || inbox.data === undefined) return;
		const next = Math.min(Math.max(position.index + delta, 0), inbox.data.items.length - 1);
		const item = inbox.data.items[next];
		if (item !== undefined) setFocusedKey(itemKey(item));
	};
	const snoozeNeedsYouItem = async (item: NeedsYouItem, until: number | null): Promise<void> => {
		try {
			await api.snoozeNeedsYou(itemKey(item), until);
		} catch (cause) {
			// A gone session ends like every other call; anything else (a 404 snooze) is the dialog's to show.
			if (cause instanceof UnauthorizedError) {
				expired();
				return;
			}
			throw cause;
		}
		setFocusedKey((current) => (current === itemKey(item) ? undefined : current));
		await inbox.reload();
	};
	const unsnoozeNeedsYouItem = async (item: NeedsYouItem): Promise<void> => {
		try {
			await api.unsnoozeNeedsYou(itemKey(item));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				expired();
				return;
			}
			throw cause;
		}
		await inbox.reload();
	};
	// A focused reply uses the normal 1:1 message path. The server reports how many requests the send cancelled.
	const replyNeedsYouItem = async (
		slug: string,
		text: string,
		requestId: string,
	): Promise<void> => {
		try {
			const result = await api.send(slug, text, requestId, "messages");
			const notice = replyCancelledNotice(result.cancelled);
			if (notice !== undefined) setNotice(notice);
			setFocusedKey(undefined);
			showBot(slug);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				expired();
				return;
			}
			throw cause;
		}
		await inbox.reload();
	};
	const openNeedsYouChat = (item: NeedsYouItem): void => {
		setFocusedKey(undefined);
		if (item.kind === "approval")
			openInboxApproval(
				item.approval.bot,
				item.approval.conversation,
				item.approval.id,
				item.approval.room,
			);
		else openInboxJob(item.job.bot, item.job.cardEntry);
	};

	const {
		rooms,
		roomsPollId,
		latestRoomsPollId,
		setRooms,
		openRoom,
		setOpenRoom,
		newRoom,
		setNewRoom,
		freshRooms,
		refreshRooms,
		afterRoomUpdated,
		afterRoomDeleted,
	} = useRoomList(signedOut, expired, sync);

	// The room list is polled for every group chat, open or not; the room stream reaches only the open one, and a turn
	// that raised a card may end without a message ("pass").
	const roomsBefore = useRef<RoomInfo[] | undefined>(undefined);
	useEffect(() => {
		const previous = roomsBefore.current;
		roomsBefore.current = rooms;
		if (roomsMayHaveNewCards(previous, rooms)) onApprovalsChanged();
	}, [rooms, onApprovalsChanged]);

	const {
		seen,
		bots: syncedBots,
		rooms: syncedRooms,
		markBotUnread,
		acknowledgeSeen,
	} = useSeenSync({
		bots,
		botsPollId,
		latestBotsPollId,
		selected,
		rooms,
		roomsPollId,
		latestRoomsPollId,
		openRoom,
		page: place.page,
		onProblem: setNotice,
		onUnauthorized: expired,
	});

	const [browserOpen, setBrowserOpen] = useState(false);
	const prevSelectedForBrowser = useRef<string | undefined>(selected);
	if (prevSelectedForBrowser.current !== selected) {
		prevSelectedForBrowser.current = selected;
		if (browserOpen) setBrowserOpen(false);
	}
	const toggleBrowser = useCallback(() => {
		setBrowserOpen((previous) => {
			const next = !previous;
			if (next) changeInfo(false, false);
			return next;
		});
	}, [changeInfo]);

	const workspaceShown =
		!signedOut &&
		!newRoom &&
		((openRoom !== undefined && rooms?.some((room) => room.id === openRoom) === true) ||
			bots?.some((bot) => bot.slug === selected) === true);
	const botWorkspaceShown =
		!signedOut &&
		!newRoom &&
		place.page === "chat" &&
		openRoom === undefined &&
		bots?.some((bot) => bot.slug === selected) === true;

	const { palette, setPalette, shortcuts, setShortcuts, digitKeys } = useKeyboardShortcuts({
		settingsOpen,
		openSettings,
		leaveSettings,
		newRoom,
		infoOpen,
		changeInfo,
		workspaceShown,
		botWorkspaceShown,
		onToggleBrowser: toggleBrowser,
		rail,
		narrow,
		changeRail,
	});

	/** Ends the session through `end`; on a failure other than 401 the owner stays signed in and gets the message. */
	const endSession = async (end: () => Promise<unknown>): Promise<string | undefined> => {
		// Nothing pending may be sent after the session ends: open undo windows are cancelled, and the owner is told.
		const words = cancelledNotice(inboxDecisions.cancelAll());
		if (words !== undefined) setNotice(words);
		try {
			await end();
		} catch (cause) {
			if (!(cause instanceof UnauthorizedError)) {
				return cause instanceof Error ? cause.message : String(cause);
			}
		}
		setSignedOut("logout");
		return undefined;
	};
	const logout = async (): Promise<void> => {
		const failure = await endSession(api.logout);
		if (failure !== undefined) setError(failure);
	};
	// Its failure is shown in Settings, where the button is: the chat alert sits behind the open dialog.
	const signOutEverywhere = (): Promise<string | undefined> => endSession(api.revokeAllSessions);

	// The avatars the user chose in New bot, by slug: every Avatar reads them (bots without one keep the derived look).
	const avatars = useMemo(() => {
		const map = new Map<string, StoredAvatar>();
		for (const bot of bots ?? []) {
			// The primary bot without a chosen avatar wears the white circle (Grok Bot's default), not the derived spark.
			const avatar = shownAvatar(bot);
			if (avatar) map.set(bot.slug, avatar);
		}
		return map;
	}, [bots]);

	// The uploaded pictures, by slug (the version is part of the picture's address).
	const images = useMemo(() => {
		const map = new Map<string, string>();
		for (const bot of bots ?? [])
			if (bot.avatarImage !== undefined) map.set(bot.slug, bot.avatarImage);
		return map;
	}, [bots]);

	// An expired session ends the same way as a logout: nothing still waiting may be sent, and what was cancelled is
	// said on the signed-out screen (a logout already cancelled its own before signing out, so this finds none then).
	useEffect(() => {
		if (signedOut === undefined) return;
		const words = cancelledNotice(inboxDecisions.cancelAll());
		if (words !== undefined) setNotice(words);
	}, [signedOut, inboxDecisions.cancelAll, setNotice]);

	// Settings is a modal in the top layer: it would hide the undo toast while the window still fires, so opening it
	// cancels waiting decisions instead — a decision is never sent without its Undo reachable.
	useEffect(() => {
		if (!settingsOpen) return;
		const words = cancelledNotice(inboxDecisions.cancelAll());
		if (words !== undefined) setNotice(words);
	}, [settingsOpen, inboxDecisions.cancelAll, setNotice]);

	const [handoffBot, setHandoffBot] = useState<string | undefined>();
	const handleHandoff = useCallback((slug: string, active: boolean) => {
		setHandoffBot((current) => (active ? slug : current === slug ? undefined : current));
	}, []);
	const [hiddenStatus, setHiddenStatus] = useState<{ done: boolean; error: boolean }>({
		done: false,
		error: false,
	});
	const markHiddenDone = useCallback(
		() => setHiddenStatus((prev) => (prev.done ? prev : { ...prev, done: true })),
		[],
	);
	const markHiddenError = useCallback(
		() => setHiddenStatus((prev) => (prev.error ? prev : { ...prev, error: true })),
		[],
	);
	const clearHiddenStatus = useCallback(
		() =>
			setHiddenStatus((prev) => (prev.done || prev.error ? { done: false, error: false } : prev)),
		[],
	);

	const [visibleTick, setVisibleTick] = useState(0);
	useEffect(() => {
		const onVisibility = (): void => {
			if (!document.hidden) {
				clearHiddenStatus();
				setVisibleTick((n) => n + 1);
			}
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, [clearHiddenStatus]);

	const activeChatKey = openRoom !== undefined ? `room:${openRoom}` : (selected ?? "");
	const prevChatKey = useRef(activeChatKey);
	useEffect(() => {
		if (prevChatKey.current !== activeChatKey) {
			prevChatKey.current = activeChatKey;
			clearHiddenStatus();
		}
	}, [activeChatKey, clearHiddenStatus]);

	useEffect(
		() =>
			onSwPushReceived(() => {
				inbox.reload();
				desk.reload();
			}),
		[inbox.reload, desk.reload],
	);

	useEffect(() => {
		if (inbox.data === undefined) return;
		const activeTargets = [...new Set(inbox.data.items.map(itemTarget))];
		reconcileApprovalNotifications(activeTargets);
	}, [inbox.data]);

	const needsYouCount = inbox.data?.items.length ?? 0;
	const deskFailedCount = useMemo(
		() => desk.data?.items.filter((item) => item.status === "failed").length ?? 0,
		[desk.data],
	);
	const badgeCount = signedOut ? 0 : attentionBadgeCount(needsYouCount, deskFailedCount);
	const handoff =
		!signedOut && handoffBot !== undefined && openRoom === undefined && handoffBot === selected;
	const working =
		!signedOut &&
		((bots?.some((bot) =>
			bot.slug === selected
				? Object.hasOwn(liveBusy, bot.slug)
					? Boolean(liveBusy[bot.slug])
					: bot.busy
				: bot.busy,
		) ??
			false) ||
			(rooms?.some((room) => room.busy) ?? false));
	const tabTitle = formatTabTitle({
		signedOut: Boolean(signedOut),
		needsYouCount,
		handoff,
		deskFailedCount,
		hiddenError: hiddenStatus.error,
		working,
		hiddenDone: hiddenStatus.done,
	});

	useEffect(() => {
		void visibleTick;
		void inbox.data;
		void desk.data;
		syncAppBadge(badgeCount);
	}, [badgeCount, visibleTick, inbox.data, desk.data]);

	useEffect(() => {
		document.title = tabTitle;
	}, [tabTitle]);

	useEffect(() => {
		if (signedOut) dismissAllNotifications();
	}, [signedOut]);

	if (signedOut)
		return (
			<SignedOut
				loggedOut={signedOut === "logout"}
				notice={notice?.message}
				onDismissNotice={() => setNotice(undefined)}
			/>
		);

	const busyOf = (bot: BotInfo): boolean =>
		bot.slug === selected
			? Object.hasOwn(liveBusy, bot.slug)
				? Boolean(liveBusy[bot.slug])
				: bot.busy
			: bot.busy;
	const current = syncedBots?.find((bot) => bot.slug === selected);
	digitKeys.current.order = shortcutBots(bots ?? [], busyOf, waiting);
	const currentRoom =
		openRoom === undefined ? undefined : syncedRooms?.find((room) => room.id === openRoom);
	// The bot whose chat is ON SCREEN (slice 5b's "the bot that was open"): the sidebar's and Settings' Connect apps open
	// with its per-tool switches. It is not simply `current`: a group chat, the New group chat form or the inbox replaces the
	// chat while `selected` is kept for the way back, and the previous bot's switches must not show over them.
	const chatBot =
		!newRoom && place.page !== "inbox" && currentRoom === undefined ? current : undefined;
	const showRoom = (id: string): void => {
		navigate({ page: "chat" });
		setOpenEntry(undefined);
		setOpenRoomEntry(undefined);
		setOpenCard(undefined);
		setOpenRoom(id);
		setNavOpen(false);
		if (settingsOpen) leaveSettings();
	};
	// A bot's chat replaces the open group chat.
	const showBot = (slug: string): void => {
		navigate({ page: "chat" });
		setOpenEntry(undefined);
		setOpenRoomEntry(undefined);
		setOpenCard(undefined);
		setOpenRoom(undefined);
		setSelected(slug);
		setNavOpen(false);
		if (settingsOpen) leaveSettings();
	};
	// The inbox's jumps (issue 29): a row opens the bot's chat at its card — an approval card by `conversation:id`, a job by
	// its card entry. The chat scrolls and focuses it (Chat's openCard/openEntry effects), loading older pages if needed.
	// A card raised in a group chat opens that group chat, scrolled to the card (G4 S2).
	const openInboxApproval = (
		slug: string,
		conversation: number,
		id: string,
		room?: string,
	): void => {
		// A room that is gone (or not listed yet) falls back to the bot's chat, whose strip still holds the card.
		const inRoom = room !== undefined && rooms?.some((candidate) => candidate.id === room) === true;
		if (inRoom) showRoom(room);
		else showBot(slug);
		setOpenCard({
			slug,
			...(inRoom ? { room } : {}),
			conversation,
			id,
			nonce: ++nextCard.current,
		});
	};
	// Deliberately leaves the New group chat form open (matching showBot); the pending jump completes when the form closes.
	const openInboxJob = (slug: string, entry: number | undefined, fallbackEntry?: number): void => {
		if (infoOpen && !wide) changeInfo(false, false);
		showBot(slug);
		if (entry !== undefined)
			setOpenEntry({
				slug,
				id: entry,
				...(fallbackEntry !== undefined ? { fallbackId: fallbackEntry } : {}),
				nonce: ++nextEntry.current,
			});
	};
	const selectSearchMessage = (hit: SearchMessageHit): void => {
		if (infoOpen && !wide) changeInfo(false, false);
		if (hit.kind === "room") {
			showRoom(hit.target);
			setOpenRoomEntry({ room: hit.target, id: hit.entryId, nonce: ++nextEntry.current });
			return;
		}
		showBot(hit.target);
		setOpenEntry({ slug: hit.target, id: hit.entryId, nonce: ++nextEntry.current });
	};
	digitKeys.current.open = showBot;
	openTarget.current = (target) => {
		if (target.kind === "room") showRoom(target.id);
		else {
			showBot(target.slug);
			if (target.entryId !== undefined)
				setOpenEntry({ slug: target.slug, id: target.entryId, nonce: ++nextEntry.current });
		}
	};
	const changed = (updated: BotInfo): void =>
		setBots((previous) => previous?.map((bot) => (bot.slug === updated.slug ? updated : bot)));
	// A new avatar or picture from the info pane. A pick shows at once (the sidebar, the pill and the pane all read it from the list)
	// and an upload only once the server has it; both are saved one change of a bot at a time. A refusal of the newest change puts
	// back the look the server last confirmed (not an older unsaved pick) and tells the pane why. `null` = Reset (the derived look,
	// or the main bot's white circle).
	const saveLook = async (save: () => Promise<void>): Promise<void> => {
		try {
			await save();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				expired();
				return;
			}
			throw cause;
		}
	};
	const changeAvatar = (before: BotInfo, avatar: StoredAvatar | null): Promise<void> =>
		saveLook(() => avatarChanges.change(before.slug, lookOf(before), avatar));
	const uploadAvatar = (before: BotInfo, image: Blob): Promise<void> =>
		saveLook(() => avatarChanges.upload(before.slug, lookOf(before), image));
	// A bot is gone: off the list; when it was the open one, back to the primary bot; when its Settings page was open,
	// General takes its place. No notice (Grok's behaviour): the row leaving the sidebar is the confirmation.
	const afterDelete = (slug: string): void => {
		setBots((previous) => previous?.filter((bot) => bot.slug !== slug));
		if (slug === selected) setSelected(bots?.find((bot) => bot.primary)?.slug);
		if (place.page === "bot" && place.slug === slug)
			navigate({ page: "general" }, { replace: true });
	};
	// The primary role moved (Sidebar's "Replace with a different bot"): take the fresh list so the star, the order and the
	// menus follow the server's flags. `selected` is not touched: the open chat stays open.
	const afterPrimaryChanged = async (): Promise<void> => {
		try {
			const since = avatarChanges.clock();
			setBots(avatarChanges.merge(await api.bots(), since));
		} catch (cause) {
			if (cause instanceof UnauthorizedError) expired();
			// Any other failure: the swap is done, and the next poll brings the list.
		}
	};
	return (
		<PrimaryContext.Provider value={bots?.find((bot) => bot.primary)?.slug}>
			<AvatarsContext.Provider value={avatars}>
				<AvatarImagesContext.Provider value={images}>
					<NavDotContext.Provider
						value={hasNavDot(
							place.page === "inbox" ? 0 : inbox.data?.items.length,
							desk.data?.items.length,
						)}
					>
						{/* The chat and the sidebar stay on screen behind Settings, but not for the keyboard or a screen reader. */}
						<div
							ref={shell}
							className={["app", compact ? "rail" : "", navOpen ? "nav-open" : ""]
								.filter(Boolean)
								.join(" ")}
							inert={settingsOpen}
						>
							{/* On the inbox page no chat is selected: the last chat must not lose its unread dot while the user is
							elsewhere (markSeen does not advance there either — nothing was read). */}
							<Sidebar
								activeJobs={activeCount(activeJobs.data)}
								running={activeJobs.data}
								onOpenRunning={(task) => openInboxJob(task.bot, task.entry)}
								onRunningChanged={activeJobs.reload}
								bots={syncedBots}
								selected={openRoom === undefined && place.page !== "inbox" ? selected : undefined}
								rooms={syncedRooms}
								selectedRoom={openRoom}
								onSelectRoom={showRoom}
								onRoomMembers={(id) => {
									showRoom(id);
									changeInfo(true);
								}}
								onRoomChanged={afterRoomUpdated}
								onRoomDeleted={afterRoomDeleted}
								settingsOpen={settingsOpen}
								busyOf={busyOf}
								waiting={waiting}
								needsYou={inbox.data?.items.length}
								needsYouItems={inbox.data?.items}
								onOpenNeedsYouItem={(item) => setFocusedKey(itemKey(item))}
								deskItems={desk.data?.items}
								onOpenDeskItem={(item) => openInboxJob(item.bot, item.entry, item.fallbackEntry)}
								inboxOpen={place.page === "inbox"}
								onOpenInbox={() => {
									navigate({ page: "inbox" });
									setNavOpen(false);
								}}
								seen={seen}
								now={now}
								onSelect={showBot}
								onOpenSettings={openSettings}
								onOpenUsage={() => {
									navigate({ page: "usage" });
									setNavOpen(false);
								}}
								onNewBot={() => {
									setNewBot(true);
									setNavOpen(false);
								}}
								onSearch={(opener) => setPalette({ opener })}
								onConnectApps={() => {
									setConnectApps({ openBot: chatBot?.slug });
									setNavOpen(false);
								}}
								connectedApps={connectedApps.icons}
								onLogout={() => void logout()}
								onChanged={changed}
								onPrimaryChanged={afterPrimaryChanged}
								onMove={(bot, direction, to) => void botMoves.move(bot, direction, to)}
								dragEnabled={!narrow}
								onMarkUnread={markBotUnread}
								onDeleted={afterDelete}
								onProblem={setNotice}
								onUnauthorized={expired}
								rail={compact}
								onRail={changeRail}
								width={width}
								onWidth={changeWidth}
								drawerOpen={navOpen}
								onCloseDrawer={() => closeDrawer(() => setNavOpen(false))}
							/>
							{navOpen ? (
								<button
									type="button"
									className="scrim nav-scrim"
									tabIndex={-1}
									aria-hidden="true"
									onClick={() => closeDrawer(() => setNavOpen(false))}
								/>
							) : null}
							<main className="main">
								{error ? (
									<Alert message="Can't reach the server right now." details={error} />
								) : null}
								{/* One polite live region for the page: a move is announced by its text changing (it is cleared when a move starts). */}
								<p className="sr-only" role="status" aria-live="polite">
									{moved}
								</p>
								{notice ? (
									<Notice
										key={notice.id}
										message={notice.message}
										tone={notice.tone}
										onDismiss={() => setNotice(undefined)}
										live={false}
										stays={notice.stays}
									/>
								) : null}
								{place.page === "inbox" ? (
									<LazyBoundary
										title="Needs you"
										active={place.page === "inbox"}
										onReset={resetInbox}
										onClose={() => {
											resetInbox();
											navigate({ page: "chat" });
										}}
									>
										<Suspense fallback={null}>
											<Inbox
												items={inbox.data?.items}
												bots={bots}
												decisions={inboxDecisions.windows}
												sending={inboxDecisions.sending}
												sent={inboxDecisions.sent}
												problems={inboxDecisions.problems}
												onDecide={inboxDecisions.decide}
												onUndo={inboxDecisions.undo}
												onOpenApproval={openInboxApproval}
												onOpenJob={openInboxJob}
												snoozed={inbox.data?.snoozed}
												resolved={inbox.data?.resolved}
												onOpenItem={(item) => setFocusedKey(itemKey(item))}
												onOpenNav={() => setNavOpen(true)}
											/>
										</Suspense>
									</LazyBoundary>
								) : newRoom ? (
									<LazyBoundary
										title="New group chat"
										active={newRoom}
										onReset={resetNewRoom}
										onClose={() => {
											resetNewRoom();
											setNewRoom(false);
										}}
									>
										<Suspense fallback={null}>
											<NewRoom
												bots={bots ?? []}
												onCancel={() => setNewRoom(false)}
												onCreated={(room) => {
													freshRooms.current.set(room.id, { room, at: Date.now() });
													setRooms((previous) => [room, ...(previous ?? [])]);
													setNewRoom(false);
													showRoom(room.id);
												}}
												onUnauthorized={expired}
											/>
										</Suspense>
									</LazyBoundary>
								) : currentRoom ? (
									<RoomWorkspace
										key={currentRoom.id}
										room={currentRoom}
										bots={bots}
										busyOf={busyOf}
										onOpenNav={() => setNavOpen(true)}
										onActivity={() => {
											refreshRooms.current();
											// The room's own thread shows its cards; the sidebar's list learns of one with the bot's answer (or the 4-second room list).
											onApprovalsChanged();
										}}
										onRoomChanged={(updated) => {
											afterRoomUpdated(updated);
											onApprovalsChanged();
										}}
										onUnauthorized={expired}
										infoOpen={infoOpen}
										onInfo={changeInfo}
										openCard={openCard?.room === currentRoom.id ? openCard : undefined}
										openEntry={openRoomEntry?.room === currentRoom.id ? openRoomEntry : undefined}
										onEntrySettled={settleRoomEntry}
										onEntryNotice={notifyRoomEntryNotice}
										onHiddenDone={markHiddenDone}
										onHiddenError={markHiddenError}
										onClearHiddenStatus={clearHiddenStatus}
										onSeenAcknowledged={acknowledgeSeen}
										onUnreadCleared={acknowledgeSeen}
									/>
								) : current ? (
									<Workspace
										key={current.slug}
										bot={current}
										bots={bots}
										sync={sync}
										openEntry={openEntry?.slug === current.slug ? openEntry : undefined}
										onEntryNotFound={notifyEntryNotFound}
										onEntryLoadFailed={notifyEntryLoadFailed}
										onEntryTooFar={notifyEntryTooFar}
										onEntrySettled={settleEntry}
										onSeenAcknowledged={(target, id) => {
											acknowledgeSeen(target, id);
											desk.reload();
										}}
										onUnreadCleared={acknowledgeSeen}
										openCard={
											openCard?.slug === current.slug && openCard.room === undefined
												? openCard
												: undefined
										}
										onOpenEntry={(id) =>
											setOpenEntry({ slug: current.slug, id, nonce: ++nextEntry.current })
										}
										onJobCountChanged={activeJobs.reload}
										onOpenSites={() => {
											setSitesAsk((count) => count + 1);
											openSettings(current.slug);
										}}
										onOpenNav={() => setNavOpen(true)}
										onBusy={onBusy}
										onUnauthorized={expired}
										onChanged={changed}
										infoOpen={infoOpen}
										onInfo={changeInfo}
										browserOpen={browserOpen}
										onBrowserOpen={setBrowserOpen}
										onAvatar={changeAvatar}
										onUpload={uploadAvatar}
										onProblem={setNotice}
										pending={pending}
										onApprovalsChanged={onApprovalsChanged}
										onConnectApp={(server) =>
											setConnectApps({
												server,
												bot: { slug: current.slug, name: displayName(current) },
												openBot: current.slug,
											})
										}
										onHandoff={handleHandoff}
										onHiddenDone={markHiddenDone}
										onHiddenError={markHiddenError}
										onClearHiddenStatus={clearHiddenStatus}
									/>
								) : (
									<div className="main-empty">
										<NavToggle onClick={() => setNavOpen(true)} />
										{bots ? (
											<p className="quiet">{tr("Pick a bot to start.")}</p>
										) : (
											<div className="skeleton line" />
										)}
									</div>
								)}
							</main>
						</div>
						{/* The undo toast (issue 29) lives in App, so it survives leaving the inbox — and outside the inert shell, so Settings never hides it. */}
						<UndoToasts
							windows={inboxDecisions.windows}
							bots={bots}
							now={inboxDecisions.now}
							onUndo={inboxDecisions.undo}
						/>
						{/* Notices from a focused card are announced here after the dialog closes. */}
						<p className="sr-only" role="status" aria-live="polite">
							{focusedNeedsYou === undefined ? notice?.message : undefined}
						</p>
						<LazyBoundary
							title="Needs you"
							active={focusedNeedsYou !== undefined}
							onReset={resetNeedsYouCard}
							onClose={() => {
								resetNeedsYouCard();
								setFocusedKey(undefined);
							}}
						>
							<Suspense fallback={null}>
								{focusedNeedsYou !== undefined ? (
									<NeedsYouCard
										item={focusedNeedsYou.item}
										position={focusedNeedsYou.position}
										snoozedUntil={focusedNeedsYou.snoozedUntil}
										bots={bots}
										now={now}
										timeZone={ownerZone}
										decisions={inboxDecisions.windows}
										sending={inboxDecisions.sending}
										sent={inboxDecisions.sent}
										problems={inboxDecisions.problems}
										onDecide={inboxDecisions.decide}
										onUndo={inboxDecisions.undo}
										onSnooze={snoozeNeedsYouItem}
										onUnsnooze={unsnoozeNeedsYouItem}
										onReply={replyNeedsYouItem}
										onOpenChat={openNeedsYouChat}
										onNavigate={navigateNeedsYou}
										onClose={() => setFocusedKey(undefined)}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="Settings"
							active={settingsOpen}
							onReset={resetSettings}
							onClose={() => {
								resetSettings();
								leaveSettings();
							}}
						>
							<Suspense fallback={null}>
								{settingsOpen ? (
									<Settings
										onSignOutEverywhere={signOutEverywhere}
										onConnectApps={() => {
											navigate({ page: "chat" });
											setConnectApps({ openBot: chatBot?.slug });
										}}
										place={place}
										bots={bots}
										busyOf={busyOf}
										onBack={leaveSettings}
										onReplace={replaceSettings}
										onChanged={changed}
										onDeleted={afterDelete}
										onModelsChanged={() => void afterPrimaryChanged()}
										onUnauthorized={expired}
										focusSites={sitesAsk}
										onFocusedSites={() => setSitesAsk(0)}
										pushStatus={pushStatus}
										onPushStatus={setPushStatus}
										onTimezoneSaved={setOwnerZone}
										inGroupChat={(slug) =>
											(rooms ?? []).some((room) =>
												room.members.some((member) => member.slug === slug),
											)
										}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="Connect apps"
							active={connectApps !== undefined}
							onReset={resetConnectApps}
							onClose={() => {
								resetConnectApps();
								setConnectApps(undefined);
							}}
						>
							<Suspense fallback={null}>
								{connectApps ? (
									<ConnectAppsDialog
										initialServer={connectApps.server}
										bot={connectApps.bot}
										returned={connectApps.returned}
										// The open bot's record as App holds it now: a switch's own save replaces it, so Settings agrees with the page.
										openBot={
											connectApps.openBot === undefined
												? undefined
												: bots?.find((one) => one.slug === connectApps.openBot)
										}
										bots={bots}
										onBotChanged={changed}
										onOpenSecureAccess={() => {
											setConnectApps(undefined);
											navigate({ page: "computer" });
											setNavOpen(false);
										}}
										onConnectedChange={onConnectedChange}
										onClose={() => setConnectApps(undefined)}
										onUnauthorized={expired}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="Search"
							active={palette !== undefined}
							onReset={resetPalette}
							onClose={() => {
								resetPalette();
								setPalette(undefined);
							}}
						>
							<Suspense fallback={null}>
								{palette ? (
									<CommandPalette
										bots={bots}
										busyOf={busyOf}
										opener={palette.opener}
										onClose={() => setPalette(undefined)}
										onSelectBot={(slug) => showBot(slug)}
										onSelectMessage={selectSearchMessage}
										onUnauthorized={expired}
										rooms={rooms ?? []}
										roomOpen={currentRoom?.id}
										onSelectRoom={showRoom}
										onNewRoom={() => {
											navigate({ page: "chat" });
											setNewRoom(true);
											setNavOpen(false);
										}}
										onRoomMembers={() => changeInfo(true)}
										onNewBot={() => {
											setNewBot(true);
											setNavOpen(false);
										}}
										onShortcuts={() => setShortcuts({ opener: palette.opener })}
										onOpenSettings={(next) => {
											navigate(next);
											setNavOpen(false);
										}}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="Keyboard shortcuts"
							active={shortcuts !== undefined}
							onReset={resetShortcuts}
							onClose={() => {
								resetShortcuts();
								setShortcuts(undefined);
							}}
						>
							<Suspense fallback={null}>
								{shortcuts ? (
									<ShortcutsDialog
										mac={isMacPlatform(platformName())}
										onClose={() => setShortcuts(undefined)}
										opener={shortcuts.opener}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="Import bot"
							active={importPayload !== undefined}
							onReset={resetImportLink}
							onClose={() => {
								resetImportLink();
								setImportPayload(undefined);
							}}
						>
							<Suspense fallback={null}>
								{importPayload === undefined ? null : (
									<ImportLink
										payload={importPayload}
										storage={importStorage}
										bots={bots ?? []}
										onUnauthorized={expired}
										onClose={() => setImportPayload(undefined)}
										onCreated={(bot) => {
											setBots((previous) => [...(previous ?? []), bot]);
											setImportPayload(undefined);
											setOpenRoom(undefined);
											setSelected(bot.slug);
											// The server's own result replaces the preview's estimate (a dropped connector says why), in the notice —
											// which stays until dismissed.
											showImportNotice(importResultNotice(bot));
											if (settingsOpen) leaveSettings();
										}}
									/>
								)}
							</Suspense>
						</LazyBoundary>
						<LazyBoundary
							title="New bot"
							active={newBot}
							onReset={resetNewBot}
							onClose={() => {
								resetNewBot();
								setNewBot(false);
							}}
						>
							<Suspense fallback={null}>
								{newBot ? (
									<NewBotDialog
										bots={bots ?? []}
										onUnauthorized={expired}
										onClose={() => setNewBot(false)}
										onCreated={(bot, warning) => {
											setBots((previous) => [...(previous ?? []), bot]);
											setSelected(bot.slug);
											if (settingsOpen) leaveSettings();
											// A file import's result (or none): stays until dismissed, like a link import's.
											showImportNotice(warning);
											setNewBot(false);
										}}
									/>
								) : null}
							</Suspense>
						</LazyBoundary>
					</NavDotContext.Provider>
				</AvatarImagesContext.Provider>
			</AvatarsContext.Provider>
		</PrimaryContext.Provider>
	);
}
