// P1-3 propose_bot v1 (src/core/bot-designer.ts, approvals.ts "bot" branch): the tool only raises a card; the bot is made
// once, when the user allows; every caller that is not the lead bot answering a typed user message is refused.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, ConversationId, JsonObject } from "@earendil-works/pi-durable";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { ApprovalDoc, addApproval } from "../src/core/approval-store.ts";
import {
	APPROVAL_RETRY_ENTRY_KIND,
	approvalRetryText,
	botProposalHash,
} from "../src/core/approvals.ts";
import { BotProposalDoc } from "../src/core/bot-designer.ts";
import {
	BotNameTakenError,
	botBySlug,
	createBot,
	ensureRoomConversation,
	listBots,
	MAX_BOTS,
	setPrimaryBot,
	updateBot,
} from "../src/core/bots.ts";
import type { NotifyEvent } from "../src/core/notify-policy.ts";
import { openNotifyStore } from "../src/core/notify-store.ts";
import { listRoutines, RoutineRunDoc } from "../src/core/routine-store.ts";
import { listBotSkills } from "../src/core/skills.ts";
import { ASK_ENTRY_KIND, ASK_NOTE_ENTRY_KIND } from "../src/core/team.ts";
import { messageText } from "../src/core/text.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { egressDirFor } from "../src/sandbox/egress.ts";
import { decideApprovalApi } from "../src/web/approvals-api.ts";
import { HttpError } from "../src/web/http.ts";
import { FakeTimers } from "./helpers/fake-timers.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

const NAME = "Support Triage";
const ROLE = "Every morning sort the support inbox by urgency.\nFlag anything about refunds.";

async function withBot(run: (bot: Bot, dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-designer-"));
	const bot = await openFauxBot(dir);
	try {
		await run(bot, dir);
	} finally {
		await bot.close().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
}

const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** One reply policy for every conversation: tool results end a turn; "propose" proposes; other rules by last text. */
function route(
	bot: Bot,
	rules: [RegExp, () => AssistantMessage][] = [],
	args: JsonObject = { name: NAME, role: ROLE },
) {
	const step: FauxResponseStep = async (context) => {
		const last = context.messages.at(-1);
		const text = messageText(last);
		if (last?.role === "toolResult") return fauxAssistantMessage(`got: ${text}`);
		for (const [pattern, reply] of rules) if (pattern.test(text)) return reply();
		if (/propose/.test(text)) return call("propose_bot", args);
		return fauxAssistantMessage("ok");
	};
	bot.faux.setResponses(Array.from({ length: 80 }, () => step));
}

let counter = 0;
const run = async (conversation: Conversation, content: string, entry?: { kind: string }) =>
	(
		await conversation.submit(
			{ type: "input", content, requestId: `designer:${++counter}`, ...(entry ? { entry } : {}) },
			ctx,
		)
	).wait(ctx);

async function toolResults(conversation: Conversation) {
	const page = await conversation.commit(
		(tx) => tx.scanEntries({ conversationId: conversation.id }, 500, undefined),
		ctx,
	);
	return [...page.items]
		.reverse()
		.filter((entry) => ToolResultEntry.is(entry))
		.map((entry) => {
			const message = entry.model?.[0];
			return {
				text: messageText(message),
				isError: message?.role === "toolResult" && message.isError,
			};
		});
}

const botCards = async (bot: Pick<Bot, "approvals">, id: ConversationId) =>
	(await bot.approvals.list(id)).filter((card) => card.kind === "bot");

/** Propose as the lead bot in its own chat and return the pending card. */
async function propose(bot: Bot) {
	route(bot);
	assert.equal((await run(bot.initialPrimary.conversation, "propose")).status, "done");
	const [card] = await botCards(bot, bot.initialPrimary.conversation.id);
	assert.ok(card);
	return card;
}

const decide = (
	bot: Pick<Bot, "approvals" | "initialPrimary">,
	id: string,
	decision: "allow" | "deny" = "allow",
) => bot.approvals.decide("pi", bot.initialPrimary.conversation.id, id, decision);

/** Everything asserted of a refused call: a model-visible error, and no card anywhere. */
async function assertRefused(bot: Bot, conversation: Conversation, pattern: RegExp) {
	const results = await toolResults(conversation);
	assert.ok(
		results.some((r) => r.isError && pattern.test(r.text)),
		`expected a refusal matching ${pattern}, got ${JSON.stringify(results)}`,
	);
	assert.deepEqual(await botCards(bot, conversation.id), []);
}

test("the lead bot in its own chat proposes: one card and the doc; a second propose while it waits is rejected", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		const rootId = bot.initialPrimary.conversation.id;
		assert.equal(card.status, "pending");
		assert.equal(card.host, "new-bot");
		assert.equal(card.method, NAME);
		assert.equal(card.expiresAt, 0, "never expires in the 1:1 chat");
		const doc = await bot.harness.snapshot(BotProposalDoc, rootId, card.id, ctx);
		assert.deepEqual(
			{ name: doc?.name, role: doc?.role, createdSlug: doc?.createdSlug },
			{ name: NAME, role: ROLE, createdSlug: "" },
		);
		assert.equal(card.argsHash, botProposalHash(NAME, ROLE));
		assert.equal((await listBots(bot.harness)).length, 1, "nothing is made yet");

		await run(bot.initialPrimary.conversation, "propose again");
		assert.equal((await botCards(bot, rootId)).length, 1);
		assert.ok(
			(await toolResults(bot.initialPrimary.conversation)).some(
				(r) => r.isError && /already waiting/.test(r.text),
			),
		);
	});
});

test("refused: a non-primary bot", async () => {
	await withBot(async (bot) => {
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		assert.equal(
			(await scout.agent(ctx)).tools.some((tool) => tool.name === "propose_bot"),
			false,
			"non-primary bot is not offered propose_bot",
		);
		route(bot);
		await run(scout, "propose");
		await assertRefused(bot, scout, /not available|only your lead bot/);
		assert.deepEqual(await botCards(bot, bot.initialPrimary.conversation.id), []);
	});
});

test("refused: a room conversation of the lead bot", async () => {
	await withBot(async (bot) => {
		const roomConversation = await bot.harness.commit(
			(tx) => ensureRoomConversation(tx, "pi", "r1"),
			ctx,
		);
		assert.ok(roomConversation);
		const conversation = await bot.harness.conversation(roomConversation, ctx);
		assert.ok(conversation);
		assert.equal(
			(await conversation.agent(ctx)).tools.some((tool) => tool.name === "propose_bot"),
			false,
			"room conversation is not offered propose_bot",
		);
		route(bot);
		await run(conversation, "propose");
		await assertRefused(bot, conversation, /not available|own chat/);
	});
});

test("refused: a job child of the lead bot", async () => {
	await withBot(async (bot) => {
		const rootId = bot.initialPrimary.conversation.id;
		route(bot, [
			[
				/^start job$/,
				() => call("job", { action: "start", title: "Plan", input: "propose a bot" }),
			],
		]);
		await run(bot.initialPrimary.conversation, "start job");
		await until(async () => (await bot.jobs.ops.list(rootId)).some((j) => j.status !== "running"));
		const [job] = await bot.jobs.ops.list(rootId);
		assert.ok(job?.conversation);
		const child = await bot.harness.conversation(job.conversation as ConversationId, ctx);
		assert.ok(child);
		const results = await toolResults(child);
		assert.ok(
			results.some((r) => r.isError && /not available|background job|own chat/.test(r.text)),
			JSON.stringify(results),
		);
		assert.deepEqual(await botCards(bot, rootId), []);
		assert.deepEqual(await botCards(bot, child.id), []);
	});
});

test("refused: a routine run in the lead bot's 1:1 chat", async () => {
	await withBot(async (bot) => {
		const root = bot.initialPrimary.conversation;
		route(bot);
		const settled = await bot.harness.commit(async (tx) => {
			const id = await root.admit(tx, {
				type: "input",
				content: "propose",
				requestId: "designer:routine",
			});
			(await tx.doc(RoutineRunDoc, root.id)).submissions.push(Number(id));
			return id;
		}, ctx);
		await (await bot.harness.submission(settled, ctx))?.wait(ctx);
		await assertRefused(bot, root, /automatic routine run/);
	});
});

test("refused: an ask_bot turn from a teammate into the lead bot's 1:1 chat", async () => {
	await withBot(async (bot) => {
		const { conversation: scout } = await createBot(bot.harness, { slug: "scout", role: "Scout." });
		route(bot, [
			[/^go$/, () => call("ask_bot", { bot: "pi", question: "propose a bot", wait: true })],
		]);
		await run(scout, "go");
		const root = bot.initialPrimary.conversation;
		const asks = (await root.entries({}, 100, undefined, ctx)).items.filter(
			(e) => e.kind === ASK_ENTRY_KIND,
		);
		assert.equal(asks.length, 1, "the teammate's ask reached the lead bot's own chat");
		await assertRefused(bot, root, /teammate messages and job wakes/);
	});
});

test("refused: a job-wake turn in the lead bot's 1:1 chat", async () => {
	await withBot(async (bot) => {
		route(bot);
		await run(bot.initialPrimary.conversation, "propose", { kind: "pibot.job-wake" });
		await assertRefused(bot, bot.initialPrimary.conversation, /teammate messages and job wakes/);
	});
});

test("Allow makes the bot: no websites, Computer asks, its role is the card text, nothing else; no egress grant is written", async () => {
	await withBot(async (bot, dir) => {
		const card = await propose(bot);
		const rootId = bot.initialPrimary.conversation.id;
		const after = await decide(bot, card.id);
		assert.equal(after?.status, "allowed");
		assert.equal(after?.grantWritten, true);
		const made = await botBySlug(bot.harness, "support-triage");
		assert.ok(made);
		assert.equal(made.name, NAME);
		assert.equal(made.role, ROLE);
		assert.deepEqual(made.allowHosts, []);
		assert.equal(made.computer, "ask");
		assert.equal(made.connectors, undefined);
		assert.deepEqual(await listRoutines(bot.harness, made.conversationId), []);
		assert.deepEqual(listBotSkills(dir, "support-triage", "/nonexistent-pi-bot-bundled"), []);
		const doc = await bot.harness.snapshot(BotProposalDoc, rootId, card.id, ctx);
		assert.equal(doc?.createdSlug, "support-triage");
		// "new-bot" is not a host: no grant file for any bot holds it.
		for (const slug of ["pi", "support-triage"]) {
			const egress = egressDirFor(dir, slug);
			if (!existsSync(egress)) continue;
			for (const file of readdirSync(egress))
				assert.doesNotMatch(
					readFileSync(path.join(egress, file), "utf8"),
					/new-bot|support-triage/,
				);
		}
		assert.match(
			approvalRetryText(card),
			/allowed making bot Support Triage; it is in the sidebar/,
		);
		assert.match(
			approvalRetryText(card),
			/tell it the first task; there they can save the process as a skill and set up a routine/,
		);
	});
});

test("Deny makes nothing", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		assert.equal((await decide(bot, card.id, "deny"))?.status, "denied");
		assert.equal((await listBots(bot.harness)).length, 1);
		const doc = await bot.harness.snapshot(
			BotProposalDoc,
			bot.initialPrimary.conversation.id,
			card.id,
			ctx,
		);
		assert.equal(doc?.createdSlug, "");
	});
});

test("a user message while the card waits cancels it, and a late Allow makes nothing", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		const rootId = bot.initialPrimary.conversation.id;
		const submission = await bot.approvals.submitUserMessage(bot.initialPrimary.conversation, {
			type: "input",
			content: "actually, call it something else",
			requestId: "designer:reply",
		});
		await submission.wait(ctx);
		assert.equal((await bot.approvals.get(rootId, card.id))?.status, "cancelled");
		assert.equal((await decide(bot, card.id))?.status, "cancelled");
		assert.equal((await listBots(bot.harness)).length, 1);
	});
});

test("replaying Allow makes one bot; two Allows at once make one bot and both answer", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		const [first, second] = await Promise.all([decide(bot, card.id), decide(bot, card.id)]);
		assert.equal(first?.status, "allowed");
		assert.equal(second?.status, "allowed");
		assert.equal((await decide(bot, card.id))?.status, "allowed");
		assert.equal((await listBots(bot.harness)).length, 2);
	});
	await withBot(async (bot) => {
		const card = await propose(bot);
		const body = { conversation: Number(bot.initialPrimary.conversation.id), decision: "allow" };
		const answers = await Promise.all([
			decideApprovalApi(bot, "pi", card.id, body),
			decideApprovalApi(bot, "pi", card.id, body),
		]);
		assert.deepEqual(
			answers.map((a) => a.status),
			[200, 200],
		);
		assert.equal((await listBots(bot.harness)).length, 2);
		const dto = answers[0]?.json as { botProposal?: { name: string; role: string } };
		assert.deepEqual(dto.botProposal, { name: NAME, role: ROLE });
	});
});

test("crash between making the bot and the flag: a replay makes nothing new and sets the flag", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		const rootId = bot.initialPrimary.conversation.id;
		await decide(bot, card.id);
		await bot.harness.commit(async (tx) => {
			(await tx.doc(ApprovalDoc, rootId, card.id, card.id)).grantWritten = false;
		}, ctx);
		const after = await decide(bot, card.id);
		assert.equal(after?.grantWritten, true);
		assert.equal((await listBots(bot.harness)).length, 2);
		assert.equal((await bot.approvals.get(rootId, card.id))?.grantWritten, true);
	});
});

test("a restart between propose and Allow: Allow still makes the bot", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-designer-"));
	try {
		const first = await openFauxBot(dir);
		const card = await propose(first);
		await first.close();
		const second = await openFauxBot(dir);
		try {
			route(second);
			assert.equal((await decide(second, card.id))?.status, "allowed");
			assert.equal((await botBySlug(second.harness, "support-triage"))?.role, ROLE);
		} finally {
			await second.close().catch(() => {});
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function crashAfterBotApprovalCommit(dir: string, point: "created" | "marked") {
	const crash = spawnSync(
		process.execPath,
		[new URL("./helpers/bot-approval-crash-child.ts", import.meta.url).pathname, dir, point],
		{ encoding: "utf8", timeout: 15000 },
	);
	assert.equal(crash.signal, "SIGKILL", crash.stderr || String(crash.error ?? crash.status));
}

for (const point of ["marked", "created", "legacy"] as const)
	test(
		point === "marked"
			? "a crash at grantWritten preserves the atomically admitted confirmation"
			: point === "created"
				? "reopening after bot creation but before grantWritten repairs the confirmation exactly once"
				: "reopening repairs a marked legacy bot approval whose confirmation is missing",
		async () => {
			const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-designer-crash-"));
			try {
				crashAfterBotApprovalCommit(dir, point === "marked" ? "marked" : "created");

				let requestId: string;
				let submissionId: number;
				const bot = await openFauxBot(dir, {
					beforeResume: async (opening) => {
						const [card] = await botCards(opening, opening.root.id);
						assert.equal(card?.status, "allowed");
						assert.equal(card.grantWritten, point === "marked");
						assert.ok(await botBySlug(opening.harness, "report-helper"));
						if (point === "legacy") {
							await opening.root.commit(async (tx) => {
								(await tx.doc(ApprovalDoc, opening.root.id, card.id, card.id)).grantWritten = true;
							}, ctx);
						}
						const stored = await opening.root.commit(
							(tx) => tx.submissionByRequest(opening.root.id, `approve:${card.id}`),
							ctx,
						);
						if (point === "marked")
							assert.ok(stored, "the marker committed together with the confirmation");
						else assert.equal(stored, undefined);
					},
				});
				try {
					const [card] = await botCards(bot, bot.root.id);
					assert.equal(card?.status, "allowed");
					assert.ok(await botBySlug(bot.harness, "report-helper"));
					assert.equal((await listBots(bot.harness)).length, 2);
					requestId = `approve:${card.id}`;
					const admitted = await bot.root.commit(
						(tx) => tx.submissionByRequest(bot.root.id, requestId),
						ctx,
					);
					assert.ok(admitted, "startup must admit the missing confirmation without another Allow");
					assert.equal(card.grantWritten, true);
					submissionId = Number(admitted.id);
				} finally {
					await bot.close();
				}

				const reopened = await openFauxBot(dir);
				try {
					await reopened.root.waitForIdle(ctx);
					const retry = await reopened.root.commit(
						(tx) => tx.submissionByRequest(reopened.root.id, requestId),
						ctx,
					);
					assert.equal(Number(retry?.id), submissionId);
					const { items } = await reopened.root.entries({}, 100, undefined, ctx);
					assert.equal(items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length, 1);
					assert.equal((await listBots(reopened.harness)).length, 2);
				} finally {
					await reopened.close();
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

test("a stored confirmation finishing during startup notifies the owner", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-designer-crash-"));
	try {
		const first = await openFauxBot(dir);
		try {
			const { bot, conversation } = await createBot(first.harness, {
				slug: "worker",
				role: "Run background requests.",
			});
			// Startup scans this older bot's approval history after visiting the primary bot.
			await first.harness.commit(async (tx) => {
				for (let i = 0; i < 500; i++) {
					const { approval: card } = await addApproval(tx, conversation.id, {
						bot: bot.slug,
						origin: "chat",
						kind: "egress",
						host: "example.com",
						method: "POST",
						pathPreview: "/requests",
						argsHash: "",
						expiresAt: 0,
						at: 0,
						task: 0,
						callId: `request-${i}`,
					});
					const doc = await tx.doc(ApprovalDoc, conversation.id, card.id, card.id);
					doc.status = "allowed";
					doc.grantWritten = true;
				}
			}, ctx);
			await updateBot(first.harness, "pi", { notify: true });
		} finally {
			await first.close();
		}
		crashAfterBotApprovalCommit(dir, "marked");
		const timers = new FakeTimers();
		timers.now = Date.now();
		const events: NotifyEvent[] = [];
		const answer = "Report Helper is ready.";
		const bot = await openFauxBot(dir, {
			responses: [fauxAssistantMessage(answer)],
			now: () => timers.now,
			notifyDelayMs: 0,
			notifySetTimer: timers.setTimer,
			notifier: { notify: (event) => events.push(event) },
		});
		try {
			await bot.root.waitForIdle(ctx);
			const { items } = await bot.root.entries({}, 100, undefined, ctx);
			const entry = items.find((item) => messageText(item.model?.[0]) === answer);
			assert.ok(entry, "the stored confirmation finished and its reply is in the chat");
			const entryId = String(entry.id);
			const pending = openNotifyStore(bot.stateDir);
			try {
				await until(
					() => pending.load().some((row) => row.entryId === entryId && row.kind === "reply"),
					1000,
					"a notification timer for the finished confirmation",
				);
			} finally {
				pending.close?.();
			}
			await timers.advance(0);
			assert.deepEqual(events, [{ kind: "reply", target: "pi", entryId }]);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Allow again admits a missing bot confirmation once without making another bot", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-designer-crash-"));
	try {
		crashAfterBotApprovalCommit(dir, "created");
		const bot = await openFauxBot(dir, {
			beforeResume: async (opening) => {
				const [card] = await botCards(opening, opening.root.id);
				assert.equal(card?.status, "allowed");
				await opening.root.commit(async (tx) => {
					(await tx.doc(ApprovalDoc, opening.root.id, card.id, card.id)).grantWritten = true;
				}, ctx);
				const confirmation = () =>
					opening.root.commit(
						(tx) => tx.submissionByRequest(opening.root.id, `approve:${card.id}`),
						ctx,
					);
				assert.equal(await confirmation(), undefined);
				assert.equal((await decide(opening, card.id))?.status, "allowed");
				const admitted = await confirmation();
				assert.ok(admitted, "Allow again must admit the missing confirmation");
				assert.equal((await decide(opening, card.id))?.status, "allowed");
				assert.equal((await confirmation())?.id, admitted.id);
				assert.equal((await listBots(opening.harness)).length, 2);
			},
		});
		try {
			await bot.root.waitForIdle(ctx);
			const { items } = await bot.root.entries({}, 100, undefined, ctx);
			assert.equal(items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length, 1);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the name is taken while the card waits: 409 and the card stays pending", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		await createBot(bot.harness, { slug: "taken", name: "support triage", role: "Other." });
		const body = { conversation: Number(bot.initialPrimary.conversation.id), decision: "allow" };
		await assert.rejects(
			decideApprovalApi(bot, "pi", card.id, body),
			(error) => error instanceof HttpError && error.status === 409,
		);
		assert.equal(
			(await bot.approvals.get(bot.initialPrimary.conversation.id, card.id))?.status,
			"pending",
		);
	});
});

test("MAX_BOTS reached while the card waits: 409 and the card stays pending", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		for (let i = 1; (await listBots(bot.harness)).length < MAX_BOTS; i++)
			await createBot(bot.harness, { slug: `filler-${i}`, name: `Filler ${i}`, role: "Filler." });
		const body = { conversation: Number(bot.initialPrimary.conversation.id), decision: "allow" };
		await assert.rejects(
			decideApprovalApi(bot, "pi", card.id, body),
			(error) => error instanceof HttpError && error.status === 409,
		);
		assert.equal(
			(await bot.approvals.get(bot.initialPrimary.conversation.id, card.id))?.status,
			"pending",
		);
		assert.equal((await listBots(bot.harness)).length, MAX_BOTS);
	});
});

test("leftover files at the derived address: the next suffix is used", async () => {
	await withBot(async (bot, dir) => {
		const card = await propose(bot);
		mkdirSync(path.join(dir, "workspace", "support-triage"), { recursive: true });
		await decide(bot, card.id);
		assert.equal(await botBySlug(bot.harness, "support-triage"), undefined);
		assert.equal((await botBySlug(bot.harness, "support-triage-2"))?.name, NAME);
		const doc = await bot.harness.snapshot(
			BotProposalDoc,
			bot.initialPrimary.conversation.id,
			card.id,
			ctx,
		);
		assert.equal(doc?.createdSlug, "support-triage-2");
	});
});

test("a proposal that no longer matches its hash is refused and makes nothing", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		const rootId = bot.initialPrimary.conversation.id;
		await bot.harness.commit(async (tx) => {
			(await tx.doc(BotProposalDoc, rootId, card.id, card.id)).role =
				"Something the user never read.";
		}, ctx);
		await assert.rejects(decide(bot, card.id), /no longer matches/);
		assert.equal((await listBots(bot.harness)).length, 1);
	});
});

test("the lead role is swapped while the card waits: Allow still makes the bot", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		await createBot(bot.harness, { slug: "scout", role: "Scout." });
		assert.equal((await setPrimaryBot(bot, "scout")).changed, true);
		assert.equal((await decide(bot, card.id))?.status, "allowed");
		assert.equal((await botBySlug(bot.harness, "support-triage"))?.role, ROLE);
	});
});

test("raiseBot writes BotProposalDoc in the same commit as the card; replaying the same callId returns raised with no duplicate", async () => {
	await withBot(async (bot) => {
		const rootId = bot.initialPrimary.conversation.id;
		const pi = await botBySlug(bot.harness, "pi");
		assert.ok(pi);
		const first = await bot.approvals.raiseBot({
			bot: pi,
			conversationId: rootId,
			task: 42,
			callId: "call-1",
			name: NAME,
			role: ROLE,
		});
		assert.equal(first.kind, "raised");
		const doc = await bot.harness.snapshot(BotProposalDoc, rootId, first.approval.id, ctx);
		assert.deepEqual(
			{ name: doc?.name, role: doc?.role, task: doc?.task, createdSlug: doc?.createdSlug },
			{ name: NAME, role: ROLE, task: 42, createdSlug: "" },
		);

		const replay = await bot.approvals.raiseBot({
			bot: pi,
			conversationId: rootId,
			task: 42,
			callId: "call-1",
			name: NAME,
			role: ROLE,
		});
		assert.equal(replay.kind, "raised");
		assert.equal(replay.approval.id, first.approval.id);
		assert.equal((await botCards(bot, rootId)).length, 1);
	});
});

test("post-commit BotNameTakenError does not return 409 or claim the card is pending", async () => {
	await withBot(async (bot) => {
		const card = await propose(bot);
		bot.approvals.onAllowBot(async () => {
			throw new BotNameTakenError();
		});
		const body = { conversation: Number(bot.initialPrimary.conversation.id), decision: "allow" };
		await assert.rejects(
			decideApprovalApi(bot, "pi", card.id, body),
			(error) =>
				error instanceof HttpError &&
				error.status === 500 &&
				!/pending/i.test(error.message) &&
				/could not be made/.test(error.message),
		);
		assert.equal(
			(await bot.approvals.get(bot.initialPrimary.conversation.id, card.id))?.status,
			"allowed",
		);
	});
});

test("propose is rejected when the name is already taken or MAX_BOTS is reached", async () => {
	await withBot(async (bot) => {
		await createBot(bot.harness, { slug: "taken", name: NAME, role: "Existing." });
		route(bot);
		await run(bot.initialPrimary.conversation, "propose");
		await assertRefused(
			bot,
			bot.initialPrimary.conversation,
			/a bot named "Support Triage" already exists; pick another name/,
		);
	});
	await withBot(async (bot) => {
		for (let i = 1; (await listBots(bot.harness)).length < MAX_BOTS; i++)
			await createBot(bot.harness, { slug: `filler-${i}`, name: `Filler ${i}`, role: "Filler." });
		route(bot);
		await run(bot.initialPrimary.conversation, "propose");
		await assertRefused(bot, bot.initialPrimary.conversation, /you already have 20 bots/);
	});
});

test("refused: one run holding a typed user message plus a helper input", async () => {
	await withBot(async (bot) => {
		const root = bot.initialPrimary.conversation;
		let finishWork: (() => void) | undefined;
		const workStarted = new Promise<void>((resolve) => {
			bot.faux.setResponses([
				async () => {
					resolve();
					await new Promise<void>((done) => {
						finishWork = done;
					});
					return fauxAssistantMessage("done");
				},
				() => call("propose_bot", { name: NAME, role: ROLE }),
				(context) => {
					const last = context.messages.at(-1);
					return fauxAssistantMessage(`got: ${messageText(last)}`);
				},
			]);
		});
		const first = await root.submit({ type: "input", content: "work", requestId: "mix:work" }, ctx);
		await workStarted;
		const user = await root.submit(
			{
				type: "input",
				content: "propose",
				entry: { kind: USER_ENTRY_KIND, data: { text: "propose" } },
				requestId: "mix:user",
				whenBusy: "steer",
			},
			ctx,
		);
		const note = await root.submit(
			{
				type: "input",
				content: "[no answer from bot b] older request",
				entry: { kind: ASK_NOTE_ENTRY_KIND, data: { from: "b", chain: "s1", hops: 2 } },
				requestId: "mix:note",
				whenBusy: "followUp",
			},
			ctx,
		);
		assert.equal((await user.status(ctx)).status, "queued");
		assert.equal((await note.status(ctx)).status, "queued");
		finishWork?.();
		const [firstEnd, userEnd, noteEnd] = await Promise.all([
			first.wait(ctx),
			user.wait(ctx),
			note.wait(ctx),
		]);
		assert.equal(firstEnd.status, "done");
		assert.ok(userEnd.status === "done" && noteEnd.status === "done");
		assert.equal(userEnd.answer, noteEnd.answer, "both inputs were handled in one turn");
		await assertRefused(bot, root, /teammate messages and job wakes/);
	});
});

test("refused: a forked conversation", async () => {
	await withBot(async (bot) => {
		const root = bot.initialPrimary.conversation;
		route(bot);
		await run(root, "hello");
		const page = await root.entries({}, 20, undefined, ctx);
		const entry = page.items[0];
		assert.ok(entry);
		const forked = await root.fork(entry.id, { ownership: { kind: "ownerless" } }, ctx);
		await run(forked, "propose");
		await assertRefused(bot, forked, /own chat with the lead bot/);
		assert.deepEqual(await botCards(bot, root.id), []);
	});
});
