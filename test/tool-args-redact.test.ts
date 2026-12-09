// Slice 1: server-side redaction of tool arguments before they cross the web API wire (docs/tech-layer-design.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryId, EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { AssistantEntry, ToolResultEntry } from "@earendil-works/pi-durable";
import { redactToolArgs } from "../src/core/tool-args-redact.ts";
import { entryDto, liveDto } from "../src/web/dto.ts";
import { buildTimeline, webHost } from "../web/src/turns.ts";

function assistantEntry(
	id: number,
	calls: { id: string; name: string; arguments: JsonObject }[],
): EntryRecord {
	const msg: AssistantMessage = {
		role: "assistant",
		content: calls.map((call) => ({
			type: "toolCall" as const,
			id: call.id,
			name: call.name,
			arguments: call.arguments,
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1000,
	};
	return {
		id: id as EntryId,
		conversationId: 1 as ConversationId,
		kind: AssistantEntry.kind,
		data: {},
		model: [msg],
	};
}

function toolResultEntry(
	id: number,
	callId: string,
	toolName: string,
	durationMs?: number,
): EntryRecord {
	const msg: ToolResultMessage = {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 2000,
		...(durationMs !== undefined ? { durationMs } : {}),
	};
	return {
		id: id as EntryId,
		conversationId: 1 as ConversationId,
		kind: ToolResultEntry.kind,
		data: {},
		model: [msg],
	};
}

test("bash arguments mask headers, user flags, queries, assignments, and URL userinfo while keeping hosts", () => {
	const cases = [
		{
			cmd: 'curl -H "Authorization: Bearer sk-ant-secret1234567890abcd" https://api.shop.example/v1?token=TOPSECRET',
			secret: ["sk-ant-secret1234567890abcd", "TOPSECRET"],
			host: "api.shop.example",
		},
		{
			cmd: 'curl --header "X-Api-Key: MY_HEADER_SECRET" https://prices.example/list',
			secret: ["MY_HEADER_SECRET"],
			host: "prices.example",
		},
		{
			cmd: 'curl --header="X-Token: EQ_HEADER_SECRET" https://prices.example/list',
			secret: ["EQ_HEADER_SECRET"],
			host: "prices.example",
		},
		{
			cmd: "curl -u alice:SPACE_USER_SECRET https://bank.example/export",
			secret: ["SPACE_USER_SECRET"],
			host: "bank.example",
		},
		{
			cmd: "curl --user alice:LONG_USER_SECRET https://bank.example/export",
			secret: ["LONG_USER_SECRET"],
			host: "bank.example",
		},
		{
			cmd: "curl --proxy-user=bob:PROXY_SECRET -ualice:ATTACHED_SECRET -U proxy:SHORT_PROXY_SECRET https://bank.example/export",
			secret: ["PROXY_SECRET", "ATTACHED_SECRET", "SHORT_PROXY_SECRET"],
			host: "bank.example",
		},
		{
			cmd: "API_KEY=ASSIGN_SECRET curl https://user:URL_PASS@shop.example/p?sig=QUERY_SIG",
			secret: ["ASSIGN_SECRET", "URL_PASS", "QUERY_SIG"],
			host: "shop.example",
		},
		{
			cmd: 'curl -H \\\n "Authorization: Bearer MULTILINE_HDR_SECRET" https://shop.example/p',
			secret: ["MULTILINE_HDR_SECRET"],
			host: "shop.example",
		},
	];
	for (const c of cases) {
		const redacted = redactToolArgs("bash", { command: c.cmd }) as { command: string };
		for (const secret of c.secret) {
			assert.equal(
				redacted.command.includes(secret),
				false,
				`leaked ${secret} in ${redacted.command}`,
			);
		}
		assert.equal(webHost(redacted.command), c.host);
	}
});

test("vault_login, web_fetch, write, and edit redact URLs, vault ids, and file bodies", () => {
	const vault = redactToolArgs("vault_login", {
		action: "fill",
		url: "https://alice:pw@bank.example/signin?next=/home#top",
		item: "vlt_abc123",
	}) as Record<string, unknown>;
	assert.equal(vault.url, "https://bank.example/signin");
	assert.equal(vault.item, "[saved login]");

	const fetched = redactToolArgs("web_fetch", {
		url: "https://alice:pw@shop.example/item/42?api_key=SECRET#reviews",
		login: "l_abc123",
	}) as Record<string, unknown>;
	assert.equal(fetched.url, "https://shop.example/item/42");
	assert.equal(fetched.login, "[saved login]");

	const browsed = redactToolArgs("browser", {
		action: "open",
		url: "https://alice:pw@app.example/dashboard?token=SECRET#tab",
		text: "sensitive form input",
		item: "l_secret123",
	}) as Record<string, unknown>;
	assert.equal(browsed.url, "https://app.example/dashboard");
	assert.equal(browsed.text, "[20 characters]");
	assert.equal(browsed.item, "[saved login]");

	const written = redactToolArgs("write", {
		path: "notes/plan.md",
		content: "password: supersecretvalue123",
	}) as Record<string, unknown>;
	assert.equal(written.path, "notes/plan.md");
	assert.equal(written.content, "[29 characters]");

	const edited = redactToolArgs("edit", {
		path: "notes/plan.md",
		oldText: "old secret sk-1234567890abcdefghij",
		newText: "new secret",
	}) as Record<string, unknown>;
	assert.equal(edited.path, "notes/plan.md");
	assert.equal(edited.oldText, "[34 characters]");
	assert.equal(edited.newText, "[10 characters]");

	const realEdit = redactToolArgs("edit", {
		path: "notes/plan.md",
		edits: [{ oldText: "OLD_BODY_TEXT", newText: "NEW_BODY_TEXT_LONGER" }],
	}) as { path: string; edits: { oldText: string; newText: string }[] };
	assert.equal(realEdit.path, "notes/plan.md");
	assert.deepEqual(realEdit.edits, [{ oldText: "[13 characters]", newText: "[20 characters]" }]);
});

test("entryDto and liveDto redact secrets on the wire and preserve plain step titles and durationMs", () => {
	const entries = [
		assistantEntry(1, [
			{
				id: "c1",
				name: "bash",
				arguments: {
					command: 'curl -H "X-Key: LEAK_HDR" -u bob:LEAK_USR https://shop.example/a?k=LEAK_Q',
				},
			},
			{
				id: "c2",
				name: "write",
				arguments: { path: "dir/report.txt", content: "LEAK_BODY_SECRET" },
			},
			{
				id: "c3",
				name: "vault_login",
				arguments: {
					action: "fill",
					url: "https://u:LEAK_VPASS@login.example/auth?s=LEAK_VQ",
					item: "LEAK_ITEM_ID",
				},
			},
			{
				id: "c4",
				name: "web_search",
				arguments: { query: "key sk-1234567890abcdefghijklmnop" },
			},
			{
				id: "c5",
				name: "edit",
				arguments: {
					path: "dir/notes.md",
					edits: [{ oldText: "LEAK_EDIT_OLD", newText: "LEAK_EDIT_NEW" }],
				},
			},
		]),
		toolResultEntry(2, "c1", "bash", 1420),
		toolResultEntry(3, "c2", "write"),
	];

	const dtos = entries.map((e) => entryDto(e)).filter((d) => d !== undefined);
	const wire = JSON.stringify(dtos);
	for (const leak of [
		"LEAK_HDR",
		"LEAK_USR",
		"LEAK_Q",
		"LEAK_BODY_SECRET",
		"LEAK_VPASS",
		"LEAK_VQ",
		"LEAK_ITEM_ID",
		"LEAK_EDIT_OLD",
		"LEAK_EDIT_NEW",
		"sk-1234567890abcdefghijklmnop",
	]) {
		assert.equal(wire.includes(leak), false, `entryDto leaked ${leak}`);
	}

	const live: LiveState = {
		run: { taskId: 1 as never, startedAt: 1000, status: "running" } as never,
		tools: [
			{ callId: "c1", name: "bash", status: "running" } as never,
			{ callId: "c2", name: "write", status: "running" } as never,
			{ callId: "c3", name: "vault_login", status: "running" } as never,
		],
	};
	const liveWire = JSON.stringify(liveDto(live, entries));
	for (const leak of ["LEAK_HDR", "LEAK_USR", "LEAK_Q", "LEAK_BODY_SECRET", "LEAK_ITEM_ID"]) {
		assert.equal(liveWire.includes(leak), false, `liveDto leaked ${leak}`);
	}

	// Plain titles and durationMs survive redaction.
	const timeline = buildTimeline(dtos as never);
	const turn = timeline.find((item) => item.type === "turn");
	assert.ok(turn && turn.type === "turn");
	assert.equal(turn.steps[0]?.title, "Opened shop.example");
	assert.equal(turn.steps[0]?.calls[0]?.durationMs, 1420);
	assert.equal(turn.steps[1]?.title, "Created report.txt");
	assert.equal(turn.steps[1]?.calls[0]?.durationMs, undefined);
});
