// A bot's page in Settings (docs/settings-design.md; it replaced the right-hand bot panel): everything about one bot that
// is not the chat, in nine sections (layout slice 4) — About (identity), Notifications, Model, Routines, Memory,
// Connected apps, Safety (Computer access, Websites, Responsibility), Usage, Danger zone (Start over, Delete). The
// sections are the panel's components, moved.
import { Suspense, useCallback, useEffect, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotContextInfo, type BotInfo, UnauthorizedError } from "./api.ts";
import { displayName } from "./avatar.ts";
import { BotConnectorsSection } from "./BotConnectors.tsx";
import { BotNotify } from "./BotNotify.tsx";
import { Card } from "./Card.tsx";
import { ComputerRow } from "./ComputerRow.tsx";
import { closedContextStatus } from "./context-words.ts";
import { DeleteBot } from "./DeleteBot.tsx";
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import { BotModelSection } from "./ModelSelect.tsx";
import { MemorySection, UsageSection } from "./Panels.tsx";
import type { PushStatus } from "./push.ts";
import { ResponsibilityRow } from "./ResponsibilityRow.tsx";
import { RoleRow } from "./RoleRow.tsx";
import { RoutinesSection } from "./Routines.tsx";
import { SitesSection } from "./Sites.tsx";

/** Identity only: avatar, name, address, and the folded "What it does" and Tools. */
export function About({
	bot,
	name,
	onChanged,
	onUnauthorized,
	inGroupChat,
}: {
	bot: BotInfo;
	name: string;
	onChanged: (bot: BotInfo) => void;
	onUnauthorized: () => void;
	inGroupChat?: boolean;
}) {
	// Group-chat turns never offer `propose_bot`, `propose_app`, `generate_image`, or `job` (bots.ts): About in a room does not list them.
	const aboutTools = (bot.tools ?? []).filter(
		(tool) =>
			!(
				inGroupChat &&
				(tool === "propose_bot" ||
					tool === "propose_app" ||
					tool === "generate_image" ||
					tool === "job")
			),
	);
	return (
		<Card id="about" title={tr("About")}>
			<div className="about">
				<Avatar slug={bot.slug} name={name} role={bot.role} size={40} />
				<div className="about-name">
					<strong>{name}</strong>
					<span className="address">{tr("Address: {address}", { address: bot.slug })}</span>
				</div>
			</div>
			<RoleRow
				bot={bot}
				name={name}
				tools={aboutTools}
				onChanged={onChanged}
				onUnauthorized={onUnauthorized}
			/>
		</Card>
	);
}

/** Clear persisted browser cookies and active browser session for this bot (docs/browser-design.md Slice 2). */
function ClearBrowserData(props: { slug: string; name: string; onUnauthorized: () => void }) {
	const { slug, name, onUnauthorized } = props;
	const [busy, setBusy] = useState(false);
	const [cleared, setCleared] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const run = async (): Promise<void> => {
		setBusy(true);
		setError(undefined);
		setCleared(false);
		try {
			const res = await fetch(`/api/bots/${encodeURIComponent(slug)}/browser/data`, {
				method: "DELETE",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
			});
			if (res.status === 401) {
				onUnauthorized();
				return;
			}
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error || `HTTP ${res.status}`);
			}
			setCleared(true);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="danger-block" id="clear-browser-data">
			<h4>{tr("Browser data")}</h4>
			<p className="quiet">
				{tr("Sign {name} out of websites and clear its saved browser cookies.", { name })}
			</p>
			<div className="card-actions">
				<button type="button" className="danger-ghost" disabled={busy} onClick={() => void run()}>
					{busy ? tr("Clearing…") : tr("Clear browser data")}
				</button>
			</div>
			{cleared ? (
				<p className="quiet" role="status">
					{tr("Browser cookies and saved site data cleared.")}
				</p>
			) : null}
			{error ? <Alert message={tr("Couldn't clear browser data.")} details={error} live /> : null}
		</div>
	);
}

/** Start over, inside the Danger zone: the bot forgets the earlier messages (they stay in the history). */
function StartOver(props: { slug: string; name: string; onUnauthorized: () => void }) {
	const { slug, name, onUnauthorized } = props;
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const run = async (): Promise<void> => {
		setBusy(true);
		setError(undefined);
		try {
			await api.reset(slug);
			setConfirming(false);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="danger-block" id="start-over">
			<h4>{tr("Start over")}</h4>
			<p className="quiet">
				{tr(
					"{name} stops seeing the earlier messages and starts fresh. They stay in the history.",
					{ name },
				)}
			</p>
			{confirming ? (
				<div
					className="confirm"
					role="alertdialog"
					aria-label={tr("Start over with {name}?", { name })}
				>
					<p>{tr("Start over with {name}?", { name })}</p>
					<div className="card-actions">
						<button type="button" className="danger" disabled={busy} onClick={() => void run()}>
							{tr("Start over")}
						</button>
						<button
							type="button"
							className="ghost"
							disabled={busy}
							onClick={() => setConfirming(false)}
						>
							{tr("Cancel")}
						</button>
					</div>
				</div>
			) : (
				<div className="card-actions">
					<button type="button" className="danger-ghost" onClick={() => setConfirming(true)}>
						{tr("Start over…")}
					</button>
				</div>
			)}
			{error ? <Alert message={tr("Couldn't start over.")} details={error} live /> : null}
		</div>
	);
}

function WebAccessRow() {
	return (
		<div className="role-row" id="web-access">
			<h4>{tr("Web search & browser")}</h4>
			<p className="quiet">
				{tr(
					"Public web search & reading: Enabled (safe mode). Opens links you share or from search results; asks before unfamiliar links or submitting forms.",
				)}
			</p>
		</div>
	);
}

/** Delete, inside the Danger zone: not for the main bot (the server refuses it too); disabled while the bot works. */
function Delete(props: {
	bot: BotInfo;
	name: string;
	working: boolean;
	onDeleted: (slug: string) => void;
	onUnauthorized: () => void;
}) {
	const { bot, name, working, onDeleted, onUnauthorized } = props;
	return (
		<div className="danger-block" id="delete">
			<h4>{tr("Delete")}</h4>
			{bot.primary ? (
				<p className="quiet">{tr("{name} is your main bot, so it can't be deleted.", { name })}</p>
			) : (
				<>
					<p className="quiet">
						{tr("{name} disappears from Pot with its notes and files.", { name })}
					</p>
					<DeleteBot
						slug={bot.slug}
						name={name}
						working={working}
						onDeleted={onDeleted}
						onUnauthorized={onUnauthorized}
					/>
				</>
			)}
		</div>
	);
}

const loadContextPanel = () => import("./ContextPanel.tsx");
const [ContextPanel, resetContextPanel] = lazyScreen(() =>
	loadContextPanel().then((m) => m.ContextPanel),
);
const prefetchContextPanel = (): void => void loadContextPanel().catch(() => {});

/** Closed "Chat length" fold right above Danger zone; opens the lazy Context Compaction panel on click. */
function ChatLengthFold(props: { slug: string; onUnauthorized: () => void }) {
	const { slug, onUnauthorized } = props;
	const [open, setOpen] = useState(false);
	const [info, setInfo] = useState<BotContextInfo | undefined>();
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | undefined>();

	const refresh = useCallback(() => {
		setLoading(true);
		setError(undefined);
		return api
			.botContext(slug)
			.then((data) => setInfo(data))
			.catch((cause: unknown) => {
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => setLoading(false));
	}, [slug, onUnauthorized]);

	useEffect(() => {
		setInfo(undefined);
		setOpen(false);
		let alive = true;
		setLoading(true);
		setError(undefined);
		void api
			.botContext(slug)
			.then((data) => {
				if (alive) setInfo(data);
			})
			.catch((cause: unknown) => {
				if (!alive) return;
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [slug, onUnauthorized]);

	const status = closedContextStatus(info);
	return (
		<details
			id="chat-length"
			className="card context-fold"
			open={open}
			onToggle={(event) => {
				const nowOpen = event.currentTarget.open;
				setOpen(nowOpen);
				if (nowOpen) void refresh();
			}}
		>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: native <summary> is interactive; pointer/focus only prefetches the lazy chunk. */}
			<summary
				className="context-summary"
				onPointerEnter={prefetchContextPanel}
				onFocus={prefetchContextPanel}
			>
				<span>{tr("Chat length")}</span>
				{status ? <span className="context-status-pill">{status}</span> : null}
			</summary>
			{open ? (
				<LazyBoundary
					title="Chat length"
					active={open}
					onClose={() => setOpen(false)}
					onReset={resetContextPanel}
				>
					<Suspense fallback={null}>
						<ContextPanel
							slug={slug}
							info={info}
							loading={loading}
							error={error}
							onUpdated={setInfo}
							onUnauthorized={onUnauthorized}
						/>
					</Suspense>
				</LazyBoundary>
			) : null}
		</details>
	);
}

/** The sections of a bot's Settings page (the h1 is drawn by the shell). */
export function BotPage(props: {
	bot: BotInfo;
	busy: boolean;
	/** slug → display name of every bot (for other bots' notes). */
	names?: Record<string, string>;
	onChanged: (bot: BotInfo) => void;
	/** The bot was deleted: the app leaves its page. */
	onDeleted?: (slug: string) => void;
	onUnauthorized: () => void;
	/** Non-zero when the Websites add field should take focus (an error action asked for it); `onFocusedSites` resets it. */
	focusSites?: number;
	onFocusedSites?: () => void;
	/** M7c: this device's push status (App.tsx's `getStatus()` reading) and whether this bot is in a group chat. */
	deviceStatus?: PushStatus;
	inGroupChat?: boolean;
}) {
	const {
		bot,
		busy,
		names,
		onChanged,
		onDeleted,
		onUnauthorized,
		focusSites,
		onFocusedSites,
		deviceStatus,
		inGroupChat,
	} = props;
	const name = displayName(bot);
	return (
		<>
			<About
				bot={bot}
				name={name}
				onChanged={onChanged}
				onUnauthorized={onUnauthorized}
				inGroupChat={inGroupChat}
			/>
			<Card id="notifications" title={tr("Notifications")}>
				<BotNotify
					bot={bot}
					deviceStatus={deviceStatus}
					inGroupChat={inGroupChat}
					onChanged={onChanged}
					onUnauthorized={onUnauthorized}
				/>
			</Card>
			<BotModelSection
				bot={bot}
				botName={name}
				busy={busy}
				onChanged={onChanged}
				onUnauthorized={onUnauthorized}
			/>
			<RoutinesSection slug={bot.slug} botName={name} onUnauthorized={onUnauthorized} />
			<MemorySection slug={bot.slug} botName={name} names={names} onUnauthorized={onUnauthorized} />
			<BotConnectorsSection
				bot={bot}
				botName={name}
				onChanged={onChanged}
				onUnauthorized={onUnauthorized}
			/>
			<Card id="safety" title={tr("Safety")}>
				<ComputerRow bot={bot} busy={busy} onChanged={onChanged} onUnauthorized={onUnauthorized} />
				<WebAccessRow />
				<SitesSection
					bot={bot}
					botName={name}
					busy={busy}
					onChanged={onChanged}
					onUnauthorized={onUnauthorized}
					focusRequest={focusSites}
					onFocused={onFocusedSites}
				/>
				<ResponsibilityRow
					bot={bot}
					busy={busy}
					onChanged={onChanged}
					onUnauthorized={onUnauthorized}
				/>
			</Card>
			<UsageSection slug={bot.slug} botName={name} onUnauthorized={onUnauthorized} />
			<ChatLengthFold slug={bot.slug} onUnauthorized={onUnauthorized} />
			<Card id="danger" title={tr("Danger zone")} danger>
				<ClearBrowserData slug={bot.slug} name={name} onUnauthorized={onUnauthorized} />
				<StartOver slug={bot.slug} name={name} onUnauthorized={onUnauthorized} />
				<Delete
					bot={bot}
					name={name}
					working={busy}
					onDeleted={(slug) => onDeleted?.(slug)}
					onUnauthorized={onUnauthorized}
				/>
			</Card>
		</>
	);
}
