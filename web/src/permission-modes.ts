// Per-tool permission choices (4-level menus on app pages and bot Settings), preserving every other tool, connector and account.
import type { BotConnectorPatch, ConnectorToolInfo, ConnectorToolMode } from "./api.ts";

/** The choices an app tool's menu can show ("review" is offered only for writable write-group tools). */
export type AppPermission = "always" | "review" | "ask" | "never";

/** Plain-language labels for the per-tool permission levels. */
export const TOOL_LEVEL_LABELS: Record<AppPermission, string> = {
	always: "Always allow",
	review: "Auto-review",
	ask: "Needs approval",
	never: "Blocked",
};

/** One hint line shown under the tool permission groups. */
export const TOOL_LEVEL_HINT =
	"Always allow runs without asking. Needs approval asks you each time. Blocked hides the tool from the bot. Auto-review runs it only when one of your Allow without asking rules matches and safety checks pass; otherwise it asks.";

const ALWAYS_OPTION = { value: "always" as const, label: TOOL_LEVEL_LABELS.always };
const REVIEW_OPTION = { value: "review" as const, label: TOOL_LEVEL_LABELS.review };
const ASK_OPTION = { value: "ask" as const, label: TOOL_LEVEL_LABELS.ask };
const NEVER_OPTION = { value: "never" as const, label: TOOL_LEVEL_LABELS.never };

/** Convert a saved tool mode into the visible choice; absent means Blocked. */
export function appPermission(mode: ConnectorToolMode | undefined): AppPermission {
	if (mode === "read" || mode === "allow") return "always";
	if (mode === "review") return "review";
	return mode === "write" ? "ask" : "never";
}

/** Always allow uses `read` only for read-group tools; write-group calls use `allow`. */
export function appToolMode(choice: AppPermission, group: "read" | "write"): ConnectorToolMode {
	if (choice === "never") return "off";
	if (choice === "ask") return "write";
	if (choice === "review") return "review";
	return group === "read" ? "read" : "allow";
}

/**
 * Menu choices for one tool.
 * - Writable apps offer Auto-review only for write-group tools (placed between Always allow and Needs approval).
 * - Read-only apps offer only Always allow and Blocked.
 * - Any stored `review` or `write` keeps its option so it displays as Auto-review / Needs approval and survives saves.
 */
export function toolLevelOptions(
	readOnly: boolean,
	storedMode: ConnectorToolMode | undefined,
	group: "read" | "write" = "write",
): ReadonlyArray<{ value: AppPermission; label: string }> {
	const stored = storedMode === undefined ? undefined : appPermission(storedMode);
	const includeReview = (!readOnly && group === "write") || stored === "review";
	const includeAsk = !readOnly || stored === "ask";
	return [
		ALWAYS_OPTION,
		...(includeReview ? [REVIEW_OPTION] : []),
		...(includeAsk ? [ASK_OPTION] : []),
		NEVER_OPTION,
	];
}

/**
 * The common permission level of every tool in a group, or `undefined` when tools in the group differ ("Mixed") or the
 * group is empty.
 */
export function groupPermissionLevel(
	tools: readonly Pick<ConnectorToolInfo, "name">[],
	entry: Pick<BotConnectorPatch, "tools"> | undefined,
): AppPermission | undefined {
	if (tools.length === 0) return undefined;
	const first = appPermission(entry?.tools?.[tools[0]?.name ?? ""]);
	for (let i = 1; i < tools.length; i += 1) {
		const next = appPermission(entry?.tools?.[tools[i]?.name ?? ""]);
		if (next !== first) return undefined;
	}
	return first;
}

/**
 * Menu choices for a group row: Auto-review is offered only for writable write groups unless the whole group already
 * stores Auto-review; read-only apps omit Needs approval unless every tool in the group already stores it.
 */
export function groupLevelOptions(
	readOnly: boolean,
	groupLevel: AppPermission | undefined,
	group: "read" | "write" = "write",
): ReadonlyArray<{ value: AppPermission; label: string }> {
	const includeReview = (!readOnly && group === "write") || groupLevel === "review";
	const includeAsk = !readOnly || groupLevel === "ask";
	return [
		ALWAYS_OPTION,
		...(includeReview ? [REVIEW_OPTION] : []),
		...(includeAsk ? [ASK_OPTION] : []),
		NEVER_OPTION,
	];
}

/** Change one tool in an existing connector, preserving all accounts and other entries without mutation. */
export function setAppToolMode(
	current: readonly BotConnectorPatch[],
	server: string,
	tool: string,
	mode: ConnectorToolMode,
): BotConnectorPatch[] {
	return current.map((entry) =>
		entry.server === server ? { ...entry, tools: { ...(entry.tools ?? {}), [tool]: mode } } : entry,
	);
}

/** Change every tool in `tools` for `server`, preserving other tools, accounts and connectors without mutation. */
export function setAppToolGroupMode(
	current: readonly BotConnectorPatch[],
	server: string,
	tools: readonly Pick<ConnectorToolInfo, "name">[],
	mode: ConnectorToolMode,
): BotConnectorPatch[] {
	return current.map((entry) => {
		if (entry.server !== server) return entry;
		const nextTools = { ...(entry.tools ?? {}) };
		for (const tool of tools) nextTools[tool.name] = mode;
		return { ...entry, tools: nextTools };
	});
}
