// UI-initiated Share template staging (docs/share-plan.md D6, docs/tool-model-redesign.md Slice 3):
// builds a template draft directly from a bot's server state (name, role, and BotMemoryDoc notes)
// for the owner to review and publish. Note text is always copied from BotMemoryDoc on the server,
// and secret-looking notes are dropped before staging. Never writes `ShareDoc.published` (D8).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import {
	BOT_TEMPLATE_DESCRIPTION_MAX,
	BOT_TEMPLATE_MAX_BYTES,
	cleanBlock,
	cleanLine,
	serializeTemplate,
} from "./bot-template.ts";
import { BOT_NAME_MAX, BOT_ROLE_MAX, botBySlug } from "./bots.ts";
import { BotMemoryDoc, type MemoryNote } from "./memory.ts";
import { looksLikeSecret } from "./secret-guard.ts";
import { ShareDoc, type ShareDraft, type ShareMemory } from "./share-store.ts";
import { draftTemplate } from "./share-template.ts";

const ctx = BACKGROUND_CONTEXT;

/** A note id a template draft may keep: `b3`. User facts (`u…`) and anything else are refused. */
const BOT_NOTE_ID = /^b\d+$/;

/** Thrown when staging a bot template fails validation or exceeds size limits (maps to HTTP 400). */
export class StageTemplateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StageTemplateError";
	}
}

/** Optional overrides when staging a bot template draft from the Share UI. */
export type StageBotTemplateOptions = {
	name?: string;
	description?: string;
	instructions?: string;
	keepMemoryIds?: readonly string[];
	now?: () => number;
};

function quotedList(items: readonly string[], max = 10): string {
	const shown = items.slice(0, max).map((item) => JSON.stringify(item));
	return items.length > max
		? `${shown.join(", ")} and ${items.length - max} more`
		: shown.join(", ");
}

/** Derive a concise one-line default description from the bot's role. */
function defaultDescription(role: string): string {
	const firstLine = cleanLine(role.split(/\r?\n/u, 1)[0] ?? "");
	if (firstLine.length <= BOT_TEMPLATE_DESCRIPTION_MAX) return firstLine;
	return `${firstLine.slice(0, BOT_TEMPLATE_DESCRIPTION_MAX - 1).trimEnd()}…`;
}

/** Resolve explicit `keepMemoryIds` against the bot's stored notes, copying text strictly on the server. */
function keptMemories(
	ids: readonly string[],
	notes: readonly MemoryNote[],
): { memories: ShareMemory[] } | { problem: string } {
	const seen = new Set<string>();
	for (const id of ids) {
		if (!BOT_NOTE_ID.test(id)) {
			return {
				problem:
					`keepMemoryIds may only name the bot's own notes (b1, b2…), and ${JSON.stringify(id)} is not one. ` +
					"Facts about the user (u… ids) and anything else are never shared.",
			};
		}
		if (seen.has(id)) return { problem: `keepMemoryIds lists ${JSON.stringify(id)} twice` };
		seen.add(id);
		if (!notes.some((note) => note.id === id)) {
			return {
				problem:
					`there is no note ${JSON.stringify(id)}` +
					(notes.length === 0
						? " (this bot has no notes saved)"
						: ` (this bot's notes are ${quotedList(notes.map((note) => note.id))})`),
			};
		}
	}
	const memories: ShareMemory[] = [];
	for (const id of ids) {
		const note = notes.find((candidate) => candidate.id === id);
		if (note) memories.push({ id: note.id, text: note.text });
	}
	return { memories };
}

/**
 * Stage a shareable template draft for bot `slug` in one commit. Note text is copied strictly from
 * `BotMemoryDoc` (secret-looking notes are dropped) and `ShareDoc.published` is never touched.
 */
export async function stageBotTemplate(
	harness: Harness,
	slug: string,
	options: StageBotTemplateOptions = {},
): Promise<ShareDraft> {
	const clock = options.now ?? Date.now;
	const bot = await botBySlug(harness, slug);
	if (!bot) throw new StageTemplateError(`unknown bot ${JSON.stringify(slug)}`);
	return harness.commit(async (tx) => {
		const name = cleanLine(options.name ?? bot.name ?? bot.slug);
		if (name === "")
			throw new StageTemplateError("the name is empty after removing control characters");
		if (name.length > BOT_NAME_MAX)
			throw new StageTemplateError(
				`the name is ${name.length} characters, the limit is ${BOT_NAME_MAX}`,
			);

		const instructions = cleanBlock(options.instructions ?? bot.role);
		if (instructions === "")
			throw new StageTemplateError("the instructions are empty after removing control characters");
		if (instructions.length > BOT_ROLE_MAX)
			throw new StageTemplateError(
				`the instructions are ${instructions.length} characters, the limit is ${BOT_ROLE_MAX}`,
			);

		const description =
			options.description !== undefined
				? cleanLine(options.description)
				: defaultDescription(instructions);
		if (description.length > BOT_TEMPLATE_DESCRIPTION_MAX)
			throw new StageTemplateError(
				`the description is ${description.length} characters, the limit is ${BOT_TEMPLATE_DESCRIPTION_MAX}`,
			);

		const notes = (await tx.doc(BotMemoryDoc, bot.conversationId)).notes;
		const shareableNotes = notes.filter((note) => looksLikeSecret(note.text) === undefined);

		let memories: ShareMemory[];
		const explicitIds = options.keepMemoryIds !== undefined;
		if (options.keepMemoryIds !== undefined) {
			const ids = options.keepMemoryIds.map((id) => id.trim());
			const kept = keptMemories(ids, notes);
			if ("problem" in kept) throw new StageTemplateError(kept.problem);
			memories = kept.memories.filter((memory) => looksLikeSecret(memory.text) === undefined);
		} else {
			memories = shareableNotes.map((note) => ({ id: note.id, text: note.text }));
		}

		const share = await tx.doc(ShareDoc, slug, slug);
		const draftId = `d${share.next}`;
		const at = clock();

		const buildDraft = (list: ShareMemory[]): ShareDraft => ({
			draftId,
			callId: `ui:${draftId}`,
			at,
			name,
			description,
			instructions,
			memories: list,
			leftOut: shareableNotes.length - list.length,
			task: 0,
		});

		let draft = buildDraft(memories);
		let bytes = Buffer.byteLength(serializeTemplate(draftTemplate(draft)), "utf8");
		if (bytes > BOT_TEMPLATE_MAX_BYTES && !explicitIds) {
			const trimmed = [...memories];
			while (trimmed.length > 0 && bytes > BOT_TEMPLATE_MAX_BYTES) {
				trimmed.pop();
				draft = buildDraft(trimmed);
				bytes = Buffer.byteLength(serializeTemplate(draftTemplate(draft)), "utf8");
			}
		}
		if (bytes > BOT_TEMPLATE_MAX_BYTES) {
			throw new StageTemplateError(
				`the template would be ${bytes} bytes and the limit is ${BOT_TEMPLATE_MAX_BYTES}. Keep fewer or shorter notes.`,
			);
		}

		share.next += 1;
		share.draft = draft;
		return draft;
	}, ctx);
}
