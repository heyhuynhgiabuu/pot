// The Settings dialog (docs/settings-design.md, M2.7; the modal of Grok Bot S35): a centred dialog over the dimmed chat,
// a nav of links with icons on the left — General, Computer, Permissions, Vault, Usage, AI accounts, then a separate Bots
// group at the end — and the chosen page on the right, one column, one h1. Below 768px it fills the screen and the nav
// is the first screen; a page opens with a back arrow. The URL (hash) is the place (settings.ts), so reload and Back
// work; focus moves to the page's h1 on every move, stays inside the dialog, and goes back to whatever opened it when it closes.
import { lazy, type ReactNode, type Ref, Suspense, useEffect, useRef, useState } from "react";
import type { BotInfo, ModelGroup } from "./api.ts";
import { displayName } from "./avatar.ts";
import { BotPage } from "./BotPage.tsx";
import { ComputerPage } from "./Computer.tsx";
import { restoreFocus } from "./dialog.ts";
import { tr } from "./i18n.ts";
import { Avatar, Icon } from "./icons.tsx";
import { Modal } from "./Modal.tsx";
import { ModelsPage } from "./ModelsPage.tsx";
import { PermissionsPage } from "./Permissions.tsx";
import type { PushStatus } from "./push.ts";
import { GeneralPage, UsagePage } from "./SettingsPages.tsx";
import { formatPlace, NARROW_QUERY, navBots, type SettingsPlace } from "./settings.ts";
import { VaultPage } from "./VaultPage.tsx";

const SkillsPage = lazy(() => import("./SkillsPage.tsx").then((m) => ({ default: m.SkillsPage })));

/** What the Settings dialog needs from the app: where it is, the bots, and what to call when something changes. */
export type SettingsProps = {
	place: SettingsPlace;
	/** Undefined while the first list is loading. */
	bots: BotInfo[] | undefined;
	busyOf: (bot: BotInfo) => boolean;
	/** The close × (and Esc): back to the chat that was open. */
	onBack: () => void;
	/** On a wide screen `#/settings` shows General: the URL is changed to say so (no new history entry). */
	onReplace: (place: SettingsPlace) => void;
	onChanged: (bot: BotInfo) => void;
	onDeleted: (slug: string) => void;
	onUnauthorized: () => void;
	/** Share the saved timezone with the focused card's snooze menu. */
	onTimezoneSaved?: (timezone: string) => void;
	/** Opens the existing Connect apps dialog after closing Settings. */
	onConnectApps?: () => void;
	/** Sign out this browser and every other one (General › Account). */
	onSignOutEverywhere: () => Promise<string | undefined>;
	/** Called when model providers connect, save keys, or sign out so bot models refresh immediately. */
	onModelsChanged?: () => void;
	/** Non-zero when the bot page should put the focus in its Websites add field; `onFocusedSites` resets it. */
	focusSites: number;
	onFocusedSites: () => void;
	/** M7c: this device's push status (App.tsx reads `getStatus()` once) and what the device row changed it to. */
	pushStatus?: PushStatus;
	onPushStatus?: (next: PushStatus) => void;
	/** Drawn instead of the browser's own reading (the server render in the tests; the page never sets it). */
	pushState?: { iosInstall: boolean; secure: boolean };
	/** Drawn instead of loading available models (for server renders in tests). */
	initialModelGroups?: ModelGroup[];
	/** Drawn instead of a models load error (for server renders in tests). */
	initialModelsError?: string;
	/** Is this bot a member of a group chat? Then its page says a room notifies when any member has its switch on. */
	inGroupChat?: (slug: string) => boolean;
};

function narrowList(): MediaQueryList | undefined {
	return typeof window !== "undefined" && typeof window.matchMedia === "function"
		? window.matchMedia(NARROW_QUERY)
		: undefined;
}

/** Is the window narrow (below 768px)? The nav and a page are then two screens, not two columns. */
function useNarrow(): boolean {
	const [narrow, setNarrow] = useState(() => narrowList()?.matches === true);
	useEffect(() => {
		const list = narrowList();
		if (!list) return;
		const update = (): void => setNarrow(list.matches);
		update();
		list.addEventListener("change", update);
		return () => list.removeEventListener("change", update);
	}, []);
	return narrow;
}

/** The Settings dialog for the window's width. */
export function Settings(props: SettingsProps) {
	return <SettingsView {...props} narrow={useNarrow()} />;
}

type Page = Exclude<SettingsPlace, { page: "index" }>;

const TITLES = {
	general: "General",
	computer: "Computer",
	permissions: "Permissions",
	usage: "Usage",
	vault: "Vault",
	skills: "Skills",
	models: "AI accounts",
} as const;

/** The page that is shown: `#/settings` alone is General on a wide screen (the nav on a narrow one). */
function shownPage(place: SettingsPlace, narrow: boolean): Page | undefined {
	if (place.page !== "index") return place;
	return narrow ? undefined : { page: "general" };
}

function NavLink(props: { to: SettingsPlace; current: boolean; children: ReactNode }) {
	return (
		<a href={formatPlace(props.to)} aria-current={props.current ? "page" : undefined}>
			{props.children}
		</a>
	);
}

function SettingsNav(props: {
	shown: Page | undefined;
	bots: BotInfo[] | undefined;
	narrow: boolean;
	headingRef: Ref<HTMLHeadingElement>;
}) {
	const { shown, bots, narrow } = props;
	return (
		<nav className="settings-nav" aria-label={tr("Settings")}>
			{narrow ? (
				<h1 id="settings-nav-title" ref={props.headingRef} tabIndex={-1}>
					{tr("Settings")}
				</h1>
			) : null}
			<ul className="settings-links">
				<li>
					<NavLink to={{ page: "general" }} current={shown?.page === "general"}>
						<Icon name="settings" size={14} />
						<span>{tr("General")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "computer" }} current={shown?.page === "computer"}>
						<Icon name="monitor" size={14} />
						<span>{tr("Computer")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "permissions" }} current={shown?.page === "permissions"}>
						<Icon name="shield" size={14} />
						<span>{tr("Permissions")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "vault" }} current={shown?.page === "vault"}>
						<Icon name="lock" size={14} />
						<span>{tr("Vault")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "skills" }} current={shown?.page === "skills"}>
						<Icon name="note" size={14} />
						<span>{tr("Skills")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "usage" }} current={shown?.page === "usage"}>
						<Icon name="usage" size={14} />
						<span>{tr("Usage")}</span>
					</NavLink>
				</li>
				<li>
					<NavLink to={{ page: "models" }} current={shown?.page === "models"}>
						<Icon name="sparkle" size={14} />
						<span>{tr("AI accounts")}</span>
					</NavLink>
				</li>
			</ul>
			{/* biome-ignore lint/a11y/useSemanticElements: nav group is not a form fieldset; WebKit drops the list role when list-style is none */}
			<div className="nav-group" role="group" aria-labelledby="settings-nav-bots">
				<span className="nav-label" id="settings-nav-bots">
					<Icon name="bot" size={14} />
					<span>{tr("Bots")}</span>
				</span>
				{bots === undefined ? (
					<div className="skeleton line" aria-hidden="true" />
				) : (
					<ul className="settings-links" aria-labelledby="settings-nav-bots">
						{navBots(bots).map((bot) => (
							<li key={bot.slug}>
								<NavLink
									to={{ page: "bot", slug: bot.slug }}
									current={shown?.page === "bot" && shown.slug === bot.slug}
								>
									<Avatar slug={bot.slug} name={displayName(bot)} role={bot.role} size={20} />
									<span className="nav-name">{displayName(bot)}</span>
								</NavLink>
							</li>
						))}
					</ul>
				)}
			</div>
		</nav>
	);
}

/** The page's own body for `page` (its h1 is drawn by the shell). */
function PageBody(props: SettingsProps & { page: Page }) {
	const { page, bots, busyOf, onUnauthorized } = props;
	if (page.page === "general")
		return (
			<GeneralPage
				onUnauthorized={onUnauthorized}
				onSignOutEverywhere={props.onSignOutEverywhere}
				onTimezoneSaved={props.onTimezoneSaved}
				pushStatus={props.pushStatus}
				onPushStatus={props.onPushStatus}
				pushState={props.pushState}
				initialModelGroups={props.initialModelGroups}
				initialModelsError={props.initialModelsError}
			/>
		);
	if (page.page === "permissions")
		return (
			<PermissionsPage
				bots={bots}
				onUnauthorized={onUnauthorized}
				onConnectApps={props.onConnectApps}
			/>
		);
	if (page.page === "computer") return <ComputerPage onUnauthorized={onUnauthorized} />;
	if (page.page === "models")
		return <ModelsPage onUnauthorized={onUnauthorized} onModelsChanged={props.onModelsChanged} />;
	if (page.page === "vault") return <VaultPage onUnauthorized={onUnauthorized} />;
	if (page.page === "skills")
		return (
			<Suspense fallback={<div className="skeleton line" />}>
				<SkillsPage
					bots={bots}
					focusBot={page.bot}
					focusSkill={page.skill}
					onUnauthorized={onUnauthorized}
				/>
			</Suspense>
		);
	if (page.page === "usage") return <UsagePage bots={bots} onUnauthorized={onUnauthorized} />;
	const bot = bots?.find((candidate) => candidate.slug === page.slug);
	if (!bots) return <div className="skeleton line" />;
	if (!bot)
		return (
			<p className="quiet">
				{tr("That bot isn't here any more.")}{" "}
				<a href={formatPlace({ page: "general" })}>{tr("Go to General")}</a>
			</p>
		);
	return (
		<BotPage
			key={bot.slug}
			bot={bot}
			busy={busyOf(bot)}
			names={Object.fromEntries(bots.map((other) => [other.slug, displayName(other)]))}
			onChanged={props.onChanged}
			onDeleted={props.onDeleted}
			onUnauthorized={onUnauthorized}
			focusSites={props.focusSites}
			onFocusedSites={props.onFocusedSites}
			deviceStatus={props.pushStatus}
			inGroupChat={props.inGroupChat?.(bot.slug)}
		/>
	);
}

function titleOf(page: Page, bots: BotInfo[] | undefined): string {
	if (page.page !== "bot") return tr(TITLES[page.page]);
	const bot = bots?.find((candidate) => candidate.slug === page.slug);
	if (bot) return displayName(bot);
	return bots ? tr("Bot not found") : displayName({ slug: page.slug, name: "" });
}

/** The dialog for a given width (`narrow` is a prop so a server-side render can show either layout). */
export function SettingsView(props: SettingsProps & { narrow: boolean }) {
	const { place, bots, narrow, onReplace, onBack } = props;
	const shown = shownPage(place, narrow);
	const heading = useRef<HTMLHeadingElement>(null);
	const where = formatPlace(place);
	const normalize = place.page === "index" && !narrow;

	// Wide screen on `#/settings`: say which page this is.
	useEffect(() => {
		if (normalize) onReplace({ page: "general" });
	}, [normalize, onReplace]);

	// The dialog remembers what opened it (a sidebar row, the account button, the composer) and gives the focus back on
	// close; when the opener is hidden (the narrow drawer closed under it) the sidebar toggle takes it, and a reload — no
	// opener at all — leaves it to the chat's own heading.
	useEffect(() => {
		const opener =
			document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
		return () => restoreFocus(opener);
	}, []);

	// Focus moves to the page's h1 when the place changes (not when the width does). A Websites request (an error action
	// asked to add a website) puts the focus in that field instead; on any other page it is dropped.
	const websites = useRef(props.focusSites > 0);
	websites.current = props.focusSites > 0;
	const { onFocusedSites } = props;
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when the place changes, and only then
	useEffect(() => {
		if (websites.current && shown?.page === "bot") return;
		if (websites.current) onFocusedSites();
		heading.current?.focus();
	}, [where]);

	return (
		// Esc is the app's own rule (App.tsx: settings.ts's `settingsShortcut`, which stands down for a menu, a field or the
		// time zone popover), so the native request does not close it here.
		<Modal
			id="settings-dialog"
			className={narrow ? "settings-modal narrow" : "settings-modal"}
			labelledBy={shown ? "settings-page-title" : "settings-nav-title"}
			onClose={onBack}
			escapeCloses={false}
		>
			<div className="settings-bar">
				<button
					type="button"
					className="ghost icon-btn"
					aria-label={tr("Close settings")}
					onClick={onBack}
				>
					<Icon name="x" />
				</button>
			</div>
			<div className={narrow ? "settings narrow" : "settings"}>
				{!narrow || !shown ? (
					<SettingsNav shown={shown} bots={bots} narrow={narrow} headingRef={heading} />
				) : null}
				{shown ? (
					<div className="settings-page" key={where}>
						<div className="settings-column">
							<header className="settings-head">
								{narrow ? (
									<a className="back-arrow" href={formatPlace({ page: "index" })}>
										<Icon name="arrow-left" />
										<span className="sr-only">All settings</span>
									</a>
								) : null}
								<h1 id="settings-page-title" ref={heading} tabIndex={-1}>
									{titleOf(shown, bots)}
								</h1>
							</header>
							<PageBody {...props} page={shown} />
						</div>
					</div>
				) : null}
			</div>
		</Modal>
	);
}
