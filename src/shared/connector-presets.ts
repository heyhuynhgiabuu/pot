// The app catalog's presets (docs/app-catalog-design.md §2, PR A): Todoist, Notion and Linear, then the four Google apps
// (docs/google-design.md D1-D4, §6 slice B) as static data shipped with the release. Nothing in the catalog is a secret: the URL is the app's public MCP resource, the scope is what the sign-in
// asks for, and the origins are the only hosts the OAuth flow may ever reach (§3, PR B).
//
// A preset is also a SERVER of every install (docs/app-catalog-design.md §2 "Mapping onto the registry"): `createConnectors`
// (connectors.ts) registers each one under `app-<id>` at its own URL with `mcp-oauth` auth, flagged `preset` on the config
// — only when no install-supplied or owner's server already holds that name, and never from `options.servers` (a `preset`
// an install passes on its own server is dropped). The entry is in the registry before the sign-in and after a Disconnect:
// "connected" is a vault fact, not a registry one. A bot that enables an app with no grant reports `reconnect` and nothing is
// fetched (connector-oauth.ts's gate). The owner's client sees the apps in the catalog DTO (`presetCatalogDto`) alone — no
// URL, no origin and nothing a request could be sent to — and never in `GET /api/connectors/servers`'s `servers`.
//
// The reserved names: a CUSTOM server may not take one of them (`connectors.ts` `addServer` refuses it,
// connector-presets.test.ts). An install that already holds a server under one of them — supplied by the install, or a custom
// one from before this rule — keeps it untouched and no app is registered under that name; the catalog then shows that app as
// unavailable with "This app is already set up as a custom connection." and its sign-in does not start. That is the opposite
// of the install-wins rule, which stays for every other name.
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.

import { GOOGLE_ISSUER, GOOGLE_OAUTH_ORIGINS } from "./google-oauth-origins.ts";

/**
 * The apps of the catalog the RELEASE ships, in the order the designs list them (§2; docs/google-design.md D1/D3 for the four
 * Google apps). This is the id set the UI's logo map and the bundled skills are keyed by, so an app added to the catalog
 * without a logo or a skill fails `npm run check`.
 */
export type ConnectorPresetId =
	| "todoist"
	| "notion"
	| "linear"
	| "gmail"
	| "google-calendar"
	| "google-drive"
	| "google-sheets";

/**
 * The id any preset carries. The core's sign-in, registry and setup code takes this rather than the shipped union, so a
 * slice in flight can run a preset before its id ships in the catalog — M10 Google slice A's tests drove a `static-oauth`
 * app this way before slice B added the four Google presets to `CONNECTOR_PRESETS` with their ids.
 */
export type ConnectorAppId = string;

/** Closed catalog category set (chips stay deferred until >= 8-10 catalog apps across >= 3 categories). */
export type ConnectorPresetCategory = "Productivity";

/**
 * The key of an app's logo in the local set (`web/src/app-logos.ts`), which has one mark for every key. A preset can name
 * no other mark, so an app without its logo does not compile; the globe is what a CUSTOM server draws.
 */
export type ConnectorPresetIcon =
	| "todoist"
	| "notion"
	| "linear"
	| "gmail"
	| "google-calendar"
	| "google-drive"
	| "google-sheets";

/** What every preset carries; `allowWrite` and `readTools` are one decision, so they are `ConnectorPreset`'s own. */
type PresetFields = {
	id: ConnectorAppId;
	/** "Todoist" */
	label: string;
	/** What the user can do, not the protocol: "Find tasks and see what's due." */
	description: string;
	/** Who publishes the app (shown in the Information card). */
	developer: string;
	/** Closed category label (shown in the Information card). */
	category: ConnectorPresetCategory;
	/** Bare product host (e.g. "todoist.com"): never an MCP url or OAuth origin. */
	website: string;
	/** The app's own logo, by its key in the local set (web/src/app-logos.ts): inline SVG in the bundle, nothing fetched. */
	icon: ConnectorPresetIcon;
	/** The MCP resource the sign-in is for. */
	url: string;
	scope: string;
	/**
	 * How the sign-in reaches its authorization server. `mcp-oauth` (docs/app-catalog-design.md §3) discovers the server and
	 * registers pi-bot's own client; `static-oauth` (docs/google-design.md D2/D6, M10 slice A) skips both: it uses fixed
	 * metadata for `issuer` and the client the OWNER created, kept in the vault's one `google-client` key.
	 */
	auth: { kind: "mcp-oauth" } | { kind: "static-oauth"; issuer: string };
	/** The bundled SKILL.md (§8, PR E), read by `connector-skills.ts`. */
	skill: string;
	/**
	 * The exact origins the OAuth flow may reach (§3, D6): the resource's and the authorization server's (Todoist has two),
	 * or Google's two for a `static-oauth` app (`google-oauth-origins.ts` `GOOGLE_OAUTH_ORIGINS`).
	 */
	oauthOrigins: readonly string[];
};

/**
 * One app of the catalog. `allowWrite` and `readTools` are one decision and the type enforces it (§2): a grant that
 * allows writes MUST name the tools a bot may call while writes are off — Todoist listed 52 tools and Notion 77, most of
 * them writes, so a name heuristic is not enough — and the read-only Linear resource needs no list, so it carries none.
 */
export type ConnectorPreset = PresetFields &
	({ allowWrite: true; readTools: readonly string[] } | { allowWrite: false; readTools?: never });

/** Path of each preset's bundled SKILL.md (`apps/<id>/SKILL.md`), read by `connector-skills.ts`. */
const CONNECTOR_SKILL_PATH = (id: ConnectorPresetId): string => `apps/${id}/SKILL.md`;

/** The three apps, as §2's table and §11's spike results give them. */
export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = [
	{
		id: "todoist",
		label: "Todoist",
		description: "Find tasks and see what's due.",
		developer: "Doist",
		category: "Productivity",
		website: "todoist.com",
		icon: "todoist",
		url: "https://ai.todoist.net/mcp",
		scope: "data:read_write",
		auth: { kind: "mcp-oauth" },
		allowWrite: true,
		// The reads out of the 52 tools the owner's `tools/list` returned (§11): an explicit list, not a name heuristic.
		readTools: [
			"find-tasks",
			"find-tasks-by-date",
			"find-completed-tasks",
			"find-projects",
			"find-folders",
			"find-sections",
			"find-comments",
			"find-reminders",
			"view-attachment",
			"find-labels",
			"find-filters",
			"find-activity",
			"get-productivity-stats",
			"get-project-health",
			"get-project-activity-stats",
			"get-workspace-insights",
			"get-overview",
			"fetch-object",
			"user-info",
			"get-user-status",
			"find-project-collaborators",
			"list-workspaces",
			"search",
			"fetch",
		],
		skill: CONNECTOR_SKILL_PATH("todoist"),
		// Split host (§1): the resource is ai.todoist.net, the authorization server is todoist.com.
		oauthOrigins: ["https://ai.todoist.net", "https://todoist.com"],
	},
	{
		id: "notion",
		label: "Notion",
		description: "Find and read pages in your workspace.",
		developer: "Notion",
		category: "Productivity",
		website: "notion.so",
		icon: "notion",
		url: "https://mcp.notion.com/mcp",
		scope: "default",
		auth: { kind: "mcp-oauth" },
		allowWrite: true,
		// The reads out of the 77 tools the owner's `tools/list` returned (§11).
		readTools: [
			"notion-search",
			"notion-fetch",
			"notion-get-comments",
			"notion-get-suggested-edit",
			"notion-get-teams",
			"notion-get-groups",
			"notion-get-users",
			"notion-get-self",
			"notion-query-data-sources",
			"notion-query-multiple-data-sources",
			"notion-query-meeting-notes",
			"notion-list-private-pages",
			"notion-list-shared-pages",
			"notion-list-favorite-pages",
			"notion-list-recent-pages",
			"notion-list-page-backlinks",
			"notion-get-version-changes",
			"notion-view-version",
			"notion-get-file-download-urls",
			"notion-calendar-list-calendars",
			"notion-calendar-list-events",
			"notion-calendar-list-coworkers-events",
			"notion-calendar-list-calendar-resources",
			"notion-calendar-list-contacts",
		],
		skill: CONNECTOR_SKILL_PATH("notion"),
		oauthOrigins: ["https://mcp.notion.com"],
	},
	{
		id: "linear",
		label: "Linear",
		description: "Find issues and check project progress.",
		developer: "Linear",
		category: "Productivity",
		website: "linear.app",
		icon: "linear",
		url: "https://mcp.linear.app/mcp/readonly",
		scope: "read",
		auth: { kind: "mcp-oauth" },
		// The read-only resource is truly read-only (§1): its 38 tools are all reads, so there is no list to make.
		allowWrite: false,
		skill: CONNECTOR_SKILL_PATH("linear"),
		oauthOrigins: ["https://mcp.linear.app"],
	},
	// The four Google apps (docs/google-design.md D1-D4, §6 slice B, from §9's spike result): Google's own hosted MCP servers,
	// one preset each, and the client the OWNER made in Google Cloud (`static-oauth`, D2/D6) shared by all four. The MCP host
	// is the app's own (`<product>mcp.googleapis.com/mcp/v1`; §9 showed `/mcp/v1self` is not needed) and stays one origin per
	// app, the sign-in reaches Google's two OAuth hosts (§5), and the scope is the narrow read scope the spike was granted.
	// `allowWrite: true` WITH a `readTools` list is D4's read-first rule: Google's server has write tools and they stay off per
	// bot (turning one on puts it behind the one-shot card, and the read-only scope makes Google refuse it).
	{
		id: "gmail",
		label: "Gmail",
		description: "Find and read your mail.",
		developer: "Google",
		category: "Productivity",
		website: "google.com",
		icon: "gmail",
		url: "https://gmailmcp.googleapis.com/mcp/v1",
		scope: "https://www.googleapis.com/auth/gmail.readonly",
		auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
		allowWrite: true,
		// §9's read tools, all but `list_filters`: it shows the owner's mail rules, and no everyday ask needs it.
		readTools: [
			"search_threads",
			"get_thread",
			"get_message",
			"list_labels",
			"list_drafts",
			"get_draft",
		],
		skill: CONNECTOR_SKILL_PATH("gmail"),
		oauthOrigins: GOOGLE_OAUTH_ORIGINS,
	},
	{
		id: "google-calendar",
		label: "Google Calendar",
		description: "See what's on your calendar.",
		developer: "Google",
		category: "Productivity",
		website: "google.com",
		icon: "google-calendar",
		url: "https://calendarmcp.googleapis.com/mcp/v1",
		// `calendar.readonly`, which §9's spike proved this server accepts (not `calendar.events.readonly`).
		scope: "https://www.googleapis.com/auth/calendar.readonly",
		auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
		allowWrite: true,
		readTools: ["list_events", "get_event", "list_calendars", "search_events", "suggest_time"],
		skill: CONNECTOR_SKILL_PATH("google-calendar"),
		oauthOrigins: GOOGLE_OAUTH_ORIGINS,
	},
	{
		id: "google-drive",
		label: "Google Drive",
		description: "Find and read your files.",
		developer: "Google",
		category: "Productivity",
		website: "google.com",
		icon: "google-drive",
		url: "https://drivemcp.googleapis.com/mcp/v1",
		scope: "https://www.googleapis.com/auth/drive.readonly",
		auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
		allowWrite: true,
		readTools: [
			"search_files",
			"list_recent_files",
			"get_file_metadata",
			"read_file_content",
			"download_file_content",
			"get_file_permissions",
			"list_file_revisions",
			"list_shared_drives",
			"get_shared_drive_metadata",
		],
		skill: CONNECTOR_SKILL_PATH("google-drive"),
		oauthOrigins: GOOGLE_OAUTH_ORIGINS,
	},
	{
		id: "google-sheets",
		label: "Google Sheets",
		description: "Read your spreadsheets.",
		developer: "Google",
		category: "Productivity",
		website: "google.com",
		icon: "google-sheets",
		url: "https://sheetsmcp.googleapis.com/mcp/v1",
		scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
		auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
		allowWrite: true,
		// §9: both of this server's read tools take a `spreadsheetId` (`get_values` also a range) and there is no list or
		// search tool, so a bot finds a sheet through Drive's `search_files` or the owner pastes the sheet's link.
		readTools: ["get_spreadsheet", "get_values"],
		skill: CONNECTOR_SKILL_PATH("google-sheets"),
		oauthOrigins: GOOGLE_OAUTH_ORIGINS,
	},
];

/** The registry key of a preset's server entry (§2): `app-<id>`, which passes `SERVER_NAME_PATTERN`. */
export function presetServerName(id: ConnectorAppId): string {
	return `app-${id}`;
}

/**
 * The preset whose registry key is `name`, if any: the names a custom server may not take. `presets` is the shipped list
 * unless a caller passes its own (the OAuth core and the connector registry take one, so a test can run a static-client app
 * before the Google apps ship in slice B).
 */
export function presetByServerName(
	name: string,
	presets: readonly ConnectorPreset[] = CONNECTOR_PRESETS,
): ConnectorPreset | undefined {
	return presets.find((preset) => presetServerName(preset.id) === name);
}

/** Why a catalog app is unavailable: its registry name is taken by a server the install already holds (§2 "Collisions"). */
export const PRESET_UNAVAILABLE_REASON = "This app is already set up as a custom connection.";

/**
 * True when `host` is a bare lowercase DNS host like `todoist.com` — no scheme, path, port, query, fragment, userinfo or
 * whitespace. The last label must be letters, so an IP address (`127.0.0.1`) is never a website.
 */
export function isBareHost(host: string): boolean {
	if (host === "" || host.length > 253) return false;
	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return false;
	try {
		const parsed = new URL(`https://${host}`);
		return (
			parsed.protocol === "https:" &&
			parsed.hostname.toLowerCase() === host.toLowerCase() &&
			parsed.host.toLowerCase() === host.toLowerCase() &&
			parsed.pathname === "/" &&
			parsed.search === "" &&
			parsed.hash === "" &&
			parsed.username === "" &&
			parsed.password === ""
		);
	} catch {
		return false;
	}
}

/** One app of the catalog as the owner's client sees it: the label, one line, static info, whether the grant allows writes, its state. */
export type ConnectorPresetDto = {
	id: ConnectorAppId;
	label: string;
	description: string;
	developer: string;
	category: ConnectorPresetCategory;
	website: string;
	icon: ConnectorPresetIcon;
	allowWrite: boolean;
	/**
	 * Whether the app's own sign-in asks for a READ scope only (docs/google-design.md D4): Google refuses a change even
	 * where its server offers a write tool, so a page says what the grant allows, not what the server could do.
	 */
	readOnlyGrant: boolean;
	/** The names of the app's read tools (the catalog's own list); absent where the catalog has none (Linear). */
	readTools?: readonly string[];
	/** "unavailable" when another server holds its name; "not-connected" otherwise (the sign-in is not part of this DTO). */
	state: "not-connected" | "unavailable";
	reason?: string;
};

/**
 * The `presets` of `GET /api/connectors/servers`: every app, "not connected" unless `serverNames` — the install's own
 * servers and the ones the owner added, WITHOUT the apps' own entries — already holds its `app-<id>` name. Built from the
 * NAMES alone, so no URL, no origin and no secret of a server config can reach the catalog.
 */
export function presetCatalogDto(serverNames: readonly string[]): ConnectorPresetDto[] {
	const taken = new Set(serverNames);
	return CONNECTOR_PRESETS.map((preset) => ({
		id: preset.id,
		label: preset.label,
		description: preset.description,
		developer: preset.developer,
		category: preset.category,
		website: preset.website,
		icon: preset.icon,
		allowWrite: preset.allowWrite,
		// A `static-oauth` app signs in with the OWNER's client and the read scope its preset names (D4); every other app's
		// grant follows its resource (`Linear`'s read-only resource is `allowWrite: false`).
		readOnlyGrant: preset.auth.kind === "static-oauth",
		...(preset.readTools === undefined ? {} : { readTools: preset.readTools }),
		...(taken.has(presetServerName(preset.id))
			? { state: "unavailable" as const, reason: PRESET_UNAVAILABLE_REASON }
			: { state: "not-connected" as const }),
	}));
}
