// Catalog list and search views for the Connect apps dialog.
import type { RefObject } from "react";
import type { ConnectorPresetInfo, ConnectorServerInfo, ConnectorStatusInfo } from "../api.ts";
import { ServerIcon } from "../ConnectedIcons.tsx";
import {
	type PresetAttempt,
	presetProblem,
	presetView,
	type ServerCheck,
	visibleServers,
} from "../connectors.ts";
import { isGoogleApp } from "../google-setup.ts";
import { tr } from "../i18n.ts";
import { AddForm } from "./AddForm.tsx";
import {
	type AddBody,
	CONNECT_INTRO,
	ConnectedSummary,
	type HeadingRef,
	isPlainRowState,
	Rows,
	SearchField,
} from "./shared.tsx";

/**
 * The app catalog (docs/app-catalog-design.md §2, §7): one row per app — the same tile as a server's row, with its own
 * logo in place of the globe (app-logos.ts) and its name — then its state (sr-only when plain Connected / Not connected,
 * visible when it carries a reason or problem) and the button that opens its page.
 */
export function PresetRows(props: {
	presets: readonly ConnectorPresetInfo[];
	statuses?: Record<string, readonly ConnectorStatusInfo[]>;
	/** What the person last learned about each app (the outcome and pi-bot's own sentence, when it had one). */
	outcomes?: Record<string, PresetAttempt>;
	googleClientMissing?: boolean;
	loopback?: boolean;
	onOpen?: (id: string) => void;
	onOpenSecureAccess?: () => void;
}) {
	const {
		presets,
		statuses = {},
		outcomes = {},
		googleClientMissing = false,
		loopback,
		onOpen,
		onOpenSecureAccess,
	} = props;
	return (
		<ul className="connect-rows presets" aria-label={tr("Apps to connect")}>
			{presets.map((preset) => {
				const attempt = outcomes[preset.id];
				const outcome = attempt?.outcome;
				const needsGoogleSetup =
					googleClientMissing &&
					isGoogleApp(preset.id) &&
					!preset.connected &&
					preset.state !== "unavailable";
				const view = presetView(preset, {
					problem: presetProblem(statuses, preset.id),
					needsGoogleSetup,
					...(outcome === undefined ? {} : { outcome }),
					...(attempt?.message === undefined ? {} : { message: attempt.message }),
					...(loopback === undefined ? {} : { loopback }),
				});
				const shown = needsGoogleSetup ? { ...view, action: "Open" } : view;
				const plain = isPlainRowState(shown.text);
				return (
					<li
						className={plain ? "connect-row preset" : "connect-row preset has-state"}
						data-app-id={preset.id}
						key={preset.id}
					>
						<ServerIcon icon={preset.icon} />
						<span className="connect-row-text">
							<span className="connect-row-name">{preset.label}</span>
						</span>
						<span className="connect-row-end">
							<span
								className={
									plain ? `connect-state ${shown.tone} sr-only` : `connect-state ${shown.tone}`
								}
							>
								{shown.text}
								{!needsGoogleSetup && outcome === "unavailable-here" && onOpenSecureAccess ? (
									<>
										{" "}
										<button type="button" className="link" onClick={onOpenSecureAccess}>
											{tr("Open Secure access")}
										</button>
									</>
								) : null}
							</span>
							{shown.action && onOpen ? (
								<button
									type="button"
									className="ghost small"
									aria-label={`${tr(shown.action)} ${preset.label}`}
									onClick={() => onOpen(preset.id)}
								>
									{tr(shown.action)}
								</button>
							) : null}
						</span>
					</li>
				);
			})}
		</ul>
	);
}

/** The list: the search, the catalog, the rows, the sentences for "none", and the add form. */
export function ListView(props: {
	servers: readonly ConnectorServerInfo[];
	/** The app catalog, above the owner's rows (docs/app-catalog-design.md PR A): listed, never acted on. */
	presets: readonly ConnectorPresetInfo[];
	/** What the bots report, what the person last learned about each app, and the way into an app's page. */
	statuses?: Record<string, readonly ConnectorStatusInfo[]>;
	outcomes?: Record<string, PresetAttempt>;
	googleClientMissing?: boolean;
	loopback?: boolean;
	onOpenApp?: (id: string) => void;
	/** Opens the one Google client's setup page (docs/google-design.md D3, §4: Connect apps › Google setup). */
	onOpenGoogle?: () => void;
	onOpenSecureAccess?: () => void;
	checks: Record<string, ServerCheck>;
	onOpen: (server: string) => void;
	onManage: () => void;
	onAdded: (body: AddBody) => Promise<void>;
	onUnauthorized: () => void;
	query?: string;
	onQuery?: (query: string) => void;
	searchRef?: RefObject<HTMLInputElement | null>;
	/** When true, the dialog places Search in the sticky top bar and this row renders the scrollable title instead. */
	searchInHead?: boolean;
}) {
	const {
		servers,
		presets,
		statuses,
		outcomes,
		googleClientMissing,
		loopback,
		onOpenApp,
		onOpenGoogle,
		onOpenSecureAccess,
		checks,
		onOpen,
		onManage,
		onAdded,
		onUnauthorized,
		query = "",
		onQuery = () => {},
		searchRef,
		searchInHead = false,
	} = props;
	return (
		<>
			<div className="connect-top">
				{searchInHead ? (
					<h2 id="connect-apps-title">{tr("Connect apps")}</h2>
				) : (
					<SearchField fieldRef={searchRef} query={query} onQuery={onQuery} />
				)}
				<ConnectedSummary
					servers={servers}
					checks={checks}
					presets={presets}
					statuses={statuses}
					onOpen={onManage}
				/>
			</div>
			<p className="hint" id="connect-apps-intro">
				{tr(CONNECT_INTRO)}
			</p>
			{presets.length > 0 ? (
				<PresetRows
					presets={presets}
					statuses={statuses}
					outcomes={outcomes}
					googleClientMissing={googleClientMissing}
					loopback={loopback}
					onOpen={onOpenApp}
					onOpenSecureAccess={onOpenSecureAccess}
				/>
			) : null}
			{onOpenGoogle === undefined ? null : (
				<ul className="google-entry" aria-label={tr("Google setup")}>
					<li className="connect-row has-state" data-google-setup="true">
						<ServerIcon icon="google-shared" />
						<span className="connect-row-text">
							<span className="connect-row-name">{tr("Google setup")}</span>
							<span className="connect-row-origin">
								{tr("One Google client for the four Google apps")}
							</span>
						</span>
						<span className="connect-row-end">
							<button
								type="button"
								className="ghost small"
								aria-label={tr("Open Google setup")}
								onClick={onOpenGoogle}
							>
								{tr("Open")}
							</button>
						</span>
					</li>
				</ul>
			)}
			{/* "No apps yet" only when the catalog is empty too: three apps listed above the sentence would contradict it. */}
			{servers.length === 0 && presets.length === 0 ? (
				<p className="quiet">
					No apps yet. Add your own app below, and your bots can use the tools it offers.
				</p>
			) : null}
			{servers.length > 0 ? (
				<Rows servers={servers} checks={checks} onOpen={onOpen} label="Apps" />
			) : null}
			<AddForm onAdded={onAdded} onUnauthorized={onUnauthorized} />
		</>
	);
}

/**
 * The search view (Grok Bot's own: typing in the box is a screen of its own). The field is in the header, "Clear" at its
 * right end empties it and returns to the list, and the results are a two-column grid of the owner's servers. What it
 * searches is only what is configured here — there is no marketplace behind it — and the empty state says so.
 */
export function SearchView(
	props: {
		servers: readonly ConnectorServerInfo[];
		checks: Record<string, ServerCheck>;
		query: string;
		onOpen: (server: string) => void;
	} & HeadingRef,
) {
	const { servers, checks, query, onOpen, headingRef } = props;
	const found = visibleServers(servers, query);
	return (
		<>
			<h3 className="connect-subtitle" id="connect-results" ref={headingRef} tabIndex={-1}>
				Results
			</h3>
			{found.length === 0 ? (
				<p className="quiet">
					{`No app matches “${query.trim()}”. Only the apps you added are searched.`}
				</p>
			) : (
				<Rows
					servers={found}
					checks={checks}
					onOpen={onOpen}
					className="results"
					labelledBy="connect-results"
				/>
			)}
		</>
	);
}
