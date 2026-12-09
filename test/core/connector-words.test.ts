// PR1 connected-app step words: catalog names, custom names, actions and bounded subjects.
import assert from "node:assert/strict";
import test from "node:test";
import {
	connectorAction,
	connectorAppLabel,
	connectorSubject,
	resolveConnectorCall,
} from "../../src/core/connector-words.ts";
import { connectorToolName } from "../../src/core/connectors-store.ts";
import { CONNECTOR_PRESETS, presetServerName } from "../../src/shared/connector-presets.ts";

test("each preset read resolves to explicit plain action words", () => {
	for (const preset of CONNECTOR_PRESETS) {
		const server = presetServerName(preset.id);
		assert.equal(connectorAppLabel(server), preset.label);
		for (const tool of preset.readTools ?? []) {
			assert.deepEqual(resolveConnectorCall(connectorToolName(server, tool)), { server, tool });
			const action = connectorAction(server, tool);
			assert.equal(action.verb, "read", tool);
			assert.notEqual(action.object, "", tool);
		}
	}
	assert.deepEqual(connectorAction("app-linear", "get_issue"), { verb: "read", object: "issue" });
	assert.deepEqual(connectorAction("app-notion", "notion-create-pages", { pages: [{}, {}, {}] }), {
		verb: "create",
		object: "page",
		count: 3,
	});
});

test("hashed catalog names and custom namespaces resolve; globals do not", () => {
	const tool = "create-page-with-a-very-long-tool-name-for-a-custom-integration-catalog";
	const server = "team-docs";
	const name = connectorToolName(server, tool);
	assert.ok(`mcp__${server}__${tool}`.length > 64);
	assert.match(name, /_[a-f\d]{8}$/);
	assert.deepEqual(resolveConnectorCall(name), {
		server,
		tool: name.slice("mcp__team_docs__".length, -9),
	});
	const custom = "team--docs";
	const long = connectorToolName(custom, tool);
	assert.deepEqual(resolveConnectorCall(long, [{ server: custom, tools: { [tool]: "write" } }]), {
		server: custom,
		tool,
	});
	assert.equal(connectorAppLabel("app-team_docs"), "Team docs");
	assert.deepEqual(resolveConnectorCall("mcp__team_docs__create_page"), {
		server: "team-docs",
		tool: "create_page",
	});
	assert.deepEqual(connectorAction("team-docs", "create_page"), { verb: "create", object: "page" });
	assert.deepEqual(connectorAction("team-docs", "publish_office"), { verb: "use", object: "" });
	assert.equal(resolveConnectorCall("search_tools"), undefined);
	assert.equal(resolveConnectorCall("mcp__incomplete"), undefined);
});

test("subjects use display fields, clip, and omit raw identifiers, URLs and JSON", () => {
	const long = "a".repeat(80);
	assert.equal(
		connectorSubject("app-notion", "notion-search", { query: long }),
		`${"a".repeat(60)}…`,
	);
	assert.equal(
		connectorSubject("app-notion", "notion-create-pages", {
			pages: [
				{
					properties: { Name: { type: "title", title: [{ text: { content: "Meeting notes" } }] } },
				},
			],
		}),
		"Meeting notes",
	);
	assert.equal(
		connectorSubject("app-todoist", "add-tasks", { tasks: [{ content: " Buy\n bread " }] }),
		"Buy bread",
	);
	assert.equal(connectorSubject("app-linear", "get_issue", { id: "ENG-12" }), "ENG-12");
	assert.equal(
		connectorSubject("app-linear", "get_issue", { id: "550e8400-e29b-41d4-a716-446655440000" }),
		undefined,
	);
	assert.equal(connectorSubject("app-todoist", "find-tasks", { ids: ["123", "456"] }), undefined);
	assert.deepEqual(
		connectorAction("app-todoist", "get_or_delete_task"),
		{ verb: "use", object: "" },
		"a name that mixes a read and a write verb is not a read",
	);
	assert.deepEqual(connectorAction("app-todoist", "find-tasks"), { verb: "read", object: "task" });
	for (const query of [
		"12345",
		12345,
		"https://example.com/page",
		"Open example.com",
		'{"secret":1}',
		"mcp__app_notion__notion_search",
		"sk-proj-AbCdEfGhIjKlMnOp",
	]) {
		assert.equal(connectorSubject("app-notion", "notion-search", { query }), undefined);
	}
	assert.equal(
		connectorSubject("app-notion", "notion-search", { query: "Q3 planning notes" }),
		"Q3 planning notes",
	);
	// A long title-cased word is not a key: only a capital after the first letter marks mixed case.
	assert.equal(
		connectorSubject("app-notion", "notion-search", { query: "Implementation plan" }),
		"Implementation plan",
	);
});
