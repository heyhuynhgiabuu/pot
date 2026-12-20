// Permissions wave 4: real coding tools and MCP calls, stored cards, fresh settings and restart recovery.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { APPROVAL_RETRY_ENTRY_KIND, COMPUTER_PREVIEW_MAX } from "../src/core/approvals.ts";
import {
	configureBotChild,
	createBot,
	ensureRoomConversation,
	setBotConnectors,
	updateBot,
} from "../src/core/bots.ts";
import {
	addComputerGrant,
	readComputerGrants,
	takeComputerGrant,
} from "../src/core/computer-grants.ts";
import type { ConnectorToolMode } from "../src/core/connectors-store.ts";
import {
	addPermissionRule,
	isApprovalMode,
	isComputerRule,
	readPermissions,
	setPermissions,
} from "../src/core/permissions-store.ts";
import { readRoom } from "../src/core/rooms-store.ts";
import { RoutineDoc } from "../src/core/routine-store.ts";
import { messageText } from "../src/core/text.ts";
import { egressDirFor, readGrants } from "../src/sandbox/egress.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { isFloorTurn, newScript, openRoomsBot } from "./helpers/rooms-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
const now = () => 1_800_000_000_000;

for (const verdict of ["ask", "failed", "none"] as const)
	test(`routine preauth respects Always-ask judge verdict ${verdict}`, async () => {
		const dir = temp();
		const rule = { id: "ask-1", text: "Ask before reading .env", createdAt: now() };
		let judged = 0;
		const bot = await openFauxBot(dir, {
			now,
			responses: [
				responses("bash", { command: "cat /workspace/.env" })[0],
				(context) => {
					judged++;
					const system = JSON.stringify(
						context.messages.find((message) => message.role === "system"),
					);
					assert.ok(system.includes(rule.text));
					const label = system.match(/ask-[0-9a-f]{8}/)?.[0];
					assert.ok(label);
					return fauxAssistantMessage(
						verdict === "failed"
							? "not JSON"
							: JSON.stringify({ ask: verdict === "ask" ? label : null, allow: null }),
					);
				},
				fauxAssistantMessage("Finished."),
			],
		});
		try {
			await setPermissions(bot.harness, { computer: "ask", askRules: [rule] });
			await bot.harness.commit(async (tx) => {
				await bot.routines.ops.create(
					tx,
					bot.root.id,
					{ name: "Read files", prompt: "Check files", schedule: { kind: "every", minutes: 5 } },
					now(),
					0,
				);
				(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).preauth = [
					{ kind: "computer", command: "cat /workspace/.env" },
				];
			}, ctx);
			const run = await bot.harness.commit(
				(tx) => bot.routines.ops.test(tx, bot.root.id, "r1", now(), 0),
				ctx,
			);
			await until(async () =>
				(await bot.jobs.ops.list(bot.root.id)).some((job) =>
					verdict === "none" ? job.status === "done" : job.status === "needs-you",
				),
			);
			const [job] = await bot.jobs.ops.list(bot.root.id);
			const cards = await bot.approvals.list(job.conversation as ConversationId);
			assert.equal(judged, 1);
			assert.equal(cards.length, verdict === "none" ? 0 : 1);
			if (verdict !== "none") {
				assert.deepEqual(
					cards[0].rule,
					verdict === "ask" ? { kind: "matched", text: rule.text } : { kind: "failed" },
				);
				await bot.approvals.decide("pi", job.conversation as ConversationId, cards[0].id, "deny");
			}
			await bot.harness.waitForTask(run.task as never, ctx);
		} finally {
			await bot.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
const temp = () => mkdtempSync(path.join(os.tmpdir(), "permissions-"));
const responses = (name: string, args: Parameters<typeof fauxToolCall>[1]) => [
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
	fauxAssistantMessage("done"),
];

for (const scope of ["main", "room", "r2", "user-job", "ask_bot"] as const)
	test(`r1 computer preauth does not apply in ${scope}`, async () => {
		const dir = temp();
		const bot = await openFauxBot(dir, { now });
		try {
			await setPermissions(bot.harness, { computer: "ask" });
			await bot.harness.commit(async (tx) => {
				for (const name of ["First", "Second"])
					await bot.routines.ops.create(
						tx,
						bot.root.id,
						{ name, prompt: "Read files", schedule: { kind: "every", minutes: 5 } },
						now(),
						0,
					);
				(await tx.doc(RoutineDoc, bot.root.id, "r1", "r1")).preauth = [
					{ kind: "computer", command: "pwd" },
				];
			}, ctx);
			bot.faux.setResponses(
				Array.from({ length: 30 }, () => (context) => {
					if (context.messages.at(-1)?.role === "toolResult")
						return fauxAssistantMessage("Waiting for approval.");
					const content = messageText(
						context.messages.findLast((message) => message.role === "user"),
					);
					return fauxAssistantMessage(
						[
							fauxToolCall(
								scope === "ask_bot" && content.includes("Ask pi") ? "ask_bot" : "bash",
								scope === "ask_bot" && content.includes("Ask pi")
									? { bot: "pi", question: "Read files", wait: false }
									: { command: "pwd" },
							),
						],
						{ stopReason: "toolUse" },
					);
				}),
			);
			let conversation = bot.root;
			if (scope === "room") {
				const id = await bot.harness.commit(
					(tx) => ensureRoomConversation(tx, "pi", "scope-room"),
					ctx,
				);
				assert.ok(id);
				const room = await bot.harness.conversation(id, ctx);
				assert.ok(room);
				conversation = room;
			}
			if (scope === "main" || scope === "room")
				await conversation.submit({ type: "input", content: "Read files" }, ctx);
			else if (scope === "ask_bot") {
				const { conversation: sender } = await createBot(bot.harness, {
					slug: "sender",
					role: "Asks pi",
				});
				await sender.submit({ type: "input", content: "Ask pi" }, ctx);
			} else {
				if (scope === "r2")
					await bot.harness.commit(
						(tx) => bot.routines.ops.test(tx, bot.root.id, "r2", now(), 0),
						ctx,
					);
				else
					await bot.harness.commit(
						(tx) =>
							bot.jobs.ops.start(
								tx,
								bot.root.id,
								{ title: "Read files", prompt: "Read files" },
								"scope:user",
							),
						ctx,
					);
				await until(
					async () => ((await bot.jobs.ops.list(bot.root.id))[0]?.conversation ?? 0) !== 0,
				);
				const [job] = await bot.jobs.ops.list(bot.root.id);
				const child = await bot.harness.conversation(job.conversation as ConversationId, ctx);
				assert.ok(child);
				conversation = child;
			}
			await until(async () => (await bot.approvals.list(conversation.id)).length === 1);
			const [card] = await bot.approvals.list(conversation.id);
			assert.equal(card.kind, "computer");
			assert.equal(card.status, "pending");
			assert.match(card.pathPreview, /pwd/);
		} finally {
			await bot.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
const say = async (conversation: Conversation) =>
	(await conversation.submit({ type: "input", content: "do it" }, ctx)).wait(ctx);
async function entries(conversation: Conversation) {
	return (
		await conversation.commit(
			(tx) =>
				tx.scanEntries({ conversationId: conversation.id, order: "ascending" }, 200, undefined),
			ctx,
		)
	).items;
}
async function toolText(conversation: Conversation) {
	return (await entries(conversation))
		.filter((entry) => entry.kind === "pi.tool-result")
		.map((entry) => [messageText(entry.model?.[0]), JSON.stringify(entry.data)].join("\n"))
		.join("\n");
}

test("permissions defaults, guards and isolated grants fail closed", async () => {
	const dir = temp();
	const bot = await openFauxBot(dir, { now });
	try {
		assert.deepEqual(await readPermissions(bot.harness), {
			mode: "auto",
			computer: "allow",
			askRules: [],
			allowRules: [],
		});
		assert.equal(isApprovalMode("auto"), true);
		assert.equal(isApprovalMode("invalid"), false);
		assert.equal(isComputerRule("never"), true);
		assert.equal(isComputerRule(null), false);
		assert.deepEqual(readComputerGrants(dir), []);
		writeFileSync(path.join(dir, "computer-grants.json"), "bad json");
		assert.deepEqual(readComputerGrants(dir), []);
		addComputerGrant(dir, { id: "a1", tool: "bash", argsHash: "hash", expiresAt: now() + 1 });
		assert.equal(takeComputerGrant(dir, "write", "hash", now()), undefined);
		assert.equal(takeComputerGrant(dir, "bash", "other", now()), undefined);
		assert.equal(takeComputerGrant(dir, "bash", "hash", now())?.id, "a1");
		assert.deepEqual(readComputerGrants(dir), []);
		addComputerGrant(dir, { id: "a2", tool: "bash", argsHash: "hash", expiresAt: now() });
		assert.equal(takeComputerGrant(dir, "bash", "hash", now()), undefined);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer never blocks bash and write effects and leaves read available", async () => {
	const dir = temp();
	const target = path.join(dir, "forbidden");
	const bot = await openFauxBot(dir, { now });
	try {
		await setPermissions(bot.harness, { computer: "never", mode: "allow-all" });
		for (const [name, args] of [
			["bash", { command: `touch ${target}` }],
			["write", { path: target, content: "no" }],
		] as const) {
			bot.faux.setResponses(responses(name, args));
			await say(bot.root);
			assert.equal(existsSync(target), false);
		}
		assert.match(await toolText(bot.root), /not available|Computer access is set to Never allow/);
		const offered = (await bot.root.agent(ctx)).tools.map((tool) => tool.name);
		assert.equal(offered.includes("bash"), false);
		assert.equal(offered.includes("write"), false);
		assert.equal(offered.includes("edit"), false);
		assert.equal(offered.includes("read"), true);
		writeFileSync(target, "readable");
		bot.faux.setResponses(responses("read", { path: target }));
		await say(bot.root);
		assert.match(await toolText(bot.root), /readable/);
		assert.deepEqual(await bot.approvals.list(bot.root.id), []);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer ask refuses commands too long to show without executing or creating a card or grant", async () => {
	const dir = temp();
	const target = path.join(dir, "hidden-effect");
	const command = `: ${"x".repeat(COMPUTER_PREVIEW_MAX)}; touch ${target}`;
	assert.ok(command.length > COMPUTER_PREVIEW_MAX);
	const bot = await openFauxBot(dir, { now, responses: responses("bash", { command }) });
	try {
		await setPermissions(bot.harness, { computer: "ask" });
		await say(bot.root);
		assert.equal(existsSync(target), false);
		assert.match(await toolText(bot.root), /longer than 500 characters.*It was not run/);
		assert.deepEqual(await bot.approvals.list(bot.root.id), []);
		assert.deepEqual(readComputerGrants(egressDirFor(dir, "pi")), []);
		assert.equal(existsSync(path.join(egressDirFor(dir, "pi"), "computer-grants.json")), false);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer write and edit cards show the full change and refuse overlong changes without effects or grants", async () => {
	const dir = temp();
	const bot = await openFauxBot(dir, { now });
	try {
		await setPermissions(bot.harness, { computer: "ask" });
		for (const name of ["write", "edit"] as const) {
			for (const content of ["new text", "", "x".repeat(COMPUTER_PREVIEW_MAX)]) {
				const target = path.join(dir, `${name}-${content.length}.txt`);
				writeFileSync(target, "original text");
				const args: Parameters<typeof fauxToolCall>[1] =
					name === "write"
						? { path: target, content }
						: { path: target, edits: [{ oldText: "original text", newText: content }] };
				const before = await bot.approvals.list(bot.root.id);
				bot.faux.setResponses(responses(name, args));
				const submission = await bot.root.submit({ type: "input", content: "do it" }, ctx);
				if (content.length >= COMPUTER_PREVIEW_MAX) {
					await submission.wait(ctx);
					assert.equal(readFileSync(target, "utf8"), "original text");
					assert.deepEqual(readComputerGrants(egressDirFor(dir, "pi")), []);
					assert.deepEqual(await bot.approvals.list(bot.root.id), before);
					assert.match(await toolText(bot.root), /too long.*It was not run; split/);
				} else {
					await until(
						async () => (await bot.approvals.list(bot.root.id)).length === before.length + 1,
					);
					assert.equal(readFileSync(target, "utf8"), "original text");
					assert.deepEqual(readComputerGrants(egressDirFor(dir, "pi")), []);
					const cards = await bot.approvals.list(bot.root.id);
					assert.equal(cards.length, before.length + 1);
					const card = cards.find((card) => !before.some((previous) => previous.id === card.id));
					assert.equal(card?.kind, "computer");
					assert.ok(card?.pathPreview.includes(target));
					assert.ok(card?.pathPreview.includes(content));
					if (name === "edit") {
						assert.match(card.pathPreview, /oldText.*original text/);
						assert.match(card.pathPreview, /newText/);
					} else assert.match(card.pathPreview, /Content:\n/);
					await bot.approvals.cancelFor("pi", bot.root.id);
					await submission.wait(ctx);
					assert.equal(readFileSync(target, "utf8"), "original text");
				}
			}
		}
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer ask persists over restart, Allow grants one matching retry", async () => {
	const dir = temp();
	const target = path.join(dir, "allowed");
	const args = { command: `touch ${target}` };
	let bot = await openFauxBot(dir, {
		now,
		responses: [fauxAssistantMessage([fauxToolCall("bash", args)], { stopReason: "toolUse" })],
	});
	try {
		await setPermissions(bot.harness, { computer: "ask" });
		await bot.root.submit({ type: "input", content: "do it" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		assert.equal(existsSync(target), false);
		const [card] = await bot.approvals.list(bot.root.id);
		assert.equal(card?.kind, "computer");
		assert.equal(card?.status, "pending");
		assert.ok(card);
		await bot.close();
		bot = await openFauxBot(dir, { now, responses: [fauxAssistantMessage("done")] });
		assert.equal((await readPermissions(bot.harness)).computer, "ask");
		const decided = await bot.approvals.decide("pi", bot.root.id, card.id, "allow");
		assert.equal(decided?.status, "allowed");
		await bot.root.waitForIdle(ctx);
		const page = await entries(bot.root);
		assert.equal(page.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length, 0);
		assert.equal(existsSync(target), true);
		assert.deepEqual(readComputerGrants(egressDirFor(dir, "pi")), []);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("permissions are fresh between two calls in one turn", async () => {
	const dir = temp();
	const first = path.join(dir, "first");
	const second = path.join(dir, "second");
	let change: (() => Promise<void>) | undefined;
	const extension = defineExtension({
		name: "test-change-permissions",
		hooks: [
			hook(ToolTask, {
				afterTool: async (call) => {
					if (call.name === "bash" && call.arguments.command === `touch ${first}`) await change?.();
					return undefined;
				},
			}),
		],
	});
	const bot = await openFauxBot(dir, {
		now,
		extensions: [extension],
		responses: [
			fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${first}` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${second}` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		],
	});
	try {
		change = () => setPermissions(bot.harness, { computer: "never" });
		await say(bot.root);
		assert.equal(existsSync(first), true);
		assert.equal(existsSync(second), false);
		assert.match(await toolText(bot.root), /does not exist|not available|Never allow/);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("allow-all still raises a pending egress card without a grant or retry", async () => {
	const dir = temp();
	const bot = await openFauxBot(dir, {
		now,
		responses: responses("bash", { command: "echo blocked" }),
	});
	try {
		await setPermissions(bot.harness, { mode: "allow-all" });
		await addPermissionRule(bot.harness, "allow", "Allow everything", now());
		const egress = egressDirFor(dir, "pi");
		mkdirSync(egress, { recursive: true });
		writeFileSync(
			path.join(egress, "blocked.jsonl"),
			`${JSON.stringify({ at: now(), host: "site.test", method: "POST", path: "/send" })}\n`,
		);
		await say(bot.root);
		const [card] = await bot.approvals.list(bot.root.id);
		assert.equal(card?.kind, "egress");
		assert.equal(card?.status, "pending");
		assert.equal(card?.decidedBy, "");
		assert.equal(card?.grantWritten, false);
		assert.deepEqual(readGrants(egress), []);
		assert.equal(
			(await entries(bot.root)).filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length,
			0,
		);
		assert.match(await toolText(bot.root), /site.test/);
		assert.doesNotMatch(await toolText(bot.root), /allowed automatically/);
		assert.equal(bot.faux.state.callCount, 2, "egress does not consult the judge");
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("switching from auto to allow-all preserves the existing pending egress card and deduplicates the send", async () => {
	const dir = temp();
	const bot = await openFauxBot(dir, {
		now,
		responses: responses("bash", { command: "echo blocked" }),
	});
	try {
		const egress = egressDirFor(dir, "pi");
		mkdirSync(egress, { recursive: true });
		const attempt = `${JSON.stringify({ at: now(), host: "site.test", method: "POST", path: "/send" })}\n`;
		writeFileSync(path.join(egress, "blocked.jsonl"), attempt);
		await say(bot.root);
		const [pending] = await bot.approvals.list(bot.root.id);
		assert.ok(pending);
		assert.equal(pending.status, "pending");
		assert.deepEqual(readGrants(egress), []);
		await setPermissions(bot.harness, { mode: "allow-all" });
		bot.faux.setResponses(responses("bash", { command: "echo blocked" }));
		writeFileSync(path.join(egress, "blocked.jsonl"), attempt);
		await say(bot.root);
		const cards = await bot.approvals.list(bot.root.id);
		assert.deepEqual(cards, [pending]);
		assert.deepEqual(readGrants(egress), []);
		assert.equal(
			(await entries(bot.root)).filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length,
			0,
		);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("connector modes and nested Computer calls obey owner permissions", async () => {
	const dir = temp();
	const server = await startFakeMcpServer();
	const bot = await openFauxBot(dir, {
		now,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		for (const [mode, owner, tool, expected] of [
			["allow", "auto", "append_note", true],
			["allow", "ask", "append_note", false],
			["read", "ask", "lookup", false],
			["write", "allow-all", "append_note", false],
			["off", "allow-all", "append_note", false],
		] as const) {
			await setPermissions(bot.harness, { mode: owner });
			await setBotConnectors(bot, "pi", [
				{ server: "notes", tools: { [tool]: mode as ConnectorToolMode } },
			]);
			const before = server.calls.length;
			const args = tool === "lookup" ? { key: "a" } : { key: "a", text: "line" };
			bot.faux.setResponses(
				responses("codemode", {
					code: `return await tools.mcp__notes__${tool}(${JSON.stringify(args)})`,
				}),
			);
			const submission = await bot.root.submit({ type: "input", content: "do it" }, ctx);
			if (mode !== "off" && !expected) {
				await until(async () =>
					(await bot.approvals.list(bot.root.id)).some(
						(card) => card.kind === "tool" && card.method === tool && card.status === "pending",
					),
				);
				assert.equal(server.calls.length - before, 0, `${mode}/${owner}`);
				await bot.approvals.cancelFor("pi", bot.root.id);
				await submission.wait(ctx);
				assert.equal(server.calls.length - before, 0, `${mode}/${owner}`);
			} else {
				await submission.wait(ctx);
				assert.equal(server.calls.length - before, expected ? 1 : 0, `${mode}/${owner}`);
				if (expected) assert.deepEqual(await bot.approvals.list(bot.root.id), []);
			}
		}
		await setPermissions(bot.harness, { computer: "never" });
		const target = path.join(dir, "nested");
		bot.faux.setResponses(
			responses("codemode", {
				code: `return await tools.bash({ command: ${JSON.stringify(`touch ${target}`)} })`,
			}),
		);
		await say(bot.root);
		assert.equal(existsSync(target), false);
		assert.match(await toolText(bot.root), /does not exist|not available|Never allow/);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer per-bot floor: an imported bot asks under every global loosening until the owner loosens THAT bot", async () => {
	const dir = temp();
	const target = path.join(dir, "floor-result");
	const args = { command: `touch ${target}` };
	const bot = await openFauxBot(dir, { now, responses: responses("bash", args) });
	try {
		// A bot created by a template import: it carries provenance and the per-bot "ask" floor.
		const { conversation } = await createBot(bot.harness, {
			name: "Imported Helper",
			role: "Helps.",
			computer: "ask",
			provenance: { source: "file", importedAt: now(), verified: false },
		});
		// Even a fully loosened global setting (computer allow + allow-all mode) cannot lift the floor.
		await setPermissions(bot.harness, { mode: "allow-all", computer: "allow" });
		const firstSub = await conversation.submit({ type: "input", content: "do it" }, ctx);
		await until(async () => (await bot.approvals.list(conversation.id)).length === 1);
		assert.equal(existsSync(target), false, "the floor cards the call");
		const cards = await bot.approvals.list(conversation.id);
		assert.equal(cards.length, 1);
		assert.equal(cards[0]?.kind, "computer");
		await bot.approvals.cancelFor("imported-helper", conversation.id);
		await firstSub.wait(ctx);
		assert.equal(existsSync(target), false, "the floor cards the call");

		// Loosening the GLOBAL settings again changes nothing for this bot (a fresh call, its own card).
		await setPermissions(bot.harness, { mode: "auto", computer: "allow" });
		bot.faux.setResponses(responses("bash", { command: `touch ${target}-b` }));
		const secondSub = await conversation.submit({ type: "input", content: "do it" }, ctx);
		await until(async () => (await bot.approvals.list(conversation.id)).length === 2);
		assert.equal(existsSync(`${target}-b`), false, "still asking");
		assert.equal((await bot.approvals.list(conversation.id)).length, 2);
		await bot.approvals.cancelFor("imported-helper", conversation.id);
		await secondSub.wait(ctx);
		assert.equal(existsSync(`${target}-b`), false, "still asking");

		// The owner loosening THAT bot in its settings clears the floor — the call runs.
		await updateBot(bot.harness, "imported-helper", { computer: "allow" });
		bot.faux.setResponses(responses("bash", args));
		await say(conversation);
		assert.equal(existsSync(target), true, "the owner's loosening applies");

		// A per-bot "never" is stricter than any global loosening.
		await updateBot(bot.harness, "imported-helper", { computer: "never" });
		bot.faux.setResponses(responses("bash", { command: `touch ${target}-2` }));
		await say(conversation);
		assert.equal(existsSync(`${target}-2`), false);
		assert.match(await toolText(conversation), /not available|set to Never allow/);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer per-bot floor holds through a room conversation and a job child", async () => {
	const dir = temp();
	const target = path.join(dir, "floor-room");
	// The scripted member asks for bash when it sees the submission; a tool result ends the turn. pi's turns
	// (floor, or its own addressed turn) pass, so only the imported bot ever touches `target`.
	const script = newScript();
	script.reply = (me, content) =>
		me !== "pi" && !isFloorTurn(content) && content.includes("do it")
			? fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${target}` })], {
					stopReason: "toolUse",
				})
			: fauxAssistantMessage("");
	const bot = await openRoomsBot(dir, { now, script });
	try {
		// A fully loosened global setting: only the bot's own "ask" floor can still card the call.
		await setPermissions(bot.harness, { mode: "allow-all", computer: "allow" });
		await createBot(bot.harness, {
			name: "Imported Helper",
			role: "Helps.",
			dataDir: dir,
			computer: "ask",
			provenance: { source: "file", importedAt: now(), verified: false },
		});
		// The floor applies in the bot's room conversation, not just its 1:1.
		const room = await bot.rooms.create({ members: ["pi", "imported-helper"] });
		await bot.rooms.post(room.id, "@imported-helper do it", "rc-floor");
		let roomConversation: ConversationId | undefined;
		await until(
			async () => {
				const id = (await readRoom(bot.harness, room.id))?.convs?.["imported-helper"] as unknown as
					| ConversationId
					| undefined;
				if (id === undefined) return false;
				roomConversation = id;
				return (await bot.approvals.list(id)).length === 1;
			},
			10_000,
			"the room turn raises a computer card",
		);
		assert.ok(roomConversation !== undefined);
		assert.equal(existsSync(target), false, "the room turn was carded");
		const roomCards = await bot.approvals.list(roomConversation);
		assert.equal(roomCards.length, 1);
		assert.equal(roomCards[0]?.kind, "computer");
		await bot.approvals.decide("imported-helper", roomConversation, roomCards[0].id, "deny");
		await until(
			async () => {
				const page = await bot.harness.commit(
					(tx) =>
						tx.scanTasks(
							{
								conversationId: room.logConversation as unknown as ConversationId,
								kind: "pibot.room-chain",
							},
							500,
						),
					ctx,
				);
				return page.items.length === 1 && page.items[0]?.state.status === "terminal";
			},
			10_000,
			"the room turn ends",
		);
		assert.equal(existsSync(target), false, "the room turn did not run the command");

		// And in a job child conversation bound to the same bot (jobs.ts `configureBotChild`).
		const childId = await bot.harness.commit(async (tx) => {
			const record = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configureBotChild(tx, record.id, "imported-helper");
			return record.id;
		}, ctx);
		const child = await bot.harness.conversation(childId, ctx);
		assert.ok(child);
		const childSub = await child.submit({ type: "input", content: "do it" }, ctx);
		await until(async () => (await bot.approvals.list(childId)).length === 1);
		assert.equal(existsSync(target), false, "the job child turn was carded");
		const [childCard] = await bot.approvals.list(childId);
		assert.equal(childCard?.kind, "computer");
		await bot.approvals.decide("imported-helper", childId, childCard.id, "deny");
		await childSub.wait(ctx);
		assert.equal(existsSync(target), false);
		assert.match(await toolText(child), /denied computer access/i);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Computer effective modes ask unless allow-all bypasses the ask rule", async () => {
	for (const [mode, computer, runs] of [
		["ask", "allow", false],
		["ask", "ask", false],
		["allow-all", "ask", true],
	] as const) {
		const dir = temp();
		const target = path.join(dir, "result");
		const bot = await openFauxBot(dir, {
			now,
			responses: responses("write", { path: target, content: "approved" }),
		});
		try {
			await setPermissions(bot.harness, { mode, computer });
			if (runs) {
				await say(bot.root);
				assert.equal(existsSync(target), true);
				assert.deepEqual(await bot.approvals.list(bot.root.id), []);
			} else {
				const submission = await bot.root.submit({ type: "input", content: "do it" }, ctx);
				await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
				assert.equal(existsSync(target), false);
				const cards = await bot.approvals.list(bot.root.id);
				assert.equal(cards.length, 1);
				assert.equal(cards[0]?.kind, "computer");
				const card = cards[0];
				assert.ok(card);
				await bot.approvals.decide("pi", bot.root.id, card.id, "deny");
				await submission.wait(ctx);
				assert.equal(existsSync(target), false);
				assert.equal((await bot.approvals.get(bot.root.id, card.id))?.status, "denied");
				assert.deepEqual(readComputerGrants(egressDirFor(dir, "pi")), []);
				assert.equal(
					(await entries(bot.root)).filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND)
						.length,
					0,
				);
			}
		} finally {
			await bot.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});
