// Per-tool permission levels (4-level menus), read-only app preservation, group Mixed calculation, and list replacement.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { ApiError, type BotConnectorPatch, type BotInfo } from "../../web/src/api.ts";
import {
	commitBotConnectors,
	isToolEnabled,
	setBotToolAndCommit,
	setBotToolGroupAndCommit,
	toConnectorPatches,
	toggleToolMode,
} from "../../web/src/connectors.ts";
import {
	appPermission,
	appToolMode,
	groupLevelOptions,
	groupPermissionLevel,
	setAppToolGroupMode,
	setAppToolMode,
	TOOL_LEVEL_HINT,
	TOOL_LEVEL_LABELS,
	toolLevelOptions,
} from "../../web/src/permission-modes.ts";

test("all app choices map exactly, including Auto-review and unsafe Always allow for write-group tools", () => {
	for (const group of ["read", "write"] as const) {
		assert.equal(appToolMode("always", group), group === "read" ? "read" : "allow");
		assert.equal(appToolMode("review", group), "review");
		assert.equal(appToolMode("ask", group), "write");
		assert.equal(appToolMode("never", group), "off");
	}
	assert.equal(appPermission("read"), "always");
	assert.equal(appPermission("allow"), "always");
	assert.equal(appPermission("review"), "review");
	assert.equal(appPermission("write"), "ask");
	assert.equal(appPermission("off"), "never");
	assert.equal(appPermission(undefined), "never");
	assert.deepEqual(TOOL_LEVEL_LABELS, {
		always: "Always allow",
		review: "Auto-review",
		ask: "Needs approval",
		never: "Blocked",
	});
	assert.equal(
		TOOL_LEVEL_HINT,
		"Always allow runs without asking. Needs approval asks you each time. Blocked hides the tool from the bot. Auto-review runs it only when one of your Allow without asking rules matches and safety checks pass; otherwise it asks.",
	);
});

test("Auto-review is offered only for write-group tools of writable apps; read tools and read-only apps preserve stored review", () => {
	// Writable apps + write-group tools: all four levels, Auto-review between Always allow and Needs approval.
	for (const mode of [undefined, "read", "allow", "review", "write", "off"] as const) {
		assert.deepEqual(
			toolLevelOptions(false, mode, "write").map((o) => o.value),
			["always", "review", "ask", "never"],
		);
	}
	// Writable apps + read-group tools: never offer Auto-review unless already stored.
	for (const mode of [undefined, "read", "allow", "write", "off"] as const) {
		assert.deepEqual(
			toolLevelOptions(false, mode, "read").map((o) => o.value),
			["always", "ask", "never"],
		);
	}
	assert.deepEqual(
		toolLevelOptions(false, "review", "read").map((o) => o.value),
		["always", "review", "ask", "never"],
	);
	// Read-only apps (e.g. Linear): only Always allow + Blocked unless write/review already stored.
	for (const group of ["read", "write"] as const) {
		for (const mode of [undefined, "read", "allow", "off"] as const) {
			assert.deepEqual(
				toolLevelOptions(true, mode, group).map((o) => o.value),
				["always", "never"],
			);
		}
		assert.deepEqual(
			toolLevelOptions(true, "write", group).map((o) => o.value),
			["always", "ask", "never"],
		);
		assert.deepEqual(
			toolLevelOptions(true, "review", group).map((o) => o.value),
			["always", "review", "ask", "never"].filter((v) => v !== "ask"),
		);
	}
	assert.equal(appPermission("write"), "ask");
	assert.equal(appPermission("review"), "review");

	// Group options: writable write-group offers Auto-review; writable read-group and read-only omit it unless all stored.
	assert.deepEqual(
		groupLevelOptions(false, undefined, "write").map((o) => o.value),
		["always", "review", "ask", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(false, undefined, "read").map((o) => o.value),
		["always", "ask", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(false, "review", "read").map((o) => o.value),
		["always", "review", "ask", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(true, undefined, "read").map((o) => o.value),
		["always", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(true, "always", "read").map((o) => o.value),
		["always", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(true, "ask", "read").map((o) => o.value),
		["always", "ask", "never"],
	);
	assert.deepEqual(
		groupLevelOptions(true, "review", "read").map((o) => o.value),
		["always", "review", "never"],
	);
});

test("groupPermissionLevel returns the common level (including Auto-review) or undefined (Mixed) when tools differ", () => {
	const tools = [{ name: "a" }, { name: "b" }, { name: "c" }];
	assert.equal(groupPermissionLevel([], undefined), undefined);
	assert.equal(groupPermissionLevel(tools, undefined), "never");
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "read", b: "allow", c: "read" } }),
		"always",
		"read and allow both map to Always allow",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "review", b: "review", c: "review" } }),
		"review",
		"all review maps to Auto-review",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "write", b: "write", c: "write" } }),
		"ask",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "off" } }),
		"never",
		"off and unlisted both map to Blocked",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "review", b: "write", c: "review" } }),
		undefined,
		"review + write returns undefined (Mixed)",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "read", b: "write", c: "read" } }),
		undefined,
		"differing levels in the same group return undefined (Mixed)",
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "read", b: "off", c: "read" } }),
		undefined,
	);
	assert.equal(
		groupPermissionLevel(tools, { tools: { a: "read" } }),
		undefined,
		"listed read + unlisted (Blocked) is Mixed",
	);
});

test("one tool or group update preserves other tools, connectors and accounts, without mutation", () => {
	const current: BotConnectorPatch[] = [
		{ server: "mail", account: "personal", tools: { read_mail: "read", send_mail: "write" } },
		{ server: "calendar", account: "work", tools: { create: "allow", remove: "off" } },
	];
	const before = structuredClone(current);
	const next = setAppToolMode(current, "mail", "send_mail", appToolMode("always", "write"));
	assert.deepEqual(next, [
		{ server: "mail", account: "personal", tools: { read_mail: "read", send_mail: "allow" } },
		current[1],
	]);
	assert.deepEqual(current, before);
	assert.deepEqual(setAppToolMode([], "mail", "send_mail", "allow"), []);
	assert.deepEqual(setAppToolMode(current, "missing", "send_mail", "off"), current);

	const groupNext = setAppToolGroupMode(
		next,
		"mail",
		[{ name: "read_mail" }, { name: "send_mail" }],
		"write",
	);
	assert.deepEqual(groupNext, [
		{ server: "mail", account: "personal", tools: { read_mail: "write", send_mail: "write" } },
		current[1],
	]);
	assert.deepEqual(next[0]?.tools, { read_mail: "read", send_mail: "allow" });

	assert.equal(isToolEnabled(next[0], "send_mail"), true);
	assert.equal(isToolEnabled(undefined, "send_mail"), false);
	assert.equal(
		isToolEnabled(toggleToolMode(next, "mail", "send_mail", "write", false)[0], "send_mail"),
		false,
	);
	assert.equal(
		isToolEnabled(toggleToolMode(next, "mail", "send_mail", "write", true)[0], "send_mail"),
		true,
	);
	assert.deepEqual(
		toConnectorPatches([
			{ server: "mail", account: "personal", status: "ready", tools: { send_mail: "allow" } },
		]),
		[{ server: "mail", account: "personal", tools: { send_mail: "allow" } }],
	);
});

test("setBotToolAndCommit and setBotToolGroupAndCommit preserve stored modes on other apps (including Linear stored write and review)", async () => {
	const serverBot = {
		slug: "pi",
		connectors: [
			{
				server: "app-linear",
				account: "default",
				status: "ready",
				tools: { "list-issues": "review", "get-issue": "read" },
			},
			{
				server: "app-todoist",
				account: "default",
				status: "ready",
				tools: { "find-tasks": "read", "add-tasks": "off", "complete-tasks": "off" },
			},
		],
	} as unknown as BotInfo;

	const sent: BotConnectorPatch[][] = [];
	const toolRes = await setBotToolAndCommit({
		slug: "pi",
		server: "app-todoist",
		toolName: "add-tasks",
		mode: "review",
		readBot: async () => serverBot,
		patchBot: async (_slug, change) => {
			sent.push(change.connectors);
			return { bot: serverBot };
		},
		onChanged: () => {},
		onUnauthorized: () => assert.fail("no 401"),
	});
	assert.deepEqual(toolRes, { ok: true });
	assert.deepEqual(sent, [
		[
			{ server: "app-linear", tools: { "list-issues": "review", "get-issue": "read" } },
			{
				server: "app-todoist",
				tools: { "find-tasks": "read", "add-tasks": "review", "complete-tasks": "off" },
			},
		],
	]);

	sent.length = 0;
	const groupRes = await setBotToolGroupAndCommit({
		slug: "pi",
		server: "app-todoist",
		tools: [{ name: "add-tasks" }, { name: "complete-tasks" }],
		mode: "review",
		readBot: async () => serverBot,
		patchBot: async (_slug, change) => {
			sent.push(change.connectors);
			return { bot: serverBot };
		},
		onChanged: () => {},
		onUnauthorized: () => assert.fail("no 401"),
	});
	assert.deepEqual(groupRes, { ok: true });
	assert.deepEqual(sent, [
		[
			{ server: "app-linear", tools: { "list-issues": "review", "get-issue": "read" } },
			{
				server: "app-todoist",
				tools: { "find-tasks": "read", "add-tasks": "review", "complete-tasks": "review" },
			},
		],
	]);
});

test("a refused list replacement keeps the saved state; success shows the server's returned bot", async () => {
	const next = setAppToolMode(
		[{ server: "mail", account: "personal", tools: { send_mail: "write" } }],
		"mail",
		"send_mail",
		"allow",
	);
	const returned = { slug: "pi", connectors: [{ ...next[0], status: "ready" }] } as BotInfo;
	let shown: BotInfo | undefined;
	const result = await commitBotConnectors("pi", next, {
		patchBot: async (_slug, patch) => {
			assert.deepEqual(patch.connectors, next);
			return { bot: returned };
		},
		onChanged: (bot) => {
			shown = bot;
		},
		onUnauthorized: () => assert.fail("no 401"),
	});
	assert.equal(result.ok, true);
	assert.equal(shown, returned);
	shown = undefined;
	assert.deepEqual(
		await commitBotConnectors("pi", next, {
			patchBot: async () => {
				throw new ApiError(409, "The account changed. Try again.");
			},
			onChanged: (bot) => {
				shown = bot;
			},
			onUnauthorized: () => assert.fail("no 401"),
		}),
		{ ok: false, error: "The account changed. Try again." },
	);
	assert.equal(shown, undefined);
});

test("SSR: ToolPermissionsGroups and BotConnectorsSection render Auto-review for write tools, Mixed when differing, and stored review on read/read-only tools", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-perm-modes-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: {
				contents: `
			import { renderToStaticMarkup } from "react-dom/server";
			import { ToolPermissionsGroups } from "./web/src/ToolPermissions.tsx";
			import { BotConnectorsSection } from "./web/src/BotConnectors.tsx";
			import { OptionMenu } from "./web/src/OptionMenu.tsx";
			import { toolLevelOptions } from "./web/src/permission-modes.ts";
			const noop = () => {};
			const groups = [
				{ id: "read", title: "Reads", tools: [{ name: "list_docs", title: "List docs" }, { name: "read_doc", title: "Read doc" }] },
				{ id: "write", title: "Writes", tools: [{ name: "append_note", title: "Append note" }, { name: "send_mail", title: "Send mail" }] },
			];
			export const writableMixed = () => renderToStaticMarkup(
				<ToolPermissionsGroups
					idPrefix="w"
					groups={groups}
					entry={{ tools: { list_docs: "read", read_doc: "review", append_note: "review", send_mail: "write" } }}
					initialOpenGroups={{ read: true, write: true }}
					onSetToolMode={noop}
					onSetGroupMode={noop}
				/>
			);
			export const writableAllReview = () => renderToStaticMarkup(
				<ToolPermissionsGroups
					idPrefix="ar"
					groups={groups}
					entry={{ tools: { list_docs: "read", read_doc: "read", append_note: "review", send_mail: "review" } }}
					initialOpenGroups={{ read: true, write: true }}
					onSetToolMode={noop}
					onSetGroupMode={noop}
				/>
			);
			export const readOnlyStoredReview = () => renderToStaticMarkup(
				<ToolPermissionsGroups
					idPrefix="ro"
					groups={[{ id: "read", title: "Reads", tools: [{ name: "list-issues", title: "List issues" }] }]}
					entry={{ tools: { "list-issues": "review" } }}
					readOnly={true}
					initialOpenGroups={{ read: true }}
					onSetToolMode={noop}
					onSetGroupMode={noop}
				/>
			);
			export const openMenu = (readOnly, group, storedMode) => renderToStaticMarkup(
				<OptionMenu
					label="Level"
					labelledBy="lbl"
					options={toolLevelOptions(readOnly, storedMode, group)}
					value={storedMode === "review" ? "review" : "ask"}
					defaultOpen={true}
					onSelect={noop}
				/>
			);
			export const botSettings = () => renderToStaticMarkup(
				<BotConnectorsSection
					bot={{ slug: "pi", name: "Pi", pinned: false, hidden: false, hosts: [], connectors: [{ server: "notes", account: "default", status: "ready", tools: { list_docs: "read", append_note: "review" } }] }}
					botName="Pi"
					onChanged={noop}
					onUnauthorized={noop}
					initial={{
						servers: [{ name: "notes", origin: "http://127.0.0.1:9", requiresCredential: false, kind: null }],
						statuses: [{ server: "notes", account: "default", state: "ready" }],
						catalogs: { "notes@default": { server: "notes", account: "default", read: [{ name: "list_docs", title: "List docs" }], write: [{ name: "append_note", title: "Append note" }] } },
					}}
				/>
			);
		`,
				loader: "tsx",
				resolveDir: path.resolve(import.meta.dirname, "../.."),
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		const ssr = createRequire(import.meta.url)(outfile) as {
			writableMixed(): string;
			writableAllReview(): string;
			readOnlyStoredReview(): string;
			openMenu(readOnly: boolean, group: "read" | "write", storedMode: string): string;
			botSettings(): string;
		};
		const mixed = ssr.writableMixed();
		// Both Reads (read + review) and Writes (review + write) show Mixed, and stored review shows Auto-review (never Blocked).
		assert.equal((mixed.match(/>Mixed</g) ?? []).length, 2);
		assert.equal((mixed.match(/>Auto-review</g) ?? []).length, 2);
		assert.ok(mixed.includes(TOOL_LEVEL_HINT));

		const allRev = ssr.writableAllReview();
		assert.equal(
			(allRev.match(/>Auto-review</g) ?? []).length,
			3,
			"Writes group + 2 write tools show Auto-review",
		);

		const ro = ssr.readOnlyStoredReview();
		assert.equal(
			(ro.match(/>Auto-review</g) ?? []).length,
			2,
			"read-only stored review displays Auto-review on group and tool",
		);
		assert.doesNotMatch(ro, />Blocked</);

		const writeMenu = ssr.openMenu(false, "write", "write");
		assert.deepEqual(
			[...writeMenu.matchAll(/role="menuitemradio"[^>]*><span>([^<]+)<\/span>/g)].map((m) => m[1]),
			["Always allow", "Auto-review", "Needs approval", "Blocked"],
		);
		const readMenu = ssr.openMenu(false, "read", "read");
		assert.deepEqual(
			[...readMenu.matchAll(/role="menuitemradio"[^>]*><span>([^<]+)<\/span>/g)].map((m) => m[1]),
			["Always allow", "Needs approval", "Blocked"],
		);
		const linearMenu = ssr.openMenu(true, "read", "read");
		assert.deepEqual(
			[...linearMenu.matchAll(/role="menuitemradio"[^>]*><span>([^<]+)<\/span>/g)].map((m) => m[1]),
			["Always allow", "Blocked"],
		);

		const settingsHtml = ssr.botSettings();
		assert.equal(
			(settingsHtml.match(/>Auto-review</g) ?? []).length,
			2,
			"Settings shows Auto-review on Writes group + append_note",
		);
		assert.ok(settingsHtml.includes(TOOL_LEVEL_HINT));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
