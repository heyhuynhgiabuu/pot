// PR1: durable result and live nested app calls become safe browser DTOs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EntryId, EntryRecord, NestedToolSlot } from "@earendil-works/pi-durable";
import type { CodemodeNestedCall } from "@earendil-works/pi-durable/codemode";
import { connectorBlockText } from "../../src/core/connectors.ts";
import { connectorToolName } from "../../src/core/connectors-store.ts";
import { entryDto, liveDto } from "../../src/web/dto.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";

const parent = "script";
const notion = connectorToolName("app-notion", "notion-create-pages");
const todoist = connectorToolName("app-todoist", "add-tasks");
const block = `Tool call blocked: ${connectorBlockText({ server: "app-todoist", tool: "add-tasks" })}`;
const privateText = "private-token-must-not-leave";

function result(
	calls: CodemodeNestedCall[],
	scriptError?: string,
): Omit<EntryRecord, "id" | "conversationId"> {
	return {
		kind: "pi.tool-result",
		data: { diagnostics: [] },
		model: [
			{
				role: "toolResult",
				toolCallId: parent,
				toolName: "codemode",
				isError: scriptError !== undefined,
				timestamp: 1,
				content: [
					{
						type: "text",
						text:
							scriptError === undefined
								? privateText
								: `Script failed\nWall time 0.1 seconds\nOutput:\n\nScript error:\nError: ${scriptError}\n    at script\n\nTool calls made before the failure`,
					},
				],
				details: { calls },
			},
		],
	};
}

test("a nested error's clipped preview never hides a separate script error", () => {
	const shared = privateText.repeat(30).slice(0, 497);
	const preview = `${shared}...`;
	for (const scriptError of [`${shared}${"X".repeat(40)} different failure`, preview]) {
		const dto = entryDto({
			...result(
				[{ id: 1, name: notion, args: "{}", status: "error", error: preview }],
				scriptError,
			),
			id: 1 as EntryId,
			conversationId: 1 as EntryRecord["conversationId"],
		});
		assert.equal(dto?.kind, "tool");
		assert.equal(dto.calls?.[0]?.status, "error");
		assert.equal(dto.scriptFailureCovered, undefined);
		assert.doesNotMatch(JSON.stringify(dto), /private-token/);
	}
});

test("an exact short app error still covers the same script failure", () => {
	const dto = entryDto({
		...result(
			[{ id: 1, name: notion, args: "{}", status: "error", error: privateText }],
			privateText,
		),
		id: 1 as EntryId,
		conversationId: 1 as EntryRecord["conversationId"],
	});
	assert.equal(dto?.kind, "tool");
	assert.equal(dto.scriptFailureCovered, true);
	assert.doesNotMatch(JSON.stringify(dto), /private-token/);
});

test("a caught app error does not cover a different stored script failure", () => {
	const dto = entryDto({
		...result(
			[{ id: 1, name: notion, args: "{}", status: "error", error: privateText }],
			`Script failed while recovering from ${privateText}`,
		),
		id: 1 as EntryId,
		conversationId: 1 as EntryRecord["conversationId"],
	});
	assert.equal(dto?.kind, "tool");
	assert.equal(dto.ok, false);
	assert.equal(dto.calls?.[0]?.status, "error");
	assert.equal(dto.scriptFailureCovered, undefined);
	assert.doesNotMatch(JSON.stringify(dto), /private-token/);
});

test("stored codemode details project safe calls after reopening SQLite", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-app-step-dto-"));
	try {
		const first = await openFauxBot(dir);
		let resultId: EntryId;
		try {
			resultId = await first.root.commit(
				async (tx) =>
					(
						await tx.appendEntry(
							first.root.id,
							result([
								{
									id: 1,
									name: notion,
									args: JSON.stringify({ pages: [{ title: "Meeting", body: privateText }] }),
									status: "ok",
								},
								{ id: 2, name: todoist, args: "{}", status: "error", error: block },
								{ id: 3, name: notion, args: "{}", status: "cancelled" },
								{ id: 4, name: "search_tools", args: "{}", status: "ok" },
							]),
						)
					).id,
				BACKGROUND_CONTEXT,
			);
		} finally {
			await first.close();
		}
		const second = await openFauxBot(dir);
		try {
			const entry = (await second.root.entries({}, 30, undefined, BACKGROUND_CONTEXT)).items.find(
				(row) => row.id === resultId,
			);
			assert.ok(entry);
			const dto = entryDto(entry);
			assert.equal(dto?.kind, "tool");
			assert.deepEqual(
				dto.calls?.map(({ id, parentCallId, app, verb, object, status, subject }) => [
					id,
					parentCallId,
					app,
					verb,
					object,
					status,
					subject,
				]),
				[
					["script/c1", "script", "Notion", "create", "page", "done", "Meeting"],
					["script/c2", "script", "Todoist", "create", "task", "asked", undefined],
					["script/c3", "script", "Notion", "create", "page", "error", undefined],
				],
			);
			assert.doesNotMatch(JSON.stringify(dto), /private-token|"args"|Tool call blocked/);
		} finally {
			await second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("live nested slots expose statuses by parent but omit argument blobs", () => {
	const slot: NestedToolSlot = {
		callId: "script/c1",
		parentCallId: parent,
		taskId: 2 as NestedToolSlot["taskId"],
		parentTaskId: 1 as NestedToolSlot["parentTaskId"],
		name: notion,
		status: "running",
		arguments: { pages: [{ title: "Draft", content: privateText }] },
	};
	const live = liveDto({
		nestedTools: [
			slot,
			{
				...slot,
				callId: "another/c1",
				parentCallId: "another",
				name: todoist,
				status: "done",
				summary: { isError: true, error: block },
			},
			{ ...slot, callId: "script/c2", name: "read" },
		],
	});
	assert.deepEqual(
		live.nested?.map(({ id, parentCallId, subject, status }) => [
			id,
			parentCallId,
			subject,
			status,
		]),
		[
			["script/c1", "script", "Draft", "running"],
			["another/c1", "another", undefined, "asked"],
		],
	);
	assert.doesNotMatch(JSON.stringify(live), /private-token|"arguments"|Tool call blocked/);
});

test("a configured custom tool resolves through its exact namespace and hashed name", () => {
	const server = "team--docs";
	const tool = "create-page-with-a-very-long-tool-name-for-a-custom-integration-catalog";
	const nested: NestedToolSlot = {
		callId: "script/c1",
		parentCallId: parent,
		taskId: 2 as NestedToolSlot["taskId"],
		parentTaskId: 1 as NestedToolSlot["parentTaskId"],
		name: connectorToolName(server, tool),
		status: "running",
		arguments: {},
	};
	const dto = liveDto({ nestedTools: [nested] }, [], [{ server, tools: { [tool]: "write" } }]);
	assert.deepEqual(
		dto.nested?.map(({ server, app, tool, verb }) => [server, app, tool, verb]),
		[[server, "Team docs", tool, "create"]],
	);
});
