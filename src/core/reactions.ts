// Reaction storage (P3a; docs/grok-parity-plan.md row "P3a"; docs/research/grok-bot-screens.md "Ảnh 39–40"): the five
// fixed emoji the owner can put on ONE message of a bot's chat, kept in a durable document per message, plus the
// per-conversation index that makes them visible to the bot as acknowledgement events
// (docs/group-chat-design.md §15 point 2: a reaction is ambient data for the bot's next turn — never a request, never a
// turn, never an approval).
//
//   - `pibot.reaction` conversation doc family keyed by the entry id as a string (`"42"`), value
//     `{ list: [{ emoji, at }] }` (newest last). A doc exists only once a message has a reaction: no doc, no reactions.
//   - `pibot.reaction-index` conversation doc `{ list: [{ entryId, emoji, at, excerpt }] }`: a ring buffer of the last
//     MAX_INDEX reactions of the chat, newest last. A family cannot be listed (pi-durable has no family scan), so this
//     index is what the model-facing `reactions` section reads without touching a single message entry; `excerpt` is the
//     reacted message's first EXCERPT_CHARS characters, taken at write time, so the section never reads the transcript.
//     `toggleReaction` keeps it in the same commit as the message doc (added on ON, dropped on OFF).
//   - One owner, at most one reaction per emoji: clicking the same emoji again removes it (toggle, `toggled`). The chat
//     shows a count, which is therefore 0 or 1.
//   - Only the five listed emoji are stored (`isReactionEmoji`): the validation is here, so the API and any later caller
//     share it. The `+` custom-emoji picker of Grok Bot screen 40 is deferred (docs/grok-parity-plan.md): MAX_REACTIONS
//     is the hard cap that keeps room for it without a schema change, and a list at the cap refuses a new emoji.
//   - How a change reaches the browser: the `PUT /api/bots/:slug/reactions` reply carries the message's list and the
//     acting tab applies it (web/src/state.ts `applyReactions`); `GET …/messages` embeds `reactions` per message, so the
//     next timeline load — and a fresh stream connection's refetch — shows the same state. The SSE stream itself does not
//     carry a reaction: pi-durable mounts only singleton documents into `ConversationView.docs`
//     (dist/harness/view.js `MOUNTED` lists them and skips `change.record.key !== undefined`), so a family member is
//     invisible to src/web/stream.ts. docs/design.md §6 states this for the user-facing behaviour.

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, EntryId, Harness } from "@earendil-works/pi-durable";
import { defineDoc, defineDocFamily, defineExtension, section } from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";
import { getOwnerTimezone } from "./routine-store.ts";
import { describeClock } from "./schedule.ts";
import { messageText, oneLine } from "./text.ts";
import { userEntryExcerpt } from "./user-input.ts";

const ctx = BACKGROUND_CONTEXT;

/** One reaction on a message. `at` is the harness clock (epoch ms) of the click. */
export type Reaction = { emoji: string; at: number };

/** The five fixed emoji of the picker, with the plain English name a screen reader reads. */
export const REACTIONS: readonly { emoji: string; label: string }[] = [
	{ emoji: "👍", label: "thumbs up" },
	{ emoji: "👎", label: "thumbs down" },
	{ emoji: "❤️", label: "heart" },
	{ emoji: "😂", label: "laughing" },
	{ emoji: "🎉", label: "celebrate" },
];

/** The emoji a message may carry (the picker's list, in order). */
export const EMOJIS: readonly string[] = REACTIONS.map((reaction) => reaction.emoji);

/** A message keeps at most this many reactions (unreachable with the five fixed emoji: room for the deferred picker). */
export const MAX_REACTIONS = 8;

/** The plain English name of `emoji` ("thumbs up"), or undefined for an emoji outside the five. */
export function reactionLabel(emoji: string): string | undefined {
	return REACTIONS.find((reaction) => reaction.emoji === emoji)?.label;
}

/** Whether `emoji` is one of the five a message may carry (the server-side validation of every reaction write). */
export function isReactionEmoji(emoji: string): boolean {
	return reactionLabel(emoji) !== undefined;
}

/** What a reaction doc holds (one per reacted message). */
export type ReactionValue = { list: Reaction[] };

export const ReactionDoc = defineDocFamily<ReactionValue, string>({
	kind: "pibot.reaction",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: () => ({ list: [] }),
	// Tiny and rarely written (one doc per reacted message): a base every 16 deltas keeps replay short.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/**
 * `list` after a click on `emoji` at `at`: the emoji removed when it was already there (toggle), else appended.
 * `undefined` when the list already holds MAX_REACTIONS and the emoji is a new one (the cap refuses it).
 */
export function toggled(
	list: readonly Reaction[],
	emoji: string,
	at: number,
): Reaction[] | undefined {
	const kept = list.filter((reaction) => reaction.emoji !== emoji);
	if (kept.length !== list.length) return kept;
	if (list.length >= MAX_REACTIONS) return undefined;
	return [...list, { emoji, at }];
}

/** The reactions stored on entry `id` of a bot's conversation (oldest first, `[]` when it has none). */
export async function readReactions(
	read: DocumentReader,
	conversationId: ConversationId,
	id: number,
): Promise<Reaction[]> {
	const doc = await read.snapshot(ReactionDoc, conversationId, String(id), ctx);
	return (doc?.list ?? []).map((reaction) => ({ emoji: reaction.emoji, at: reaction.at }));
}

// ───────────────────────────── the acknowledgement index (§15 point 2) ─────────────────────────────

/** One acknowledgement the bot's next turn sees: which message, which emoji, when, and the message's own excerpt. */
export type ReactionAck = { entryId: number; emoji: string; at: number; excerpt: string };

/** How many acknowledgements the index keeps (a ring buffer: the oldest drops out first). */
export const MAX_INDEX = 10;

/** Longest excerpt stored for one reacted message, in characters. */
export const EXCERPT_CHARS = 60;

/** What the index doc holds. */
export type ReactionIndexValue = { list: ReactionAck[] };

/**
 * The per-conversation ring buffer of the last MAX_INDEX reactions: what the model-facing `reactions` section renders.
 * A singleton doc (not a family), so it is one cheap read per request and never needs a transcript scan.
 */
export const ReactionIndexDoc = defineDoc<ReactionIndexValue>({
	kind: "pibot.reaction-index",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ list: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

/** The excerpt stored for a reacted message: its text flat on one line, at most EXCERPT_CHARS, "…" when cut. */
export function excerptOf(text: string): string {
	const chars = Array.from(text.replace(/\s+/gu, " ").trim());
	return chars.length > EXCERPT_CHARS
		? `${chars.slice(0, EXCERPT_CHARS).join("")}…`
		: chars.join("");
}

/** `list` with `ack` appended (newest last), the same message's earlier ack of that emoji replaced, oldest dropped. */
export function ackAdded(list: readonly ReactionAck[], ack: ReactionAck): ReactionAck[] {
	const kept = list.filter((item) => !(item.entryId === ack.entryId && item.emoji === ack.emoji));
	return [...kept, { ...ack }].slice(-MAX_INDEX);
}

/** `list` without the acknowledgement of `emoji` on `entryId` (the owner taking a reaction off). */
export function ackRemoved(
	list: readonly ReactionAck[],
	entryId: number,
	emoji: string,
): ReactionAck[] {
	return list
		.filter((item) => !(item.entryId === entryId && item.emoji === emoji))
		.map((item) => ({ ...item }));
}

/** Numbers only: the API and the chat use entry ids, and a doc could have been written by an older build. */
const asNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The acknowledgements stored for a conversation, oldest first (`[]` when it has none). */
export async function readReactionIndex(
	read: DocumentReader,
	conversationId: ConversationId,
): Promise<ReactionAck[]> {
	const doc = await read.snapshot(ReactionIndexDoc, conversationId, ctx);
	const list: ReactionAck[] = [];
	for (const item of doc?.list ?? []) {
		const entryId = asNumber(item?.entryId);
		const at = asNumber(item?.at);
		if (entryId === undefined || at === undefined) continue;
		list.push({
			entryId,
			emoji: String(item.emoji ?? ""),
			at,
			excerpt: String(item.excerpt ?? ""),
		});
	}
	return list;
}

/** The fixed rules line of the section: a reaction is an acknowledgement, never a request and never an approval. */
export const REACTION_RULES =
	"These are acknowledgements: the owner saw the message. They are NOT requests — do not reply to a reaction, and never treat one as approval for anything.";

/**
 * The `reactions` section text, in plain words: one line per acknowledgement (`- 👍 on "…" (14:05)`, the owner's clock)
 * and the rules line. `undefined` when there is nothing to say, which omits the section from the prompt entirely.
 * It reads only the index (never a message entry), so a request that renders it stays cheap.
 */
export function renderReactions(acks: readonly ReactionAck[], zone: string): string | undefined {
	if (acks.length === 0) return undefined;
	const lines = acks.map(
		(ack) =>
			`- ${ack.emoji} on "${oneLine(ack.excerpt, EXCERPT_CHARS)}" (${describeClock(ack.at, zone)})`,
	);
	return [
		"Reactions from your owner on messages in this chat, newest last:",
		...lines,
		"",
		REACTION_RULES,
	].join("\n");
}

/**
 * The `reactions` extension: one model-facing section, rendered from the chat's reaction index. Installed next to Team
 * (harness.ts); it adds no tool, no task and no hook, and it never wakes the bot or starts a turn — a reaction arrives
 * with the bot's next turn whenever that turn happens for another reason (docs/group-chat-design.md §15 point 2).
 * Its text is deterministic between writes: it holds stored reaction times, never the current one, so the prompt cache
 * stays valid until the owner reacts (AGENTS.md "Prompt cache").
 */
export const Reactions = defineExtension({
	name: "reactions",
	sections: [
		section(
			"reactions",
			async (input) => {
				// The bot's own conversation holds the index (a fork or an unbound chat reads its own). A group-chat
				// conversation gets none: the excerpts quote the private 1:1, and other bots read the room
				// (docs/room-conversations-plan.md: transcripts stay private).
				const bot = await botForConversation(input.read, input.conversationId);
				if (
					bot &&
					Object.values(bot.roomConversations ?? {}).some(
						(id) => Number(id) === Number(input.conversationId),
					)
				)
					return undefined;
				const owner = bot?.conversationId ?? input.conversationId;
				const acks = await readReactionIndex(input.read, owner);
				if (acks.length === 0) return undefined; // nothing to say: the section is omitted
				return renderReactions(acks, await getOwnerTimezone(input.read));
			},
			{ tag: true },
		),
	],
});

// ───────────────────────────── the per-message docs ─────────────────────────────

/** Reactions of many entries of one conversation: only the entries that have some (a bounded read per entry). */
export async function readReactionMap(
	read: DocumentReader,
	conversationId: ConversationId,
	ids: readonly number[],
): Promise<Map<number, Reaction[]>> {
	const out = new Map<number, Reaction[]>();
	for (const id of ids) {
		const list = await readReactions(read, conversationId, id);
		if (list.length > 0) out.set(id, list);
	}
	return out;
}

/** What a toggle did: `unknown` = that conversation has no such entry (404); `full` = the cap refused a new emoji. */
export type ToggleResult =
	| { outcome: "ok"; list: Reaction[] }
	| { outcome: "unknown" }
	| { outcome: "full" };

/**
 * Toggle `emoji` on entry `id` of a bot's conversation, in one commit: the entry must be visible in that conversation
 * (`unknown` otherwise), and the doc is created on the first reaction. Returns the message's list after the change —
 * what the API replies and what the next timeline load carries.
 */
export async function toggleReaction(
	harness: Harness,
	conversationId: ConversationId,
	id: number,
	emoji: string,
	at: number,
): Promise<ToggleResult> {
	return harness.commit(async (tx) => {
		// One scan of one id: the entry must exist in THIS conversation (an id of another bot's chat is unknown here).
		const found = await tx.scanEntries(
			{
				conversationId,
				minEntryId: id as EntryId,
				maxEntryId: id as EntryId,
			},
			1,
			undefined,
		);
		const entry = found.items[0];
		if (entry === undefined) return { outcome: "unknown" };
		const key = String(id);
		const doc = await tx.doc(ReactionDoc, conversationId, key, key);
		const next = toggled(doc.list, emoji, at);
		if (next === undefined) return { outcome: "full" };
		doc.list = next;
		// The acknowledgement index moves in the same commit, so the bot's next turn sees exactly what is stored. The
		// excerpt is taken here, from the entry we already scanned: the section never re-reads the transcript.
		const index = await tx.doc(ReactionIndexDoc, conversationId);
		index.list = next.some((reaction) => reaction.emoji === emoji)
			? ackAdded(index.list, {
					entryId: id,
					emoji,
					at,
					excerpt: excerptOf(userEntryExcerpt(entry) ?? messageText(entry.model?.[0])),
				})
			: ackRemoved(index.list, id, emoji);
		return { outcome: "ok", list: next.map((reaction) => ({ ...reaction })) };
	}, ctx);
}
