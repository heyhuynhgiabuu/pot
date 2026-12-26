// Shared types, helpers, and small row/card primitives used across the Connect apps views.
import type { ReactNode, RefObject } from "react";
import { Alert } from "../Alert.tsx";
import {
	api,
	type BotInfo,
	type ConnectorPresetInfo,
	type ConnectorServerInfo,
	type ConnectorStatusInfo,
} from "../api.ts";
import { ConnectedIconStack, ServerIcon } from "../ConnectedIcons.tsx";
import { appLabel } from "../cards.ts";
import {
	checkKey,
	connectedIcons,
	DEFAULT_ACCOUNT,
	rowButton,
	type ServerCheck,
	serverStateText,
} from "../connectors.ts";
import { tr } from "../i18n.ts";
import { Icon } from "../icons.tsx";

/** Which screen the dialog shows. `detail` names one account of one server. */
export type ConnectView =
	| { at: "list" }
	| { at: "manage" }
	| { at: "search" }
	| { at: "detail"; server: string; account: string }
	/** A catalog app's own page (docs/app-catalog-design.md §7). */
	| { at: "app"; id: string; account?: string }
	/** The one Google client the four Google apps share (docs/google-design.md D3, §4, M10 Google slice C). */
	| { at: "google" }
	/** An App Pack detail page (key form, tools, approval, source files). */
	| { at: "pack"; id: string };

/** The one sentence that says what the whole dialog is for (and where a key goes). */
export const CONNECT_INTRO =
	"Apps your bots can use. A key you save stays on this computer and is never shown to bots.";

/** A body for `POST /api/connectors/servers`, as the add form builds it. */
export type AddBody = {
	name: string;
	url: string;
	kind: "bearer" | "api-key";
	header?: string;
	allowPrivate?: true;
};

/** The bot's record as the server has it now (`GET /api/bots`): what a list-replaces PATCH must be built from. */
export const readBot = async (slug: string): Promise<BotInfo | undefined> =>
	(await api.bots()).find((one) => one.slug === slug);

/** Where a view's heading is, so that entering it can move the focus there (`tabIndex={-1}`). */
export type HeadingRef = { headingRef?: RefObject<HTMLHeadingElement | null> };

/** Whether a row's state words add nothing beyond its button and should be kept for screen readers only. */
export function isPlainRowState(text: string): boolean {
	return text === "Connected" || text === "Not connected";
}

/** The state in plain words at the right of a row: green when it answers, amber when it waits for a key. */
export function ServerStateLine(props: { check: ServerCheck | undefined; hidePlain?: boolean }) {
	const state = props.check?.state ?? "checking";
	const text = serverStateText(props.check);
	const hidden = props.hidePlain === true && isPlainRowState(text);
	return (
		<span className={hidden ? `connect-state ${state} sr-only` : `connect-state ${state}`}>
			{text}
		</span>
	);
}

/**
 * The "N connected ›" button: a stack of the connected apps' icons, the count, then the chevron (the owner's screenshot).
 * It is a button even at zero, so the way to Manage never moves.
 */
export function ConnectedSummary(props: {
	servers: readonly ConnectorServerInfo[];
	checks: Record<string, ServerCheck>;
	presets?: readonly ConnectorPresetInfo[];
	statuses?: Record<string, readonly ConnectorStatusInfo[]>;
	onOpen: () => void;
}) {
	const { servers, checks, presets = [], statuses = {}, onOpen } = props;
	const icons = connectedIcons(servers, checks, presets, statuses);
	return (
		<button type="button" className="connected-summary" onClick={onOpen}>
			<ConnectedIconStack icons={icons} />
			<span className="connected-count">{tr("{count} connected", { count: icons.length })}</span>
			<Icon name="chevron-right" size={14} />
			<span className="sr-only">{tr("Manage apps")}</span>
		</button>
	);
}

/** One row of the list: name and address on the left, the state and the one button (or stretched card trigger in Manage) on the right. */
export function ServerRow(props: {
	server: ConnectorServerInfo;
	check: ServerCheck | undefined;
	onOpen: () => void;
	/** The quiet second line; the address by default (Manage says "Added by you" instead). */
	subline?: string;
	/** The larger mark of the Manage list. */
	big?: boolean;
	/** Manage card mode: the app name is the stretched card button, with visible state text and no pill button. */
	card?: boolean;
}) {
	const { server, check, onOpen, subline, big, card = false } = props;
	const state = check?.state ?? "checking";
	const label = appLabel(server.name);
	const stateText = serverStateText(check);
	const action = rowButton(state);
	const plain = isPlainRowState(stateText);
	return (
		<li className={plain ? "connect-row" : "connect-row has-state"} data-server={server.name}>
			<ServerIcon icon="globe" size={big ? "big" : undefined} />
			<span className="connect-row-text">
				{card ? (
					<button
						type="button"
						className="connect-row-card"
						aria-label={`${label}, ${stateText}`}
						onClick={onOpen}
					>
						<span className="connect-row-name">{label}</span>
					</button>
				) : (
					<span className="connect-row-name">{label}</span>
				)}
				<span className="connect-row-origin">{subline ?? server.origin}</span>
			</span>
			<span className="connect-row-end">
				<ServerStateLine check={check} hidePlain={!card} />
				{card ? null : (
					<button
						type="button"
						className="ghost small"
						aria-label={`${action} ${label}`}
						onClick={onOpen}
					>
						{action}
					</button>
				)}
			</span>
		</li>
	);
}

/** The rows of a list of servers, with each one's state on its default account. */
export function Rows(props: {
	servers: readonly ConnectorServerInfo[];
	checks: Record<string, ServerCheck>;
	onOpen: (server: string) => void;
	/** "results" draws them as the grid of the search view. */
	className?: string;
	/** The list's own name (omitted where a heading already names it). */
	label?: string;
	labelledBy?: string;
	subline?: (server: ConnectorServerInfo) => string;
	big?: boolean;
}) {
	const { servers, checks, onOpen, className, label, labelledBy, subline, big } = props;
	return (
		<ul
			className={className === undefined ? "connect-rows" : `connect-rows ${className}`}
			aria-label={label}
			aria-labelledby={labelledBy}
		>
			{servers.map((server) => (
				<ServerRow
					key={server.name}
					server={server}
					check={checks[checkKey(server.name, DEFAULT_ACCOUNT)]}
					subline={subline?.(server)}
					big={big}
					onOpen={() => onOpen(server.name)}
				/>
			))}
		</ul>
	);
}

/** One label/value row inside an Information card. */
export function InfoRow(props: { label: string; children: ReactNode }) {
	return (
		<div className="info-row">
			<dt>{props.label}</dt>
			<dd>{props.children}</dd>
		</div>
	);
}

/** Grok-style Information card shared by catalog app pages and hand-added server pages. */
export function InformationCard(props: { id: string; children: ReactNode }) {
	return (
		<section className="connect-card" aria-labelledby={props.id}>
			<h4 id={props.id}>Information</h4>
			<dl className="info-rows">{props.children}</dl>
		</section>
	);
}

/** The search field, shared by the list (its own line) and the search view (the header). */
export function SearchField(props: {
	fieldRef?: RefObject<HTMLInputElement | null>;
	query: string;
	onQuery: (query: string) => void;
}) {
	const { fieldRef, query, onQuery } = props;
	return (
		<div className="connect-search-field">
			<label className="sr-only" htmlFor="connect-search">
				Search apps
			</label>
			<Icon name="search" size={14} />
			<input
				id="connect-search"
				name="search-apps"
				ref={fieldRef}
				value={query}
				onChange={(event) => onQuery(event.target.value)}
				placeholder={tr("Search apps")}
				autoComplete="off"
				autoCapitalize="none"
				spellCheck={false}
			/>
		</div>
	);
}

/**
 * The list could not be read at all: one sentence, the reason behind Details, and a Retry that asks again. It exists as a
 * view because a first load that fails must never sit on the skeleton for ever (review M1) — and because a button that
 * appears in the dialog is worth a markup test.
 */
export function LoadFailure(props: { reason: string | undefined; onRetry: () => void }) {
	const { reason, onRetry } = props;
	return (
		<Alert
			message="Couldn't load your apps."
			details={reason}
			live
			action={{ label: "Try again", onClick: onRetry }}
		/>
	);
}
