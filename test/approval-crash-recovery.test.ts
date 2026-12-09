// P1 approval crash recovery: a crash after the owner's Allow is stored but before the grant file and `grantWritten`
// leaves an `allowed` card that nothing repaired — the card shows no button (web/src/ApprovalCard.tsx:81 renders
// buttons only for `pending`) and no retry was ever submitted. The child (test/helpers/egress-approval-crash-child.ts)
// SIGKILLs itself inside `harness.observeCommits` right after the decision commit is stored; this file reopens the same
// SQLite file and asserts the repaired end state: exactly one grant, exactly one retry, the card marked `grantWritten`.
// The Stop case is the other half: a `cancelRequested` ask mark that landed meanwhile must still leave no grant.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ApprovalDoc, addApproval } from "../src/core/approval-store.ts";
import { APPROVAL_RETRY_ENTRY_KIND } from "../src/core/approvals.ts";
import { readComputerGrants } from "../src/core/computer-grants.ts";
import { AskWaitDoc } from "../src/core/team.ts";
import {
	addVaultGrant,
	hasVaultGrant,
	vaultBotKey,
	vaultGrantsFile,
} from "../src/core/vault-grants.ts";
import { egressDirFor, readGrants, takeGrant } from "../src/sandbox/egress.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const CHILD = new URL("./helpers/egress-approval-crash-child.ts", import.meta.url).pathname;
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "pibot-approval-crash-"));
type Bot = Awaited<ReturnType<typeof openFauxBot>>;

/** What the crashed child printed: which card it died on, and where that card lives. */
type CrashPoint = {
	card: string;
	kind: string;
	conversation: ConversationId;
	slug: string;
	ask?: string;
	asker?: number;
	/** A `skill` mode's job id: its retry is only submitted for a card raised in a job's child conversation. */
	job?: string;
};

/**
 * Run one child in `mode` and wait for it to exit. `chat`/`ask` SIGKILL themselves at the decision commit; `pending`
 * raises the card and exits cleanly without deciding (the server died before the owner clicked). Every mode prints its
 * card, so the parent never has to open the storage it is about to reopen.
 */
async function runChild(
	dataDir: string,
	mode: "chat" | "ask" | "computer" | "flagged" | "pending" | "skill",
): Promise<{ point: CrashPoint; signal: string | null }> {
	const child = spawn(process.execPath, [CHILD, dataDir, mode], {
		env: process.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let text = "";
	child.stdout.on("data", (chunk: Buffer) => {
		text += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		text += chunk.toString();
	});
	const [code, signal] = await new Promise<[number | null, string | null]>((resolve) => {
		child.once("exit", (c, s) => resolve([c, s]));
	});
	assert.equal(
		signal,
		mode === "pending" ? null : "SIGKILL",
		mode === "pending"
			? `the child must raise a card and exit cleanly, got code ${code}, signal ${signal}: ${text}`
			: `the child must die at the decision commit, got code ${code}, signal ${signal}: ${text}`,
	);
	const card = /^CARD (.+)$/m.exec(text)?.[1];
	const kind = /^KIND (.+)$/m.exec(text)?.[1];
	const conversation = /^CONVERSATION (\d+)$/m.exec(text)?.[1];
	const slug = /^SLUG (.+)$/m.exec(text)?.[1];
	assert.ok(card && kind && conversation && slug, `no crash point in: ${JSON.stringify(text)}`);
	const ask = /^ASK (.*)$/m.exec(text)?.[1];
	const asker = /^ASKER (\d+)$/m.exec(text)?.[1];
	const job = /^JOB (.*)$/m.exec(text)?.[1];
	return {
		signal,
		point: {
			card,
			kind,
			conversation: Number(conversation) as ConversationId,
			slug,
			...(ask ? { ask } : {}),
			...(asker && Number(asker) > 0 ? { asker: Number(asker) } : {}),
			...(job ? { job } : {}),
		},
	};
}

/** Run one child, require that it SIGKILLed itself at the decision commit, and return the card it named. */
async function crashAtDecision(
	dataDir: string,
	mode: "chat" | "ask" | "computer" | "flagged" | "skill",
): Promise<CrashPoint> {
	return (await runChild(dataDir, mode)).point;
}

/** How many `pibot.approval-retry` entries the conversation holds: one per admitted retry, whatever the request id. */
async function retryEntries(bot: Bot, conversation: ConversationId): Promise<number> {
	const page = await bot.harness.commit(
		(tx) => tx.scanEntries({ conversationId: conversation }, 200, undefined),
		ctx,
	);
	return page.items.filter((entry) => entry.kind === APPROVAL_RETRY_ENTRY_KIND).length;
}

/** The retry submission of `card` (`requestId: approve:<id>`), the stable id that dedupes every replay. */
async function retrySubmission(bot: Bot, conversation: ConversationId, card: string) {
	return bot.harness.commit((tx) => tx.submissionByRequest(conversation, `approve:${card}`), ctx);
}

test("a crash between the Allow decision and the grant is repaired at startup: one grant, one retry, flag set", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		// 1. The child raises an egress card in the primary bot's chat, Allows it, and dies after the decision commit.
		const point = await crashAtDecision(dataDir, "chat");
		const egress = egressDirFor(dataDir, point.slug);
		assert.equal(
			existsSync(path.join(egress, "grants.json")),
			false,
			"the crash must land before the grant file is written",
		);

		// 2. Reopen over the same SQLite file: startup recovery finishes the Allow.
		const bot = await openFauxBot(dataDir);
		try {
			const card = await bot.approvals.get(point.conversation, point.card);
			assert.ok(card, "the card must still exist after the crash");
			assert.equal(card.status, "allowed", "the decision was stored");
			assert.equal(card.grantWritten, true, "startup recovery finished the Allow");

			// ONE grant, for exactly this card, and exactly one retry submission under the stable requestId.
			const grants = readGrants(egress);
			assert.equal(grants.length, 1, `exactly one grant, got ${JSON.stringify(grants)}`);
			assert.equal(grants[0]?.id, point.card);
			assert.ok(
				(await retrySubmission(bot, point.conversation, point.card)) !== undefined,
				"startup recovery submitted the retry",
			);
			assert.equal(await retryEntries(bot, point.conversation), 1, "exactly one retry entry");

			// The launcher consumes the grant (one matching request goes out).
			assert.ok(
				takeGrant(egress, "site.test", "POST", "/x", Date.now()),
				"the repaired grant opens the gate once",
			);
		} finally {
			await bot.close();
		}

		// A second reopen grants nothing again: a consumed grant stays consumed, and no second retry appears.
		const reopened = await openFauxBot(dataDir);
		try {
			assert.equal(
				(await reopened.approvals.get(point.conversation, point.card))?.grantWritten,
				true,
			);
			assert.deepEqual(readGrants(egress), [], "a consumed grant stays consumed");
			assert.equal(
				await retryEntries(reopened, point.conversation),
				1,
				"a second open submits no second retry",
			);
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("the repair is not egress-only: a computer card cut off the same way gets its one-shot computer grant and one retry", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		const point = await crashAtDecision(dataDir, "computer");
		assert.equal(point.kind, "computer");
		const dir = egressDirFor(dataDir, point.slug);
		assert.deepEqual(readComputerGrants(dir), [], "the crash lands before the computer grant");

		const bot = await openFauxBot(dataDir);
		try {
			const card = await bot.approvals.get(point.conversation, point.card);
			assert.equal(card?.kind, "computer");
			assert.equal(card?.status, "allowed");
			assert.equal(card?.grantWritten, true, "startup recovery finished the Allow");
			const grants = readComputerGrants(dir);
			assert.equal(grants.length, 1, `exactly one computer grant, got ${JSON.stringify(grants)}`);
			assert.equal(grants[0]?.id, point.card);
			assert.equal(await retryEntries(bot, point.conversation), 1, "exactly one retry entry");
			assert.deepEqual(
				readGrants(dir),
				[],
				"a computer grant never lands in the egress grant file (each kind has its own matcher)",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a crash between the grantWritten flag and the retry is repaired at startup: the retry lands, no second grant", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		// The child dies right after the `grantWritten` commit: the decision and the grant are stored, the retry is not.
		const point = await crashAtDecision(dataDir, "flagged");
		const egress = egressDirFor(dataDir, point.slug);
		const grants = readGrants(egress);
		assert.equal(grants.length, 1, "the crash lands after the grant file write");
		assert.equal(grants[0]?.id, point.card);

		// The launcher takes the grant for the request the retry was about to make before the server came back: this is
		// why the retry MUST stay the last hop. Re-running `applyAllow` here would re-add a grant the gate already spent.
		assert.ok(
			takeGrant(egress, "site.test", "POST", "/x", Date.now()),
			"the gate consumed the grant",
		);
		assert.deepEqual(readGrants(egress), [], "and the file is empty again");

		// Reopen: the flag alone must not end the repair — the retry is the LAST hop of applyAllow.
		const bot = await openFauxBot(dataDir);
		try {
			const card = await bot.approvals.get(point.conversation, point.card);
			assert.equal(card?.status, "allowed");
			assert.equal(card?.grantWritten, true, "the crash window is the flagged one");
			assert.ok(
				(await retrySubmission(bot, point.conversation, point.card)) !== undefined,
				"startup recovery submitted the missing retry",
			);
			assert.equal(await retryEntries(bot, point.conversation), 1, "exactly one retry entry");
			assert.deepEqual(
				readGrants(egress),
				[],
				"the repair submits the retry only: the consumed grant is not written a second time",
			);
		} finally {
			await bot.close();
		}

		// A second open finds the retry already admitted and adds neither a retry nor a grant.
		const reopened = await openFauxBot(dataDir);
		try {
			assert.equal(await retryEntries(reopened, point.conversation), 1, "still one retry");
			assert.deepEqual(readGrants(egress), [], "still no grant: never re-issued");
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("the flagged-retry repair is bounded: an old allowed card whose grant window closed, and a skill card, wake nothing", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		const point = await crashAtDecision(dataDir, "flagged");
		// Two decoys on top of the crash-repaired card: one old, one a skill card. Neither may submit a retry.
		const bot = await openFauxBot(dataDir, {
			beforeResume: async (opening) => {
				await opening.harness.commit(async (tx) => {
					// (a) A genuine egress card whose 30-minute grant window ended long ago.
					const old = await addApproval(tx, point.conversation, {
						bot: point.slug,
						origin: "chat",
						kind: "egress",
						host: "old.test",
						method: "POST",
						pathPreview: "/old",
						argsHash: "",
						expiresAt: 0,
						at: 0,
						task: 0,
						callId: "old-1",
					});
					const oldDoc = await tx.doc(
						ApprovalDoc,
						point.conversation,
						old.approval.id,
						old.approval.id,
					);
					oldDoc.status = "allowed";
					oldDoc.decidedAt = 1_000;
					oldDoc.grantWritten = true;
					// (b) A skill card: `applyAllow` submits its retry BEFORE the flag commit, so the flag means it landed.
					const skill = await addApproval(tx, point.conversation, {
						bot: point.slug,
						origin: "chat",
						kind: "skill",
						host: point.slug,
						method: "decoy-skill",
						pathPreview: "A decoy.",
						argsHash: "0".repeat(64),
						expiresAt: 0,
						at: 0,
						task: 0,
						callId: "skill-1",
					});
					const skillDoc = await tx.doc(
						ApprovalDoc,
						point.conversation,
						skill.approval.id,
						skill.approval.id,
					);
					skillDoc.status = "allowed";
					skillDoc.decidedAt = Date.now();
					skillDoc.grantWritten = true;
				}, ctx);
			},
		});
		try {
			// The real crash card still got its retry; the two decoys got no retry submission at all. `approve:<id>` is
			// the admission the sweep would write, and it exists as a record even while the inbox queues it.
			assert.ok(
				(await retrySubmission(bot, point.conversation, point.card)) !== undefined,
				"the flanked card is still repaired",
			);
			for (const decoy of ["a2", "a3"]) {
				assert.equal(
					await retrySubmission(bot, point.conversation, decoy),
					undefined,
					`no retry was admitted for ${decoy}`,
				);
			}
			assert.equal(await retryEntries(bot, point.conversation), 1, "exactly one retry ran");
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a login card's flagged retry is repaired however old it is: a remembered grant never expires", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		const point = await crashAtDecision(dataDir, "flagged");
		// A login card crashed in the same window, but its server was down far longer than the 30-minute one-shot grant
		// window. A vault grant is remembered, not one-shot (decision D1: `addVaultGrant` stores no expiry, and
		// `hasVaultGrant` takes no clock), so its retry still has something to open the gate with and must be submitted.
		// The egress decoy right beside it is one-shot and expired, so it must stay untouched — proving the carve-out is
		// the login KIND, not a dropped bound.
		const grantsFile = vaultGrantsFile(dataDir);
		const bot = await openFauxBot(dataDir, {
			beforeResume: async (opening) => {
				await opening.harness.commit(async (tx) => {
					const login = await addApproval(tx, point.conversation, {
						bot: point.slug,
						origin: "chat",
						kind: "login",
						host: "bank.test",
						method: "LOGIN",
						pathPreview: "Bank",
						argsHash: "login-item-1",
						expiresAt: 0,
						at: 0,
						task: 0,
						callId: "login-1",
					});
					const loginDoc = await tx.doc(
						ApprovalDoc,
						point.conversation,
						login.approval.id,
						login.approval.id,
					);
					loginDoc.status = "allowed";
					loginDoc.decidedAt = 1_000;
					loginDoc.grantWritten = true;
					// The grant `applyAllow` wrote for it: remembered, with no expiry field to run out. This is what makes
					// the retry worth submitting a year later.
					addVaultGrant(grantsFile, {
						bot: vaultBotKey({ slug: point.slug, conversationId: point.conversation }),
						item: "login-item-1",
						approval: login.approval.id,
						at: 0,
					});
					// The one-shot decoy: same age, same flag, but egress. Its grant window closed long ago.
					const egress = await addApproval(tx, point.conversation, {
						bot: point.slug,
						origin: "chat",
						kind: "egress",
						host: "old.test",
						method: "POST",
						pathPreview: "/old",
						argsHash: "",
						expiresAt: 0,
						at: 0,
						task: 0,
						callId: "old-1",
					});
					const egressDoc = await tx.doc(
						ApprovalDoc,
						point.conversation,
						egress.approval.id,
						egress.approval.id,
					);
					egressDoc.status = "allowed";
					egressDoc.decidedAt = 1_000;
					egressDoc.grantWritten = true;
				}, ctx);
			},
		});
		try {
			assert.ok(
				(await retrySubmission(bot, point.conversation, "a2")) !== undefined,
				"an old login card's retry must still be submitted",
			);
			assert.equal(
				await retrySubmission(bot, point.conversation, "a3"),
				undefined,
				"an old one-shot card's retry must stay bounded",
			);
			// The login's submission is the admission itself (`queued`: its turn runs after this read), which is exactly
			// what the repair promises — the missing retry is submitted. The expired egress card got no submission at all.
			// The remembered grant is what the retry has to work with, a year on: it is still there, and never expires.
			assert.ok(
				hasVaultGrant(
					grantsFile,
					vaultBotKey({ slug: point.slug, conversationId: point.conversation }),
					"login-item-1",
				),
				"a remembered login grant outlives every one-shot window",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("a skill card submits its retry BEFORE the grantWritten flag, so recovery never resubmits it", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		// The child raises a skill card in a finished job's child conversation (only such a card gets a retry), Allows
		// it, and SIGKILLs itself the instant the `grantWritten` commit is stored — the same hop the `flagged` mode
		// dies in. What it proves is the ORDER `applyAllow` keeps for this kind: the retry submission is already stored
		// when that flag commits, so a flagged skill card means "retry landed", never "retry lost".
		const point = await crashAtDecision(dataDir, "skill");
		assert.equal(point.kind, "skill");
		assert.ok(point.job, "a skill card must carry the job that makes its retry possible");
		const bot = await openFauxBot(dataDir, {
			// `beforeResume` runs before `recoverAllowedCards` (`harness.ts:656` then `:662`), so this read is the state
			// the sweep is about to see — not its output.
			beforeResume: async (opening) => {
				const card = await opening.harness.snapshot(
					ApprovalDoc,
					point.conversation,
					point.card,
					ctx,
				);
				assert.equal(card?.status, "allowed", "the crash landed after the decision");
				assert.equal(card?.grantWritten, true, "the crash landed after the flag commit");
				assert.ok(
					(await opening.harness.commit(
						(tx) => tx.submissionByRequest(point.conversation, `approve:${point.card}`),
						ctx,
					)) !== undefined,
					"a skill card must have its retry stored BEFORE the flag commit",
				);
			},
		});
		try {
			// Recovery saw a flagged skill card and correctly submitted nothing: the one retry is the child's own.
			assert.equal(
				await retryEntries(bot, point.conversation),
				1,
				"exactly one retry: the one submitted before the flag, none added by recovery",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("recovery never grants past a Stop: a cancelRequested ask mark that landed after the decision leaves no grant", {
	timeout: 120_000,
}, async () => {
	const dataDir = tempDir();
	try {
		// The card is raised inside a teammate ask, so it carries an `ask:` requestId and its asker conversation.
		const point = await crashAtDecision(dataDir, "ask");
		assert.ok(point.ask, "an ask card must carry its askRequest");
		assert.ok(point.asker, "an ask card must carry its asker conversation");
		const egress = egressDirFor(dataDir, point.slug);

		const bot = await openFauxBot(dataDir, {
			// Stop lands on the asker's AskWaitDoc after the decision commit and before startup recovery: this is the
			// mark the replay must honour, exactly as a live `decide` replay does.
			beforeResume: async (opening) => {
				await opening.root.commit(async (tx) => {
					const wait = await tx.doc(
						AskWaitDoc,
						point.asker as unknown as ConversationId,
						point.ask as string,
						point.ask as string,
					);
					wait.cancelRequested = true;
				}, ctx);
			},
		});
		try {
			const card = await bot.approvals.get(point.conversation, point.card);
			assert.equal(card?.status, "allowed", "the Allow decision itself stands");
			assert.equal(card?.grantWritten, false, "no grant is recorded for a stopped ask");
			assert.deepEqual(readGrants(egress), [], "fail closed: no grant file entry");
			assert.equal(
				await retrySubmission(bot, point.conversation, point.card),
				undefined,
				"no retry is submitted for a stopped ask",
			);
			assert.equal(await retryEntries(bot, point.conversation), 0, "and no retry entry");
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("recovery leaves a card that was never allowed alone, and a card no longer allowed clean", {
	timeout: 120_000,
}, async () => {
	// (a) The server died before the owner clicked: the card is still pending, so the sweep must write nothing.
	const pendingDir = tempDir();
	try {
		const pending = (await runChild(pendingDir, "pending")).point;
		const pendingEgress = egressDirFor(pendingDir, pending.slug);
		const bot = await openFauxBot(pendingDir);
		try {
			const card = await bot.approvals.get(pending.conversation, pending.card);
			assert.equal(card?.status, "pending", "a pending card stays pending");
			assert.equal(card?.grantWritten, false);
			assert.deepEqual(readGrants(pendingEgress), [], "a pending card gets no grant");
			assert.equal(
				await retrySubmission(bot, pending.conversation, pending.card),
				undefined,
				"and no retry",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(pendingDir, { recursive: true, force: true });
	}

	// (b) A card stored `denied` must be left exactly as it is, even though it never recorded `grantWritten`: the
	// sweep acts on `allowed` cards only, so a decision the user changed keeps its meaning.
	const deniedDir = tempDir();
	try {
		const denied = await crashAtDecision(deniedDir, "chat");
		const egress = egressDirFor(deniedDir, denied.slug);
		const bot = await openFauxBot(deniedDir, {
			beforeResume: async (opening) => {
				await opening.harness.commit(async (tx) => {
					const doc = await tx.doc(ApprovalDoc, denied.conversation, denied.card, denied.card);
					doc.status = "denied";
					doc.grantWritten = false;
				}, ctx);
			},
		});
		try {
			const card = await bot.approvals.get(denied.conversation, denied.card);
			assert.equal(card?.status, "denied");
			assert.equal(card?.grantWritten, false, "a denied card keeps no flag");
			assert.deepEqual(readGrants(egress), [], "and no grant");
			assert.equal(
				await retrySubmission(bot, denied.conversation, denied.card),
				undefined,
				"and no retry",
			);
		} finally {
			await bot.close();
		}
	} finally {
		rmSync(deniedDir, { recursive: true, force: true });
	}
});
