// Connector storage (docs/connectors-design.md, decision A): the per-bot connector list, and the names a connector gives
// its extension and its tools. Same split as share-store.ts / routine-store.ts: this module never imports bots.ts, so
// bots.ts can keep a bot's conversations in step with its record in one commit, and the adapter (connectors.ts) builds
// the extensions those names select.
//
// The bot record carries only what a UI needs (`connectors?: { server, tools }[]`, absent = none, additive like
// `pins`/`avatar`). What a conversation SELECTS stays in `pi.agent` (decision A), so an existing bot keeps offering
// exactly the tools it offered before: no record, no connector, nothing selected.
import type { AgentState, ConversationId, Tx } from "@earendil-works/pi-durable";
import { AgentDoc } from "@earendil-works/pi-durable";
import {
	createMcpToolName,
	isMcpInputSchemaDeclarable,
	mcpNamespace,
	normalizeMcpInputSchema,
} from "@earendil-works/pi-mcp";
import { DEFAULT_ACCOUNT, isValidAccount } from "./connector-vault.ts";

/** The code mode extension a connector's tools are reached through (decision C): one visible tool, never one per endpoint. */
export const CODEMODE_EXTENSION = "codemode";

/** What the owner decided about one of a server's tools: read freely, allow, auto-review by rule, ask first, or do not offer it. */
export type ConnectorToolMode = "read" | "allow" | "review" | "write" | "off";

/**
 * One server a bot may use, with the owner's per-tool setting and which account of it (an entry of the bot record's
 * `connectors`). `account` is an ID only — `default` when absent — never a secret: the credential behind it lives in the
 * vault (`connector-vault.ts`), keyed by server + account, and is read at request time (decision C, slice 3).
 */
export type ConnectorRecord = {
	server: string;
	tools: Record<string, ConnectorToolMode>;
	account?: string;
};

/** The account a connector record uses: its own, or `default` (the vault's default entry for that server). */
export function connectorAccount(connector: Pick<ConnectorRecord, "account">): string {
	return connector.account ?? DEFAULT_ACCOUNT;
}

const MODES: readonly string[] = ["read", "allow", "review", "write", "off"];

/** Whether `value` is one of the five per-tool settings. */
export function isConnectorToolMode(value: unknown): value is ConnectorToolMode {
	return typeof value === "string" && MODES.includes(value);
}

/**
 * The name of the extension that carries `server`'s tools for bot `bot`. It is per bot, not per server: the replay policy
 * of a tool (decision D5) follows the owner's setting for THAT bot, so two bots that allow the same server with different
 * settings need two tool objects, and `registry.install` replaces an extension by name. The namespace scripts group the
 * tools by is `mcpNamespace(server)` (connectors.ts), which does not depend on the bot.
 */
export function connectorExtensionName(server: string, bot: string): string {
	return `${mcpNamespace(server)}@${bot}`;
}

/** The extension's name for one of `server`'s tools, as a conversation's `tools` filter and the adapter name it. */
export function connectorToolName(server: string, tool: string): string {
	return createMcpToolName(server, tool);
}

/**
 * Normalize an MCP/App Pack tool input schema and guard model-facing callers with `isMcpInputSchemaDeclarable`
 * (`node_modules/@earendil-works/pi-mcp/dist/input-schema.d.ts:6-11`). Any schema with non-declarable property names
 * (e.g. `$vectorSearch`, `StartTime<`) is forcibly restricted to codemode (`callers: ["tools"]`, never `deferred: true`)
 * so one bad server schema can never trigger an Anthropic HTTP 400 that aborts the whole turn.
 */
export function normalizeConnectorToolSchema(
	rawSchema: Record<string, unknown>,
	preferredCallers: readonly ("model" | "tools")[] = ["tools"],
): {
	parameters: Record<string, unknown>;
	callers: readonly ("model" | "tools")[];
	declarable: boolean;
} {
	const parameters = normalizeMcpInputSchema(rawSchema);
	const declarable = isMcpInputSchemaDeclarable(parameters);
	const callers: readonly ("model" | "tools")[] = declarable ? preferredCallers : ["tools"];
	return { parameters, callers, declarable };
}

/**
 * `value` as a `ConnectorRecord`; throws for a shape the bot record cannot hold (no server name, a tool setting that is
 * not `read`/`allow`/`review`/`write`/`off`). Called at the boundary a settings UI writes through.
 */
export function parseConnectorRecord(value: unknown): ConnectorRecord {
	const record = value as Partial<ConnectorRecord> | null;
	if (typeof record !== "object" || record === null || Array.isArray(record))
		throw new Error("a connector must be { server, tools }");
	const server = record.server;
	if (typeof server !== "string" || server === "")
		throw new Error("a connector needs a server name");
	// The account is a vault key part (or absent = "default"): a value that is not one would name no credential at all.
	const account = record.account;
	if (account !== undefined && !isValidAccount(account))
		throw new Error(
			`connector ${JSON.stringify(server)}: account must be 1 to 64 letters, digits, ".", "_" or "-"`,
		);
	const tools = record.tools ?? {};
	if (typeof tools !== "object" || tools === null || Array.isArray(tools))
		throw new Error(`connector ${JSON.stringify(server)}: "tools" must be an object`);
	for (const [tool, mode] of Object.entries(tools))
		if (!isConnectorToolMode(mode))
			throw new Error(
				`connector ${JSON.stringify(server)}: tool ${JSON.stringify(tool)} must be "read", "allow", "review", "write" or "off"`,
			);
	return { server, tools: { ...tools }, ...(account === undefined ? {} : { account }) };
}

/**
 * Refuse a connector list two bots' worth of names cannot express: one entry per server, and no two tools that the naming
 * scheme maps onto ONE tool name. `createMcpToolName` keeps `[A-Za-z0-9_]`, so `a-b` and `a_b` are the same name, and the
 * same tool under `send-mail` and `send_mail` collides too; one of the two would silently replace the other in the
 * registry while the record still promised both. Same for `mcpNamespace` (`-` becomes `_`): two servers that share a
 * namespace would share code mode's group. The owner has to rename one.
 */
export function validateConnectorList(connectors: readonly ConnectorRecord[]): void {
	const servers = new Map<string, true>();
	const namespaces = new Map<string, string>();
	/** Built tool name -> the `server.tool` it came from. */
	const tools = new Map<string, string>();
	for (const connector of connectors) {
		if (servers.has(connector.server))
			throw new Error(
				`connector ${JSON.stringify(connector.server)} is listed twice: a bot has one entry per server`,
			);
		servers.set(connector.server, true);
		const namespace = mcpNamespace(connector.server);
		const namespaceOf = namespaces.get(namespace);
		if (namespaceOf !== undefined)
			throw new Error(
				`connectors ${JSON.stringify(namespaceOf)} and ${JSON.stringify(connector.server)} share the name ${JSON.stringify(namespace)}: rename one`,
			);
		namespaces.set(namespace, connector.server);
		for (const tool of Object.keys(connector.tools)) {
			const built = connectorToolName(connector.server, tool);
			const from = tools.get(built);
			if (from !== undefined)
				throw new Error(
					`connectors ${JSON.stringify(from)} and ${JSON.stringify(`${connector.server}.${tool}`)} both become the tool ${JSON.stringify(built)}: rename one`,
				);
			tools.set(built, `${connector.server}.${tool}`);
		}
	}
}

/**
 * What a connector list means for one conversation, as names: the extensions it selects (code mode, and one per server —
 * each of those carries the gate hooks, so its tools cannot be selected without them) and the tools it leaves out (those
 * set to "off"). This module does not build the extensions.
 */
type ConnectorConversationEdit = {
	/** Extension names to select. */
	add: readonly string[];
	/** Tool names to leave out of the conversation (`pi.agent` `tools.remove`). */
	removeTools: readonly string[];
};

/** The edit a connector list implies for a conversation that has none of it yet (a room conversation being created). */
function connectorEdit(
	connectors: readonly ConnectorRecord[] | undefined,
	bot: string,
): ConnectorConversationEdit {
	const add = new Set<string>();
	const removeTools = new Set<string>();
	for (const connector of connectors ?? []) {
		add.add(CODEMODE_EXTENSION);
		add.add(connectorExtensionName(connector.server, bot));
		for (const [tool, mode] of Object.entries(connector.tools))
			if (mode === "off") removeTools.add(connectorToolName(connector.server, tool));
	}
	return { add: [...add], removeTools: [...removeTools] };
}

/**
 * The edit that turns what `before` implied into what `after` implies: enabling a connector, disabling one, or changing
 * a tool's setting is the same operation, so a conversation is never left with a stale extension or a stale tool filter.
 */
function connectorEditDiff(
	bot: string,
	before: readonly ConnectorRecord[] | undefined,
	after: readonly ConnectorRecord[] | undefined,
): ConnectorConversationEdit {
	const was = connectorEdit(before, bot);
	const now = connectorEdit(after, bot);
	return {
		add: now.add.filter((name) => !was.add.includes(name)),
		removeTools: now.removeTools.filter((name) => !was.removeTools.includes(name)),
	};
}

/** The mirror of `connectorEditDiff`: an edit applied to a conversation, and the undo of an earlier one. */
export type ConnectorConversationChange = {
	add: readonly string[];
	remove: readonly string[];
	removeTools: readonly string[];
	restoreTools: readonly string[];
};

/** `change` and its inverse, from the two connector lists: the inverse undoes what the forward edit selected. */
export function connectorChangePlans(
	bot: string,
	before: readonly ConnectorRecord[] | undefined,
	after: readonly ConnectorRecord[] | undefined,
): ConnectorConversationChange {
	const forward = connectorEditDiff(bot, before, after);
	const backward = connectorEditDiff(bot, after, before);
	return {
		add: forward.add,
		remove: backward.add,
		removeTools: forward.removeTools,
		restoreTools: backward.removeTools,
	};
}

/** A `pi.agent` name field: an exact array, or a delta against the host's default selection. */
type NameField = string[] | { add?: string[]; remove?: string[] } | undefined;

/** `current` plus `adding`, minus `removing`, in that order and without repeats. */
function merged(
	current: readonly string[],
	adding: readonly string[],
	removing: readonly string[],
) {
	const out = current.filter((name) => !removing.includes(name));
	for (const name of adding) if (!out.includes(name)) out.push(name);
	return out;
}

/** `field` with `adding` selected and `removing` dropped; `undefined` when the delta then says nothing. */
function editedNames(
	field: NameField,
	adding: readonly string[],
	removing: readonly string[],
): NameField {
	if (Array.isArray(field)) return merged(field, adding, removing);
	const add = merged(field?.add ?? [], adding, removing);
	const remove = merged(field?.remove ?? [], removing, adding);
	if (add.length === 0 && remove.length === 0) return undefined;
	return { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) };
}

/**
 * Inside `tx`: select/deselect extensions and leave out/offer again tools for conversation `id`, MERGED with what that
 * conversation already has. `configure()` replaces a stored field as a whole (pi-durable `AgentChange`), so two
 * connectors enabled one after the other would otherwise overwrite each other's names: the merge has to happen here.
 * A field stored as an exact array (pi-bot itself never writes one) keeps that form.
 */
export async function editConnectorsIn(
	tx: Tx,
	conversationId: ConversationId,
	change: ConnectorConversationChange,
): Promise<void> {
	const agent = await tx.doc(AgentDoc, conversationId);
	const extensions = editedNames(agent.extensions, change.add, change.remove);
	if (extensions === undefined) delete agent.extensions;
	else agent.extensions = extensions;
	const stored = agent.tools;
	const tools: AgentState["tools"] = Array.isArray(stored)
		? stored.filter((name) => !change.removeTools.includes(name))
		: (() => {
				const remove = merged(stored?.remove ?? [], change.removeTools, change.restoreTools);
				return remove.length === 0 ? undefined : { remove };
			})();
	if (tools === undefined) delete agent.tools;
	else agent.tools = tools;
}
