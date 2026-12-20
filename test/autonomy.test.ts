// The Autonomy dial (docs/autonomy-design.md): the pure rules, and the real gate agreeing with the preview at every stop.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import { createBot } from "../src/core/bots.ts";
import {
	addPermissionRule,
	readPermissions,
	setPermissions,
} from "../src/core/permissions-store.ts";
import type { ApprovalMode, BotInfo, ComputerRule, PermissionsInfo } from "../web/src/api.ts";
import { previewLists, readStop, type Stop, savedLine, savePatch } from "../web/src/autonomy.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const now = () => 1_800_000_000_000;
const perms = (
	mode: ApprovalMode,
	computer: ComputerRule,
	more: Partial<PermissionsInfo> = {},
) => ({
	mode,
	computer,
	askRules: [],
	allowRules: [],
	...more,
});
const bot = (more: Partial<BotInfo> = {}): BotInfo =>
	({
		slug: "pi",
		name: "Pi",
		sandboxed: true,
		computer: "allow",
		connectors: [],
		...more,
	}) as BotInfo;

test("a stored pair reads onto the dial: all nine combinations", () => {
	const expected: Record<string, Stop | "custom"> = {
		"ask/allow": 1,
		"ask/ask": 1,
		"ask/never": "custom",
		"auto/allow": 3,
		"auto/ask": 2,
		"auto/never": "custom",
		"allow-all/allow": 3,
		"allow-all/ask": 3,
		"allow-all/never": "custom",
	};
	for (const mode of ["ask", "auto", "allow-all"] as const)
		for (const computer of ["allow", "ask", "never"] as const)
			assert.equal(
				readStop({ mode, computer }),
				expected[`${mode}/${computer}`],
				`${mode}/${computer}`,
			);
});

test("saving a stop writes only mode and computer, never allow-all, and stop 1 leaves computer alone", () => {
	assert.deepEqual(savePatch(1), { mode: "ask" });
	assert.deepEqual(savePatch(1, "allow"), { mode: "ask" });
	assert.deepEqual(savePatch(1, "never"), { mode: "ask", computer: "ask" });
	assert.deepEqual(savePatch(2), { mode: "auto", computer: "ask" });
	assert.deepEqual(savePatch(3), { mode: "auto", computer: "allow" });
});

test("preview: commands run only at stop 3, ask at stops 1 and 2, and Never turns them off", () => {
	const at = (stop: Stop, computer: ComputerRule = "allow") =>
		previewLists(perms("auto", computer), [bot()], stop);
	assert.deepEqual(at(1).asksFirst, ["Commands and file changes"]);
	assert.deepEqual(at(2).asksFirst, ["Commands and file changes"]);
	assert.deepEqual(at(3).runsOnItsOwn, ["Commands and file changes"]);
	// From a stored Never every stop turns commands back on, so stop 1 asks.
	assert.deepEqual(previewLists(perms("auto", "never"), [bot()], 1).asksFirst, [
		"Commands and file changes",
	]);
	assert.deepEqual(previewLists(perms("auto", "never"), [bot()], 3).runsOnItsOwn, [
		"Commands and file changes",
	]);
});

test("preview: Allow rules, Always ask rules, sandbox off and polls print only where the code makes them true", () => {
	const rule = { id: "r", text: "x", createdAt: 1 };
	const allow = perms("auto", "allow", { allowRules: [rule] });
	assert.ok(
		previewLists(allow, [bot()], 1).caveats.some((line) => /Allow without asking/.test(line)),
	);
	assert.ok(
		previewLists(allow, [bot()], 2).caveats.some((line) => /Allow without asking/.test(line)),
	);
	assert.ok(
		!previewLists(allow, [bot()], 3).caveats.some((line) => /Allow without asking/.test(line)),
	);
	const ask = perms("auto", "allow", { askRules: [rule] });
	assert.ok(previewLists(ask, [bot()], 3).caveats.some((line) => /Always ask rules/.test(line)));
	const open = previewLists(perms("auto", "allow"), [bot({ sandboxed: false })], 3);
	assert.ok(open.caveats.some((line) => /directly on this computer/.test(line)));
	assert.ok(!open.alwaysAsks.includes("Sending data to a website"));
	assert.ok(
		previewLists(perms("auto", "allow"), [bot()], 1).caveats.some((line) =>
			/check for updates/.test(line),
		),
	);
	assert.ok(
		!previewLists(perms("auto", "allow"), [bot()], 2).caveats.some((line) =>
			/check for updates/.test(line),
		),
	);
});

test("preview groups app actions by app across bots and separates the levels", () => {
	const apps = (slug: string): BotInfo =>
		bot({
			slug,
			connectors: [
				{
					server: "app-todoist",
					tools: {
						list_tasks: "read",
						add_task: "allow",
						drop_task: "write",
						edit: "review",
						gone: "off",
					},
				},
			],
		} as unknown as Partial<BotInfo>);
	const p = previewLists(perms("auto", "allow"), [apps("a"), apps("b")], 3);
	assert.ok(p.runsOnItsOwn.includes("Todoist: 2 actions · 2 bots"));
	assert.ok(p.alwaysAsks.includes("Todoist: 1 action · 2 bots (needs approval)"));
	assert.ok(
		p.asksFirst.some((line) => line.startsWith("Todoist: 1 action · 2 bots (Auto-review, unless")),
	);
	assert.ok(p.turnedOff.includes("Todoist: 1 action · 2 bots"));
	const one = previewLists(perms("ask", "allow"), [apps("a")], 1);
	assert.ok(one.asksFirst.includes("Todoist: 2 actions · 1 bot (always allowed)"));
});

test("the saved line counts what asks first", () => {
	const p = previewLists(perms("auto", "ask"), [bot()], 2);
	assert.equal(
		savedLine(2, p),
		`Saved: Ask before changes. ${p.asksFirst.length + p.alwaysAsks.length} things ask you first.`,
	);
});

const temp = () => mkdtempSync(path.join(os.tmpdir(), "autonomy-"));
const say = async (conversation: Conversation) =>
	(await conversation.submit({ type: "input", content: "do it" }, ctx)).wait(ctx);
const waitForCard = async (
	list: () => Promise<readonly { status: string }[]>,
	timeoutMs = 5_000,
) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if ((await list()).some((c) => c.status === "pending")) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("timed out waiting for pending approval card");
};

for (const tool of ["bash", "write"] as const)
	for (const stop of [1, 2, 3] as const)
		test(`gate: ${tool} at stop ${stop} runs or asks exactly as the preview says`, async () => {
			const dir = temp();
			const target = path.join(dir, "result");
			const args: Record<string, string> =
				tool === "write" ? { path: target, content: "x" } : { command: `touch ${target}` };
			const bot1 = await openFauxBot(dir, {
				now,
				responses: [
					fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				],
			});
			try {
				await setPermissions(bot1.harness, savePatch(stop));
				const saved = (await readPermissions(bot1.harness)) as PermissionsInfo;
				const preview = previewLists(saved, [bot()], stop);
				const runs = preview.runsOnItsOwn.includes("Commands and file changes");
				if (runs) {
					await say(bot1.root);
				} else {
					const sub = await bot1.root.submit({ type: "input", content: "do it" }, ctx);
					await waitForCard(() => bot1.approvals.list(bot1.root.id));
					assert.equal(existsSync(target), false, `file at stop ${stop}`);
					await bot1.approvals.cancelFor("pi", bot1.root.id);
					await sub.wait(ctx);
				}
				const cards = await bot1.approvals.list(bot1.root.id);
				assert.equal(cards.length, runs ? 0 : 1, `cards at stop ${stop}`);
				if (tool === "write") assert.equal(existsSync(target), runs, `file at stop ${stop}`);
			} finally {
				await bot1.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

for (const stop of [1, 2] as const)
	test(`gate: an Allow without asking rule lets a write run with no card at stop ${stop}, as the caveat says`, async () => {
		const dir = temp();
		const target = path.join(dir, "result");
		const bot1 = await openFauxBot(dir, {
			now,
			responses: [
				fauxAssistantMessage([fauxToolCall("write", { path: target, content: "x" })], {
					stopReason: "toolUse",
				}),
				(context) => {
					const system = JSON.stringify(context.messages.find((m) => m.role === "system"));
					const label = system.match(/allow-[0-9a-f]{8}/)?.[0];
					assert.ok(label, "the judge prompt names the allow rule");
					return fauxAssistantMessage(JSON.stringify({ ask: null, allow: label }));
				},
				fauxAssistantMessage("done"),
			],
		});
		try {
			await setPermissions(bot1.harness, savePatch(stop));
			await addPermissionRule(bot1.harness, "allow", "Writing the result file is fine", now());
			await say(bot1.root);
			const saved = (await readPermissions(bot1.harness)) as PermissionsInfo;
			assert.ok(
				previewLists(saved, [bot()], stop).caveats.some((line) =>
					/Allow without asking/.test(line),
				),
			);
			assert.equal((await bot1.approvals.list(bot1.root.id)).length, 0);
			assert.equal(existsSync(target), true);
		} finally {
			await bot1.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

test("saving a stop keeps rules, and stop 1 keeps a stored Computer rule; the doc survives a restart", async () => {
	const dir = temp();
	let bot1 = await openFauxBot(dir, { now });
	try {
		await setPermissions(bot1.harness, { computer: "ask" });
		await addPermissionRule(bot1.harness, "ask", "Purchases", now());
		await setPermissions(bot1.harness, savePatch(1));
		const before = await readPermissions(bot1.harness);
		assert.equal(before.computer, "ask");
		assert.equal(before.askRules.length, 1);
		await setPermissions(bot1.harness, savePatch(3));
		await bot1.close();
		bot1 = await openFauxBot(dir, { now });
		const after = await readPermissions(bot1.harness);
		assert.deepEqual([after.mode, after.computer, after.askRules.length], ["auto", "allow", 1]);
		assert.equal(readStop(after), 3);
	} finally {
		await bot1.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("preview: routine pre-approval caveat at every stop; Always ask rules are not under the lock; nothing before bots load", () => {
	const rule = { id: "r", text: "x", createdAt: 1 };
	for (const stop of [1, 2, 3] as const) {
		const lists = previewLists(perms("auto", "allow", { askRules: [rule] }), [bot()], stop);
		assert.ok(
			lists.caveats.some((line) => /pre-approved/.test(line)),
			`stop ${stop}`,
		);
		assert.ok(!lists.alwaysAsks.some((line) => /Always ask rules/.test(line)));
	}
	assert.ok(
		!previewLists(perms("auto", "allow"), [], 3).alwaysAsks.includes("Sending data to a website"),
	);
	assert.deepEqual(readStop(perms("auto", "never")), "custom");
});

for (const stop of [1, 2, 3] as const)
	for (const own of ["ask", "never"] as const)
		test(`gate: a bot set to ${own} at stop ${stop} matches its preview line`, async () => {
			const dir = temp();
			const target = path.join(dir, "result");
			const bot1 = await openFauxBot(dir, {
				now,
				responses: [
					fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${target}` })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("done"),
				],
			});
			try {
				const { conversation } = await createBot(bot1.harness, {
					name: "Helper",
					role: "Helps.",
					computer: own,
					provenance: { source: "file", importedAt: now(), verified: false },
				});
				await setPermissions(bot1.harness, savePatch(stop));
				if (own === "never") {
					await say(conversation);
				} else {
					const sub = await conversation.submit({ type: "input", content: "do it" }, ctx);
					await waitForCard(() => bot1.approvals.list(conversation.id));
					assert.equal(existsSync(target), false);
					await bot1.approvals.cancelFor("helper", conversation.id);
					await sub.wait(ctx);
				}
				const saved = (await readPermissions(bot1.harness)) as PermissionsInfo;
				const lists = previewLists(saved, [bot({ name: "Helper", computer: own })], stop);
				const general = "Commands and file changes";
				const cards = await bot1.approvals.list(conversation.id);
				// With this one bot held back by its own rule, the general line carries it.
				if (own === "never") assert.ok(lists.turnedOff.includes(general));
				else {
					assert.ok(lists.asksFirst.includes(general));
					assert.equal(cards.length, 1);
				}
				assert.ok(!lists.runsOnItsOwn.includes(general));
				assert.equal(existsSync(target), false);
			} finally {
				await bot1.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});

test("preview: when every bot is held back by its own rule the general line does not say commands run", () => {
	const never = [bot({ computer: "never" })];
	const at3 = previewLists(perms("auto", "allow"), never, 3);
	assert.deepEqual(at3.turnedOff, ["Commands and file changes"]);
	assert.ok(!at3.runsOnItsOwn.includes("Commands and file changes"));
	const floor = previewLists(perms("auto", "allow"), [bot({ computer: "ask" })], 3);
	assert.deepEqual(floor.asksFirst, ["Commands and file changes"]);
	const mixed = previewLists(
		perms("auto", "allow"),
		[bot(), bot({ name: "Two", computer: "never" })],
		3,
	);
	assert.deepEqual(mixed.runsOnItsOwn, ["Commands and file changes"]);
	assert.deepEqual(mixed.turnedOff, ["Commands and file changes for Two"]);
});

test("preview: bots mixing Never and Ask-every-time, none allowed, do not leave the general line under Does on its own", () => {
	const lists = previewLists(
		perms("auto", "allow"),
		[bot({ computer: "never" }), bot({ name: "Two", computer: "ask" })],
		3,
	);
	assert.deepEqual(lists.runsOnItsOwn, []);
	assert.ok(lists.asksFirst.includes("Commands and file changes"));
	assert.ok(lists.turnedOff.includes("Commands and file changes for Pi"));
	assert.ok(lists.asksFirst.includes("Commands and file changes for Two (set to Ask every time)"));
});
