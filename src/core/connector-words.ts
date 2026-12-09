// Plain words for connected-app steps. pi-durable codemode/codemode.d.ts:126–146 and harness/live.d.ts:9–22,37–55
// expose namespaced tool names and arguments in the stored result and the live nested tool slots.
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { presetByServerName } from "../shared/connector-presets.ts";
import { type ConnectorRecord, connectorToolName } from "./connectors-store.ts";
import { firstLine } from "./text.ts";

export { KEY_REFUSED_PHRASE, keyRefusedText } from "../shared/connector-key-words.ts";

/** A plain action and its singular object; "use" is the generic fallback. */
export type ConnectorAction = {
	verb: "read" | "create" | "update" | "complete" | "delete" | "move" | "duplicate" | "use";
	object: string;
	count?: number;
};

/** The app's catalog label, or a readable label for a custom server. */
export function connectorAppLabel(server: string): string {
	const label = server.replace(/^app-/, "").replace(/[-_]+/g, " ");
	return presetByServerName(server)?.label ?? label.charAt(0).toUpperCase() + label.slice(1);
}

/** Recover catalog names (including hashed ones), or the surviving name of an unlisted MCP tool. */
export function resolveConnectorCall(
	name: string,
	connectors: readonly ConnectorRecord[] = [],
): { server: string; tool: string } | undefined {
	if (!name.startsWith("mcp__")) return undefined;
	for (const { server, tools } of connectors) {
		if (!name.startsWith(`${mcpNamespace(server)}__`)) continue;
		const tool = Object.keys(tools).find((tool) => connectorToolName(server, tool) === name);
		if (tool !== undefined) return { server, tool };
	}
	const namespace = /^mcp__([a-z][a-z0-9_]{0,31}?)__(?=[A-Za-z0-9_]+$)/.exec(name);
	if (!namespace?.[1]) return undefined;
	const server = namespace[1].replaceAll("_", "-");
	const prefix = `${mcpNamespace(server)}__`;
	const known = Object.keys(ACTIONS[server] ?? {}).find(
		(tool) => connectorToolName(server, tool) === name,
	);
	if (known) return { server, tool: known };
	const suffix = name.slice(prefix.length);
	// The hash cannot recover characters that are no longer in a historical transcript.
	const tool = name.length === 64 ? suffix.replace(/_[a-f0-9]{8}$/, "") : suffix;
	return { server, tool };
}

/** The action and object for a connector call, optionally counting objects in a batch argument. */
export function connectorAction(server: string, tool: string, args?: unknown): ConnectorAction {
	const known = ACTIONS[server]?.[tool];
	const words = tool.toLowerCase().split(/[-_]+/);
	const matched = words.map((word) => VERBS.get(word)).filter((verb) => verb !== undefined);
	// A name that mixes a read verb with a write verb (`get_or_delete_page`) must not read as a read, or it would be
	// titled "Looked at a page" and merged with real reads; a plain write verb keeps its own words. Preset tools are
	// covered by the table above.
	const mixed = matched.some((verb) => verb === "read") && matched.some((verb) => verb !== "read");
	const verb = known?.[0] ?? (mixed ? "use" : (matched[0] ?? "use"));
	const object = known?.[1] ?? words.map((word) => OBJECTS.get(word)).find(Boolean) ?? "";
	if (verb === "use") return { verb, object: "" };
	const batch = field(args, BATCH_FIELDS.get(object) ?? "");
	return {
		verb,
		object,
		...(Array.isArray(batch) && batch.length > 1 ? { count: batch.length } : {}),
	};
}

/** The catalog action for an approval; never infer an operation from an unlisted tool name. */
export function knownConnectorAction(
	server: string,
	tool: string,
	args?: unknown,
): (Pick<ConnectorAction, "verb" | "object"> & { batch?: ApprovalBatch }) | undefined {
	const catalog = ACTIONS[server];
	const words = catalog !== undefined && Object.hasOwn(catalog, tool) ? catalog[tool] : undefined;
	if (words === undefined) return undefined;
	const [verb, object, list] = words;
	if (list === undefined) return { verb, object };
	const values = field(args, list.field);
	const count =
		Array.isArray(values) &&
		values.length > 0 &&
		values.every((value: unknown) =>
			list.items === "ids"
				? typeof value === "string" && value.trim() !== "" && value !== "[redacted]"
				: value !== null && typeof value === "object" && !Array.isArray(value),
		)
			? values.length
			: undefined;
	return {
		verb,
		object,
		batch: {
			singular: list.singular ?? object,
			plural: list.plural ?? `${object}s`,
			...(count === undefined ? {} : { count }),
		},
	};
}

/** A clipped subject from a display field only; raw references and payloads are not subjects. */
export function connectorSubject(server: string, tool: string, args: unknown): string | undefined {
	const { verb, object } = connectorAction(server, tool);
	const words = tool.toLowerCase().split(/[-_]+/);
	let value: unknown;
	if (words.includes("search") || (verb === "read" && server === "app-todoist")) {
		value = field(args, "query") ?? field(args, "search");
	}
	if (value === undefined && object === "page" && verb === "create" && server === "app-notion") {
		const pages = field(args, "pages");
		const page = Array.isArray(pages) && pages.length === 1 ? pages[0] : undefined;
		const properties = field(page, "properties");
		const title =
			field(page, "title") ??
			field(properties, "title") ??
			field(properties, "Name") ??
			field(args, "title");
		const parts = field(title, "title") ?? title;
		value = Array.isArray(parts)
			? parts
					.map((part) => field(field(part, "text"), "content"))
					.filter((part) => typeof part === "string")
					.join("")
			: parts;
	}
	if (value === undefined && object === "task" && server === "app-todoist") {
		const tasks = field(args, "tasks");
		const task = Array.isArray(tasks) && tasks.length === 1 ? tasks[0] : undefined;
		if (verb === "create" || verb === "update")
			value = field(task, "content") ?? field(args, "content");
	}
	if (value === undefined && object === "issue" && server === "app-linear") {
		const identifier = field(args, "identifier") ?? field(args, "id");
		if (typeof identifier === "string" && /^[A-Z][A-Z0-9]{0,15}-\d{1,12}$/.test(identifier))
			return identifier;
		value = field(args, "title");
	}
	if (typeof value !== "string") return undefined;
	const flat = value.replace(/[\p{Cc}\s]+/gu, " ").trim();
	if (
		!/[\p{L}]/u.test(flat) ||
		/mcp__|(?:\b[\w+.-]+:\/\/|\bwww\.|\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?=\/|\b))|[{}[\]]/iu.test(
			flat,
		) ||
		/\b(?:[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|(?=[a-f\d]*\d)[a-f\d]{24,}|\d{6,})\b/i.test(
			flat,
		) ||
		flat.toLowerCase().includes(tool.toLowerCase()) ||
		/\b\w+_\w+\b/.test(flat) ||
		// A key or token pasted into a search box ("sk-proj-AbCdEf12…"): one long run of letters and digits, both present.
		looksLikeKey(flat)
	)
		return undefined;
	return firstLine(flat, 60);
}

/**
 * A key or token pasted into a search box: a long run of letters and digits, or a dashed key whose segment mixes cases
 * (`sk-proj-AbCdEf12…`). A plain long word stays a subject.
 */
function looksLikeKey(text: string): boolean {
	return text.split(/[^A-Za-z0-9_-]+/).some((token) => {
		if (token.length >= 16 && /[A-Za-z]/.test(token) && /\d/.test(token)) return true;
		return token
			.split("-")
			.some(
				(segment) =>
					segment.length >= 12 && /[a-z]/.test(segment) && /[A-Z]/.test(segment.slice(1)),
			);
	});
}

function field(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? Object.getOwnPropertyDescriptor(value, key)?.value
		: undefined;
}

type ApprovalBatch = { singular: string; plural: string; count?: number };
type BatchList = { field: string; items?: "ids"; singular?: string; plural?: string };
type ActionWords = readonly [ConnectorAction["verb"], string, BatchList?];
const ACTIONS: Readonly<Record<string, Readonly<Record<string, ActionWords>>>> = {
	"app-notion": {
		"notion-search": ["read", "page"],
		"notion-fetch": ["read", "page"],
		"notion-get-comments": ["read", "comment"],
		"notion-get-suggested-edit": ["read", "suggested edit"],
		"notion-get-teams": ["read", "team"],
		"notion-get-groups": ["read", "group"],
		"notion-get-users": ["read", "person"],
		"notion-get-self": ["read", "profile"],
		"notion-query-data-sources": ["read", "data source"],
		"notion-query-multiple-data-sources": ["read", "data source"],
		"notion-query-meeting-notes": ["read", "meeting note"],
		"notion-list-private-pages": ["read", "page"],
		"notion-list-shared-pages": ["read", "page"],
		"notion-list-favorite-pages": ["read", "page"],
		"notion-list-recent-pages": ["read", "page"],
		"notion-list-page-backlinks": ["read", "backlink"],
		"notion-get-version-changes": ["read", "change"],
		"notion-view-version": ["read", "version"],
		"notion-get-file-download-urls": ["read", "download link"],
		"notion-calendar-list-calendars": ["read", "calendar"],
		"notion-calendar-list-events": ["read", "event"],
		"notion-calendar-list-coworkers-events": ["read", "event"],
		"notion-calendar-list-calendar-resources": ["read", "calendar resource"],
		"notion-calendar-list-contacts": ["read", "contact"],
		"notion-create-pages": ["create", "page", { field: "pages" }],
		"notion-update-page": ["update", "page"],
		"notion-move-pages": [
			"move",
			"page",
			{
				field: "page_or_database_ids",
				items: "ids",
				singular: "page or database",
				plural: "pages or databases",
			},
		],
		"notion-duplicate-page": ["duplicate", "page"],
	},
	"app-todoist": {
		"find-tasks": ["read", "task"],
		"find-tasks-by-date": ["read", "task"],
		"find-completed-tasks": ["read", "completed task"],
		"find-projects": ["read", "project"],
		"find-folders": ["read", "folder"],
		"find-sections": ["read", "section"],
		"find-comments": ["read", "comment"],
		"find-reminders": ["read", "reminder"],
		"view-attachment": ["read", "attachment"],
		"find-labels": ["read", "label"],
		"find-filters": ["read", "filter"],
		"find-activity": ["read", "activity record"],
		"get-productivity-stats": ["read", "productivity stat"],
		"get-project-health": ["read", "project health report"],
		"get-project-activity-stats": ["read", "project activity stat"],
		"get-workspace-insights": ["read", "workspace insight"],
		"get-overview": ["read", "overview"],
		"fetch-object": ["read", "item"],
		"user-info": ["read", "profile"],
		"get-user-status": ["read", "status"],
		"find-project-collaborators": ["read", "collaborator"],
		"list-workspaces": ["read", "workspace"],
		search: ["read", "item"],
		fetch: ["read", "item"],
		"add-tasks": ["create", "task", { field: "tasks" }],
		"update-tasks": ["update", "task", { field: "tasks" }],
		"complete-tasks": ["complete", "task", { field: "ids", items: "ids" }],
		"delete-tasks": ["delete", "task", { field: "ids", items: "ids" }],
		"move-tasks": ["move", "task", { field: "taskIds", items: "ids" }],
	},
	"app-linear": {
		list_issues: ["read", "issue"],
		search_issues: ["read", "issue"],
		get_issue: ["read", "issue"],
		list_my_issues: ["read", "issue"],
		list_issue_statuses: ["read", "issue status"],
		list_issue_labels: ["read", "label"],
		list_projects: ["read", "project"],
		get_project: ["read", "project"],
		list_teams: ["read", "team"],
		get_team: ["read", "team"],
		list_users: ["read", "person"],
		get_user: ["read", "person"],
		list_comments: ["read", "comment"],
		list_cycles: ["read", "cycle"],
		list_documents: ["read", "document"],
		get_document: ["read", "document"],
		search_documentation: ["read", "help article"],
	},
	// The four Google apps (docs/google-design.md §9): their read tools in the owner's words. A write tool is not listed: it
	// is off by default and has no everyday name (D4).
	"app-gmail": {
		search_threads: ["read", "mail thread"],
		get_thread: ["read", "mail thread"],
		get_message: ["read", "message"],
		list_labels: ["read", "label"],
		list_drafts: ["read", "draft"],
		get_draft: ["read", "draft"],
	},
	"app-google-calendar": {
		list_events: ["read", "event"],
		get_event: ["read", "event"],
		list_calendars: ["read", "calendar"],
		search_events: ["read", "event"],
		suggest_time: ["read", "meeting time"],
	},
	"app-google-drive": {
		search_files: ["read", "file"],
		list_recent_files: ["read", "file"],
		get_file_metadata: ["read", "file details"],
		read_file_content: ["read", "file"],
		download_file_content: ["read", "file"],
		get_file_permissions: ["read", "file permission"],
		list_file_revisions: ["read", "file version"],
		list_shared_drives: ["read", "shared drive"],
		get_shared_drive_metadata: ["read", "shared drive details"],
	},
	"app-google-sheets": {
		get_spreadsheet: ["read", "spreadsheet"],
		get_values: ["read", "cell value"],
	},
};

const VERBS = new Map<string, ConnectorAction["verb"]>([
	...["find", "list", "search", "query", "get", "fetch", "view"].map(
		(word) => [word, "read"] as const,
	),
	["add", "create"],
	["create", "create"],
	["update", "update"],
	["edit", "update"],
	["complete", "complete"],
	["close", "complete"],
	["delete", "delete"],
	["remove", "delete"],
	["archive", "delete"],
	["move", "move"],
	["duplicate", "duplicate"],
	["copy", "duplicate"],
]);
const OBJECTS = new Map(
	[
		"page",
		"task",
		"project",
		"issue",
		"document",
		"comment",
		"item",
		"event",
		"record",
		"file",
		"folder",
		"label",
		"team",
	].flatMap(
		(word) =>
			[
				[word, word],
				[`${word}s`, word],
			] as const,
	),
);
const BATCH_FIELDS = new Map([
	["page", "pages"],
	["task", "tasks"],
	["issue", "issues"],
]);
