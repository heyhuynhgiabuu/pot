// The app catalog's presets (docs/app-catalog-design.md §2 and §11, PR A, src/shared/connector-presets.ts): the data is the
// design's (three apps, https resources and origins, the owner's real read lists), the readTools rule holds in the data AND
// in the type, the catalog DTO carries no URL, and the apps are servers of every install (`createConnectors` registers
// each under `app-<id>`, flagged `preset`, unless a server already holds the name) while the `app-*` names stay refused on
// the add path.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	ConnectorServerError,
	createConnectorServerStore,
	parseServerEntry,
	SERVER_NAME_PATTERN,
} from "../src/core/connector-servers.ts";
import { createConnectorVault } from "../src/core/connector-vault.ts";
import {
	ConnectorNeedsReconnectError,
	createConnectors,
	presetToolMode,
} from "../src/core/connectors.ts";
import {
	CONNECTOR_PRESETS,
	type ConnectorPreset,
	type ConnectorPresetCategory,
	type ConnectorPresetId,
	isBareHost,
	PRESET_UNAVAILABLE_REASON,
	presetByServerName,
	presetCatalogDto,
	presetServerName,
} from "../src/shared/connector-presets.ts";

/** The four Google apps' read scopes (docs/google-design.md §9: what the owner's sign-in was actually granted). */
const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const GOOGLE_ISSUER = "https://accounts.google.com";
/** Google's two OAuth hosts, and nothing else (docs/google-design.md §5: the exact-origin fetch). */
const GOOGLE_ORIGINS = ["https://accounts.google.com", "https://oauth2.googleapis.com"];

/** §9's lists, as the presets carry them: Gmail's every read tool but `list_filters` (it shows the owner's mail rules). */
const GMAIL_READ_TOOLS = [
	"search_threads",
	"get_thread",
	"get_message",
	"list_labels",
	"list_drafts",
	"get_draft",
];
const CALENDAR_READ_TOOLS = [
	"list_events",
	"get_event",
	"list_calendars",
	"search_events",
	"suggest_time",
];
const DRIVE_READ_TOOLS = [
	"search_files",
	"list_recent_files",
	"get_file_metadata",
	"read_file_content",
	"download_file_content",
	"get_file_permissions",
	"list_file_revisions",
	"list_shared_drives",
	"get_shared_drive_metadata",
];
const SHEETS_READ_TOOLS = ["get_spreadsheet", "get_values"];

const TODOIST_READ_TOOLS = [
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
];
const NOTION_READ_TOOLS = [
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
];

function preset(id: ConnectorPresetId): ConnectorPreset {
	const found = CONNECTOR_PRESETS.find((one) => one.id === id);
	assert.ok(found, `no preset ${id}`);
	return found;
}

test("seven presets in the designs' order, each with the fields of §2, an https resource and https-only origins", () => {
	// §2's table, then docs/google-design.md D1/D3 with §9's spike result for the four Google apps, and the origins of §1
	// (Todoist's split host has two; a Google app reaches Google's two OAuth hosts and nothing else).
	assert.deepEqual(
		CONNECTOR_PRESETS.map((one) => [one.id, one.label, one.description]),
		[
			["todoist", "Todoist", "Find tasks and see what's due."],
			["notion", "Notion", "Find and read pages in your workspace."],
			["linear", "Linear", "Find issues and check project progress."],
			["gmail", "Gmail", "Find and read your mail."],
			["google-calendar", "Google Calendar", "See what's on your calendar."],
			["google-drive", "Google Drive", "Find and read your files."],
			["google-sheets", "Google Sheets", "Read your spreadsheets."],
		],
	);
	assert.deepEqual(
		CONNECTOR_PRESETS.map((one) => [one.url, one.scope, one.allowWrite]),
		[
			["https://ai.todoist.net/mcp", "data:read_write", true],
			["https://mcp.notion.com/mcp", "default", true],
			["https://mcp.linear.app/mcp/readonly", "read", false],
			// §9's `/mcp/v1` host and the scope each app was granted; all four are read-first (D4).
			["https://gmailmcp.googleapis.com/mcp/v1", GMAIL_SCOPE, true],
			["https://calendarmcp.googleapis.com/mcp/v1", CALENDAR_SCOPE, true],
			["https://drivemcp.googleapis.com/mcp/v1", DRIVE_SCOPE, true],
			["https://sheetsmcp.googleapis.com/mcp/v1", SHEETS_SCOPE, true],
		],
	);
	assert.deepEqual(
		CONNECTOR_PRESETS.map((one) => [one.id, one.oauthOrigins]),
		[
			["todoist", ["https://ai.todoist.net", "https://todoist.com"]],
			["notion", ["https://mcp.notion.com"]],
			["linear", ["https://mcp.linear.app"]],
			["gmail", GOOGLE_ORIGINS],
			["google-calendar", GOOGLE_ORIGINS],
			["google-drive", GOOGLE_ORIGINS],
			["google-sheets", GOOGLE_ORIGINS],
		],
	);
	assert.deepEqual(
		CONNECTOR_PRESETS.map((one) => [one.id, one.developer, one.category, one.website]),
		[
			["todoist", "Doist", "Productivity", "todoist.com"],
			["notion", "Notion", "Productivity", "notion.so"],
			["linear", "Linear", "Productivity", "linear.app"],
			["gmail", "Google", "Productivity", "google.com"],
			["google-calendar", "Google", "Productivity", "google.com"],
			["google-drive", "Google", "Productivity", "google.com"],
			["google-sheets", "Google", "Productivity", "google.com"],
		],
	);
	// Category is a closed union (currently only "Productivity").
	const validCategory: ConnectorPresetCategory = "Productivity";
	assert.equal(validCategory, "Productivity");
	// @ts-expect-error category is a closed union, not an arbitrary string
	const invalidCategory: ConnectorPresetCategory = "Finance";
	assert.equal(invalidCategory, "Finance");
	for (const one of CONNECTOR_PRESETS) {
		assert.deepEqual(
			Object.keys(one).sort(),
			[
				"allowWrite",
				"auth",
				"category",
				"description",
				"developer",
				"icon",
				"id",
				"label",
				"oauthOrigins",
				"scope",
				"skill",
				"url",
				"website",
				...("readTools" in one ? ["readTools"] : []),
			].sort(),
			`${one.id}: exactly the fields of §2, plus oauthOrigins and static Information metadata`,
		);
		assert.equal(isBareHost(one.website), true, `${one.id}: website is a bare host`);
		assert.ok(
			one.icon === one.id && one.skill !== "",
			`${one.id}: the logo key is the app's own id, and the skill path is set`,
		);
		assert.equal(new URL(one.url).protocol, "https:", `${one.id}: the resource is https`);
		assert.ok(one.oauthOrigins.length > 0);
		for (const origin of one.oauthOrigins) {
			assert.equal(new URL(origin).protocol, "https:", `${one.id}: ${origin} is https only`);
			assert.equal(
				new URL(origin).origin,
				origin,
				`${one.id}: ${origin} is an origin, nothing more`,
			);
		}
		if (one.auth.kind === "mcp-oauth") {
			// A discovered-client app registers its own client at the resource, so the resource's own host must be reachable.
			assert.deepEqual(one.auth, { kind: "mcp-oauth" });
			assert.ok(
				one.oauthOrigins.includes(new URL(one.url).origin),
				`${one.id}: its resource's origin is allowed`,
			);
			continue;
		}
		// A `static-oauth` app (docs/google-design.md D2/D6): Google's issuer, and Google's TWO OAuth hosts as the only
		// origins the sign-in may reach. Its MCP host is a THIRD origin, and that is right: the transport's own origin gate
		// (`connector-auth.ts` `createGatedFetch`, built from the preset's `url`) is what confines the resource fetch, so
		// "one origin per app MCP fetch" holds without putting the MCP host into the OAuth allowlist.
		assert.deepEqual(one.auth, { kind: "static-oauth", issuer: GOOGLE_ISSUER });
		assert.deepEqual([...one.oauthOrigins], GOOGLE_ORIGINS);
		assert.notEqual(new URL(one.url).origin, GOOGLE_ISSUER, `${one.id}: not the issuer's own host`);
	}
});

test("readTools: required when the grant allows writes and absent when it does not — in the data, and in the type", () => {
	const todoist = preset("todoist");
	const notion = preset("notion");
	const linear = preset("linear");
	// The grants of §1: Todoist and Notion allow writes, Linear is read-only.
	if (todoist.allowWrite !== true || notion.allowWrite !== true || linear.allowWrite !== false)
		throw new Error("allowWrite is not as §1 says");
	// The data: the owner's real `tools/list` reads (§11), exactly as given, no name twice; Linear has no list at all.
	assert.deepEqual(todoist.readTools, TODOIST_READ_TOOLS);
	assert.deepEqual(notion.readTools, NOTION_READ_TOOLS);
	assert.equal(
		"readTools" in linear,
		false,
		"the read-only resource needs no list (§11: 38 tools, all reads)",
	);
	for (const one of [todoist, notion]) {
		assert.equal(
			new Set(one.readTools).size,
			one.readTools.length,
			`${one.id}: a tool is named twice`,
		);
		for (const tool of one.readTools) assert.match(tool, /^[a-z0-9-]+$/, `${one.id}: ${tool}`);
	}
	// The four Google apps (docs/google-design.md D4, §9): each lists exactly the read tools the spike found, so a write tool
	// of Google's server (send, trash, upload…) is a write for a bot whatever the server hints, and is off by default.
	assert.deepEqual(preset("gmail").readTools, GMAIL_READ_TOOLS);
	assert.deepEqual(preset("google-calendar").readTools, CALENDAR_READ_TOOLS);
	assert.deepEqual(preset("google-drive").readTools, DRIVE_READ_TOOLS);
	assert.deepEqual(preset("google-sheets").readTools, SHEETS_READ_TOOLS);
	assert.equal(
		GMAIL_READ_TOOLS.includes("list_filters"),
		false,
		"§9: Gmail's list leaves out list_filters (the owner's mail rules)",
	);
	for (const id of ["gmail", "google-calendar", "google-drive", "google-sheets"] as const) {
		const one = preset(id);
		assert.equal(
			one.allowWrite,
			true,
			`${id}: Google's server has write tools, so the grant names its reads (D4)`,
		);
		assert.equal(new Set(one.readTools).size, one.readTools.length, `${id}: a tool is named twice`);
		for (const tool of one.readTools) assert.match(tool, /^[a-z0-9_]+$/, `${id}: ${tool}`);
	}
	// The type: the union refuses a write grant without its list, a read-only grant with one, and a flipped `allowWrite` on
	// either. `npm run check` typechecks this file, so an `@ts-expect-error` whose error disappears fails the build.
	const refused: ConnectorPreset[] = [
		// @ts-expect-error allowWrite: true needs readTools
		{ ...todoist, readTools: undefined },
		// @ts-expect-error allowWrite: false carries no readTools
		{ ...linear, readTools: ["find-issues"] },
		// @ts-expect-error a list of read tools belongs to a write grant only
		{ ...todoist, allowWrite: false },
		// @ts-expect-error a write grant without a list is not a preset
		{ ...linear, allowWrite: true },
	];
	assert.equal(refused.length, 4);
	const accepted: ConnectorPreset[] = [{ ...todoist }, { ...linear }];
	assert.deepEqual(
		accepted.map((one) => one.id),
		["todoist", "linear"],
	);
});

test('the catalog DTO: every app "not connected" and not one address in it; a name the install holds makes that app unavailable', () => {
	const none = presetCatalogDto([]);
	assert.deepEqual(
		none.map((one) => [
			one.id,
			one.label,
			one.description,
			one.developer,
			one.category,
			one.website,
			one.icon,
			one.allowWrite,
			one.state,
		]),
		[
			[
				"todoist",
				"Todoist",
				"Find tasks and see what's due.",
				"Doist",
				"Productivity",
				"todoist.com",
				"todoist",
				true,
				"not-connected",
			],
			[
				"notion",
				"Notion",
				"Find and read pages in your workspace.",
				"Notion",
				"Productivity",
				"notion.so",
				"notion",
				true,
				"not-connected",
			],
			[
				"linear",
				"Linear",
				"Find issues and check project progress.",
				"Linear",
				"Productivity",
				"linear.app",
				"linear",
				false,
				"not-connected",
			],
			// The four Google apps are four catalog entries (D3), each its own sign-in; their descriptions say what the app is
			// for and never promise a write (D4).
			[
				"gmail",
				"Gmail",
				"Find and read your mail.",
				"Google",
				"Productivity",
				"google.com",
				"gmail",
				true,
				"not-connected",
			],
			[
				"google-calendar",
				"Google Calendar",
				"See what's on your calendar.",
				"Google",
				"Productivity",
				"google.com",
				"google-calendar",
				true,
				"not-connected",
			],
			[
				"google-drive",
				"Google Drive",
				"Find and read your files.",
				"Google",
				"Productivity",
				"google.com",
				"google-drive",
				true,
				"not-connected",
			],
			[
				"google-sheets",
				"Google Sheets",
				"Read your spreadsheets.",
				"Google",
				"Productivity",
				"google.com",
				"google-sheets",
				true,
				"not-connected",
			],
		],
	);
	assert.equal(
		JSON.stringify(none).includes("http"),
		false,
		"no URL and no origin reaches the client",
	);
	for (const presetItem of CONNECTOR_PRESETS) {
		assert.equal(
			JSON.stringify(none).includes(presetItem.url),
			false,
			`${presetItem.id}: MCP url never appears in DTO`,
		);
		for (const origin of presetItem.oauthOrigins) {
			assert.equal(
				JSON.stringify(none).includes(origin),
				false,
				`${presetItem.id}: OAuth origin ${origin} never appears in DTO`,
			);
		}
	}
	for (const one of none) assert.equal("reason" in one, false);
	// The catalog's own read lists reach the client as names (the app page shows them); Linear lists none.
	assert.deepEqual(
		none.map((one) => [one.id, one.readTools?.length ?? 0]),
		[
			["todoist", CONNECTOR_PRESETS.find((one) => one.id === "todoist")?.readTools?.length ?? 0],
			["notion", none[1]?.readTools?.length ?? 0],
			["linear", 0],
			["gmail", GMAIL_READ_TOOLS.length],
			["google-calendar", CALENDAR_READ_TOOLS.length],
			["google-drive", DRIVE_READ_TOOLS.length],
			["google-sheets", SHEETS_READ_TOOLS.length],
		],
	);
	assert.ok((none[1]?.readTools?.length ?? 0) > 0);
	assert.equal("readTools" in (none[2] ?? {}), false);
	// M10 Google slice C: the catalog DTO says which apps' sign-in asks for a read scope only (D4). The list rows and the
	// app pages put "Read access" in the Information card from this flag, so it must reach the browser for exactly the four
	// Google apps — and a false for the apps that can change data (Todoist, Notion) or are read-only for another reason
	// (Linear has no write tools at all, so there is no grant to describe).
	assert.deepEqual(
		none.map((one) => [one.id, one.readOnlyGrant]),
		[
			["todoist", false],
			["notion", false],
			["linear", false],
			["gmail", true],
			["google-calendar", true],
			["google-drive", true],
			["google-sheets", true],
		],
	);
	// A server of this install named `app-linear` — supplied by it, or a custom one from before the rule (§2 "Collisions").
	const taken = presetCatalogDto(["notes", presetServerName("linear")]);
	assert.deepEqual(
		taken.map((one) => [one.id, one.state]),
		[
			["todoist", "not-connected"],
			["notion", "not-connected"],
			["linear", "unavailable"],
			["gmail", "not-connected"],
			["google-calendar", "not-connected"],
			["google-drive", "not-connected"],
			["google-sheets", "not-connected"],
		],
	);
	assert.deepEqual(taken[2], {
		...none[2],
		state: "unavailable",
		reason: PRESET_UNAVAILABLE_REASON,
	});
	assert.equal(PRESET_UNAVAILABLE_REASON, "This app is already set up as a custom connection.");
	// Only the exact registry name collides: `todoist` is a different server, and so is a name that merely looks like one.
	assert.deepEqual(
		presetCatalogDto(["todoist", "app-linear-2", "app-notionx"]).map((one) => one.state),
		CONNECTOR_PRESETS.map(() => "not-connected"),
	);
	assert.equal(presetByServerName("todoist"), undefined);
	assert.equal(presetByServerName("app-notion")?.id, "notion");
});

test("website validation: accepts bare hosts and rejects schemes, paths, ports, queries, userinfo, and non-hosts", () => {
	for (const valid of ["todoist.com", "notion.so", "linear.app", "sub.example.co.uk"])
		assert.equal(isBareHost(valid), true, valid);
	for (const invalid of [
		"",
		"   ",
		"localhost",
		"https://todoist.com",
		"http://todoist.com",
		"todoist.com/app",
		"todoist.com/",
		"todoist.com?a=1",
		"todoist.com#frag",
		"todoist.com:443",
		"user@todoist.com",
		"todoist .com",
		"javascript:alert(1)",
		".todoist.com",
		"todoist.com.",
		"127.0.0.1",
		"192.168.0.1",
		"169.254.169.254",
		"[::1]",
		"::1",
		"münchen.de",
		"Todoist.COM",
		"a.b",
		`${"a".repeat(64)}.com`,
	])
		assert.equal(isBareHost(invalid), false, `should reject ${JSON.stringify(invalid)}`);
});

test("a catalog app's tool modes are the catalog's own (§2): all reads under a read-only grant, `readTools` alone otherwise", () => {
	const todoist = preset("todoist");
	const linear = preset("linear");
	assert.equal(presetToolMode(todoist, { name: "find-tasks" }), "read", "a listed read");
	assert.equal(
		presetToolMode(todoist, { name: "add-task" }),
		"write",
		"an unlisted tool is a write",
	);
	// The server's own hint is not the catalog's decision: a tool it hints read-only, that the catalog does not list, is a write.
	assert.equal(
		presetToolMode(todoist, { name: "lookup" }),
		"write",
		"hinted readOnlyHint, not in readTools",
	);
	for (const name of ["find-issues", "create-issue", "lookup"])
		assert.equal(
			presetToolMode(linear, { name }),
			"read",
			`${name}: Linear's grant allows no writes`,
		);
});

test("the apps are servers of every install, flagged `preset`: a server already under the name keeps its slot, and only the add refuses the name", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-presets-"));
	// A legacy custom `app-linear` (the owner's file, from before the reserved names) and an install-supplied `app-notion`:
	// each keeps its slot as the server it is, and no app is registered under either name.
	const ownerFile = path.join(dataDir, "state", "connector-servers.json");
	mkdirSync(path.dirname(ownerFile), { recursive: true });
	createConnectorServerStore(ownerFile).save([
		parseServerEntry({ name: "app-linear", url: "https://notes.example/mcp", kind: "bearer" }),
		parseServerEntry({ name: "notes", url: "https://notes.example/mcp" }),
	]);
	const connectors = createConnectors({
		dataDir,
		// A `preset` flag an install passes on its own server is dropped: only the registry decides what is a catalog app.
		servers: [
			{ name: "app-notion", url: "https://notes.example/mcp", auth: { kind: "bearer" } },
			{ name: "todoist", url: "https://notes.example/mcp", preset: "todoist" },
		],
		approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
	});
	const entry = (name: string) => parseServerEntry({ name, url: "https://notes.example/mcp" });
	try {
		assert.deepEqual(
			connectors.servers(),
			[
				{ name: "app-notion", url: "https://notes.example/mcp", auth: { kind: "bearer" } },
				{ name: "todoist", url: "https://notes.example/mcp" },
				{ name: "app-linear", url: "https://notes.example/mcp", auth: { kind: "bearer" } },
				{ name: "notes", url: "https://notes.example/mcp" },
				{
					name: "app-todoist",
					url: "https://ai.todoist.net/mcp",
					auth: { kind: "mcp-oauth" },
					preset: "todoist",
				},
				// The four Google apps are servers of every install too, each at Google's own MCP host with the ORDINARY
				// owner-made client (docs/google-design.md D1-D3): no client is registered for them, and one saved client
				// serves all four.
				{
					name: "app-gmail",
					url: "https://gmailmcp.googleapis.com/mcp/v1",
					auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
					preset: "gmail",
				},
				{
					name: "app-google-calendar",
					url: "https://calendarmcp.googleapis.com/mcp/v1",
					auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
					preset: "google-calendar",
				},
				{
					name: "app-google-drive",
					url: "https://drivemcp.googleapis.com/mcp/v1",
					auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
					preset: "google-drive",
				},
				{
					name: "app-google-sheets",
					url: "https://sheetsmcp.googleapis.com/mcp/v1",
					auth: { kind: "static-oauth", issuer: GOOGLE_ISSUER },
					preset: "google-sheets",
				},
			],
			"the install's own, the owner's, then every app whose name is free, each at the catalog's own address",
		);
		for (const one of CONNECTOR_PRESETS) {
			const name = presetServerName(one.id);
			assert.ok(SERVER_NAME_PATTERN.test(name), `${one.id}: its key is a server name`);
			await assert.rejects(
				() => connectors.addServer(entry(name)),
				(error: unknown) =>
					error instanceof ConnectorServerError &&
					error.message === `That name is kept for the ${one.label} app: use another name`,
				`${one.id}: refused in plain words`,
			);
		}
		// The app's entry is not the owner's to remove either: 404 for it, as for any install-supplied server.
		assert.equal(await connectors.removeServer("app-todoist"), false);
		// A bot may enable an app before the sign-in; the gate fails closed as a Reconnect and nothing is fetched (no fetch
		// is configured, so a request would be the real network).
		await assert.rejects(() => connectors.catalog("app-todoist"), ConnectorNeedsReconnectError);
		assert.deepEqual(connectors.connected(), []);
		// Every other name is as before: the bare app name is another server, and so is one that merely starts like a key.
		await connectors.addServer(entry("app-linear-2"));
		assert.equal(connectors.servers().at(-1)?.name, "app-linear-2");
	} finally {
		await connectors.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("removeServer never drops or overwrites an install-supplied server holding an app-* name even when hand-edited into the owner's file (S3)", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-presets-s3-"));
	const ownerFile = path.join(dataDir, "state", "connector-servers.json");
	mkdirSync(path.dirname(ownerFile), { recursive: true });
	createConnectorServerStore(ownerFile).save([
		parseServerEntry({
			name: "app-todoist",
			url: "https://owner.example/mcp",
			kind: "bearer",
		}),
	]);
	const vault = createConnectorVault(path.join(dataDir, "state", "vault.json"));
	await vault.write("app-todoist", "default", "secret-token");
	const installServer = {
		name: "app-todoist",
		url: "https://install.example/mcp",
		auth: { kind: "bearer" as const },
	};
	const first = createConnectors({
		dataDir,
		servers: [installServer],
		approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
	});
	try {
		assert.equal(await first.removeServer("app-todoist"), false);
		assert.deepEqual(
			first.servers().find((entry) => entry.name === "app-todoist"),
			installServer,
			"install-supplied server remains untouched with no preset flag",
		);
		assert.deepEqual(await vault.read("app-todoist", "default"), {
			state: "present",
			secret: "secret-token",
		});
	} finally {
		await first.close();
	}
	const reopened = createConnectors({
		dataDir,
		servers: [installServer],
		approvals: { raiseTool: async () => ({ kind: "raised" }) } as never,
	});
	try {
		assert.deepEqual(
			reopened.servers().find((entry) => entry.name === "app-todoist"),
			installServer,
		);
	} finally {
		await reopened.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
