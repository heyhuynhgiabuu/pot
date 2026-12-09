// Bot designer v1 (P1-3, docs/bot-designer-design.md): the `propose_bot` tool. The lead bot proposes a new bot by name
// and role; a card in the user's 1:1 chat shows both; the bot is made only when the user presses the button. The tool
// never creates anything. Allow runs `createBot` with no websites and Computer "ask" (the unverified floor, as a template
// import does), and records the slug it made on the proposal doc in the creating commit, so a replay makes nothing twice.
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness, ToolExecutionApi } from "@earendil-works/pi-durable";
import {
	defineDocFamily,
	defineExtension,
	defineTool,
	LiveDoc,
	UserEntry,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import type { Approval } from "./approval-store.ts";
import { type Approvals, botProposalHash } from "./approvals.ts";
import {
	assertCanMakeBot,
	BOT_NAME_MAX,
	BOT_ROLE_MAX,
	BotLimitError,
	BotNameTakenError,
	botBySlug,
	botForConversation,
	createBot,
	freeSlug,
	LeftoverFilesError,
	MAX_BOTS,
	primarySlug,
	slugFromName,
} from "./bots.ts";
import { JobMetaDoc } from "./job-store.ts";
import { RoutineRunDoc } from "./routine-store.ts";
import { ASK_ENTRY_KIND, ASK_NOTE_ENTRY_KIND, ASK_REPLY_ENTRY_KIND } from "./team.ts";
import { USER_ENTRY_KIND } from "./user-input.ts";

const ctx = BACKGROUND_CONTEXT;

/** The tool's name. */
export const PROPOSE_BOT_TOOL = "propose_bot";

/** What the card shows and what `argsHash` covers, plus the slug once the bot was made (`createdSlug`, "" before). */
export type BotProposal = {
	id: string;
	name: string;
	role: string;
	task: number;
	createdSlug: string;
};

const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

/** Conversation doc family keyed by approval id: the proposal behind a `bot` card. */
export const BotProposalDoc = defineDocFamily<BotProposal, string>({
	kind: "pibot.bot-proposal",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: (id) => ({ id, name: "", role: "", task: 0, createdSlug: "" }),
	checkpointWhen,
});

/** `bot-designer.ts` allow handler refused the card (the stored proposal is missing or no longer matches its hash). */
export class BotProposalError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BotProposalError";
	}
}

/** Entry kinds of messages that are not the user typing: a teammate's ask, its reply or note, a job's wake. */
const HELPER_ENTRY_KINDS: readonly string[] = [
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_NOTE_ENTRY_KIND,
	"pibot.job-wake",
];

const TOOL_DESCRIPTION =
	"Propose making a new bot, by name and what it does. Only your lead bot can use this, and only in the user's own chat " +
	"after you agreed the name and the job with them. Nothing is made until the user presses the button on the card; " +
	"if they write instead, the card is withdrawn. `role` is the full text of what the bot does (the agreed process included); " +
	"the user reads it as written.";

const textResult = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError: true } : {}),
});

/** The bot-designer extension: the `propose_bot` tool, and the handler that makes the bot when the user allows. */
export function createBotDesigner(options: { dataDir: string; approvals: Approvals }) {
	const { dataDir, approvals } = options;
	let harness: Harness | undefined;
	const open = (): Harness => {
		if (!harness) throw new Error("the bot designer is not attached to a harness");
		return harness;
	};

	/** Why this call may not propose, or undefined when it may. Checked by code on every call, whatever the prompt says. */
	async function refusal(api: ToolExecutionApi, context: Context): Promise<string | undefined> {
		const bot = await botForConversation(api, api.conversationId);
		if (!bot || bot.slug !== (await primarySlug(api)))
			return "only your lead bot can propose a new bot";
		// Not a room, not a job child: only the bot's own 1:1 chat.
		if (Number(api.conversationId) !== Number(bot.conversationId))
			return "a new bot can only be proposed in the user's own chat with the lead bot";
		const meta = await api.snapshot(JobMetaDoc, api.conversationId, ctx);
		if (meta?.jobId) return "a background job cannot propose a new bot";
		const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
		const inputs = live?.run?.inputs.map(Number) ?? [];
		const routine = await api.snapshot(RoutineRunDoc, api.conversationId, ctx);
		if (routine && inputs.some((input) => routine.submissions.includes(input)))
			return "an automatic routine run cannot propose a new bot";
		// A teammate's ask_bot lands in this very chat, so the conversation check is not enough: the run must hold a
		// message the user typed and nothing a teammate or a job wrote (same check as routines.ts for the routine tool).
		const kinds = await api.commit(async (tx) => {
			const found: { helper: boolean; user: boolean } = { helper: false, user: false };
			const run = await tx.doc(LiveDoc, api.conversationId);
			for (const id of run.run?.inputs ?? []) {
				const submission = await tx.submission(id);
				const entry =
					submission?.type === "input" && submission.entry !== undefined
						? await tx.entry(submission.entry)
						: undefined;
				if (!entry) continue;
				if (HELPER_ENTRY_KINDS.includes(entry.kind)) found.helper = true;
				else if (entry.kind === USER_ENTRY_KIND || UserEntry.is(entry)) found.user = true;
			}
			return found;
		}, context);
		if (kinds.helper) return "teammate messages and job wakes cannot propose a new bot";
		if (!kinds.user)
			return "a new bot can only be proposed while answering a message the user typed";
		return undefined;
	}

	const tool = defineTool({
		name: PROPOSE_BOT_TOOL,
		description: TOOL_DESCRIPTION,
		parameters: obj({ name: str(), role: str() }),
		replay: "safe",
		execute: async (
			args: { name: string; role: string },
			api: ToolExecutionApi,
			context: Context,
		) => {
			const why = await refusal(api, context);
			if (why !== undefined) return textResult(`rejected: ${why}`, true);
			const name = args.name.trim();
			const role = args.role.trim();
			// The name reaches prompts and the card: one plain line.
			if (name === "" || name.length > BOT_NAME_MAX || /[\p{Cc}<>]/u.test(name))
				return textResult(
					`rejected: the name must be 1-${BOT_NAME_MAX} characters on one line, with no < or >`,
					true,
				);
			if (role === "" || role.length > BOT_ROLE_MAX)
				return textResult(`rejected: what it does must be 1-${BOT_ROLE_MAX} characters`, true);
			const bot = await botForConversation(api, api.conversationId);
			if (!bot) return textResult("rejected: only your lead bot can propose a new bot", true);
			try {
				await api.commit(async (tx) => {
					await assertCanMakeBot(tx, name);
				}, context);
			} catch (error) {
				if (error instanceof BotNameTakenError)
					return textResult(
						`rejected: a bot named "${name}" already exists; pick another name`,
						true,
					);
				if (error instanceof BotLimitError)
					return textResult(`rejected: you already have ${MAX_BOTS} bots`, true);
				throw error;
			}
			const outcome = await approvals.raiseBot({
				bot,
				conversationId: api.conversationId,
				task: Number(api.taskId),
				callId: api.callId,
				name,
				role,
			});
			if (outcome.kind === "pending")
				return textResult(
					`rejected: a card for a new bot is already waiting (card ${outcome.approval.id}); the new text was NOT proposed. Wait for the user to answer; if they reply instead, the card is withdrawn and you can propose again.`,
					true,
				);
			return textResult(
				`Proposed the bot "${name}" (card ${outcome.approval.id}). It is made only after the user presses the button on the card.`,
			);
		},
	});

	const extension = defineExtension({ name: "bot-designer", tools: [tool] });

	/** On Allow: make the bot, once. A replay after the bot was made (slug recorded) makes nothing. */
	async function makeBot(approval: Readonly<Approval>): Promise<void> {
		const h = open();
		const conversationId = approval.conversation as unknown as ConversationId;
		const proposal = await h.snapshot(BotProposalDoc, conversationId, approval.id, ctx);
		if (!proposal || proposal.name === "")
			throw new BotProposalError(`missing bot proposal for approval ${approval.id}`);
		if (
			botProposalHash(proposal.name, proposal.role) !== approval.argsHash ||
			proposal.name !== approval.method
		)
			throw new BotProposalError(
				`bot proposal for approval ${approval.id} no longer matches the approved card; refusing to make the bot`,
			);
		if (proposal.createdSlug !== "" && (await botBySlug(h, proposal.createdSlug))) return;
		// The address is derived now, from the name; a folder an earlier bot left behind moves us to the next one.
		const skip = new Set<string>();
		for (;;) {
			const slug = await freeSlug(h, slugFromName(proposal.name), skip);
			try {
				await createBot(h, {
					slug,
					name: proposal.name,
					role: proposal.role,
					dataDir,
					allowHosts: [],
					computer: "ask",
					seed: async (tx) => {
						// Same commit as the bot: "made" and "recorded as made" can never differ.
						(await tx.doc(BotProposalDoc, conversationId, approval.id, approval.id)).createdSlug =
							slug;
					},
				});
				return;
			} catch (error) {
				if (!(error instanceof LeftoverFilesError)) throw error;
				skip.add(slug);
			}
		}
	}

	return {
		extension,
		/** Give the designer the open harness and register the Allow handler; `openBotHarness` calls this before `resume()`. */
		attach(h: Harness): void {
			harness = h;
			approvals.onAllowBot(makeBot);
		},
	};
}
