// A staged draft as a template file (docs/share-plan.md D8, D12, slice S3): the one function that turns a draft into the
// template a link serves or a download contains, and the content hash Publish and Update are checked against.
//
// Its own module because two layers need it and neither may import the other's dependencies: core/share.ts (the tool's cap
// check) and web/share-publish.ts (the commit). share-store.ts stays free of value imports from bot-template.ts, which
// imports bots.ts, which imports share-store.ts: a value import there would close that cycle.
import { createHash } from "node:crypto";
import {
	BOT_TEMPLATE_FORMAT,
	BOT_TEMPLATE_VERSION,
	type BotTemplate,
	serializeTemplate,
} from "./bot-template.ts";
import { looksLikeSecret } from "./secret-guard.ts";
import type { ShareDraft } from "./share-store.ts";

/**
 * The template a draft stands for, as a file: its name, description, instructions and memories, with no author and no
 * `updatedAt` (D14: the author is the owner's, typed at publish; a draft carries no date of its own). A download and the
 * content hash both use exactly this, so the file the owner reads is the text the hash covers.
 */
export function draftTemplate(
	draft: Pick<ShareDraft, "name" | "description" | "instructions" | "memories">,
	removed?: ReadonlySet<string>,
): BotTemplate {
	return {
		format: BOT_TEMPLATE_FORMAT,
		version: BOT_TEMPLATE_VERSION,
		name: draft.name,
		description: draft.description,
		instructions: draft.instructions,
		memories: draft.memories
			.filter((memory) => !removed?.has(memory.id) && looksLikeSecret(memory.text) === undefined) // a secret saved before P0-8 must not travel
			.map((memory) => ({ text: memory.text })),
	};
}

/**
 * The draft's content hash: lowercase hex SHA-256 of `serializeTemplate(draftTemplate(draft))` — the full draft as a
 * template, every memory, no author. Publish and Update send it back and the server recomputes it (D8, refined in S3):
 * the hash covers the DRAFT, not the published result, because the browser cannot recompute what a removal does to a file
 * it never builds. So it guards one thing exactly — the draft the owner reviewed is still the draft being committed, with
 * no re-stage in between — and the removals and the author are checked on their own (every removed id must be a memory of
 * that very draft, and a 409 `stale-draft` refuses a draft id that is no longer current).
 */
export function draftContentHash(
	draft: Pick<ShareDraft, "name" | "description" | "instructions" | "memories">,
): string {
	return createHash("sha256")
		.update(serializeTemplate(draftTemplate(draft)), "utf8")
		.digest("hex");
}
