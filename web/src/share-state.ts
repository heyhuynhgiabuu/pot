// The share card and its View Details dialog, as pure functions (docs/share-plan.md D7, D8, D10, D14; slice S3): the
// card's status for one `stage_template` call, the "N of M memories" line, which lint warning sits on which row or field,
// the removed ids and the body Publish sends. No React, no DOM, no fetch: the component and the tests share these.
//
// Everything here reads the server's `GET /api/bots/:slug/share` only. The model's chat text (its tool arguments, the
// sentences it wrote about the template) is never an input: a draft's card says what the server stored, nothing else.
//
// The wire types mirror `src/web/share-api.ts` (the browser bundle must not import server code).

/** One memory a draft carries: the note's id (as the server copied it) and its text. */
export type ShareMemory = { id: string; text: string };

/** What the bot staged (D6): the template's fields, the call that staged it, and the hash Publish is checked against. */
export type ShareDraft = {
	draftId: string;
	/** The id of the `stage_template` call: the card in the timeline is matched to its draft with it (D7). */
	callId: string;
	/** Epoch ms the draft was staged. */
	at: number;
	name: string;
	description: string;
	instructions: string;
	memories: ShareMemory[];
	/** How many of the bot's own notes the draft leaves out. */
	leftOut: number;
	/** SHA-256 over the draft as staged (what Publish sends; a mismatch is a 409, D8). */
	contentHash?: string;
};

/** What is live under a link (D4): immutable, replaced in place by Update. */
export type SharePublished = {
	linkId: string;
	/** The link itself; absent when no public address is configured (then there is nothing to copy). */
	url?: string;
	publishedAt: number;
	updatedAt: number;
	/** What the live snapshot holds (the server reads it from the snapshot, not from the draft, which may have moved on). */
	name?: string;
	description?: string;
	memoryCount?: number;
};

/** What a warning is about: the server's "might be personal" lint kinds (D10). */
export type ShareWarningKind = "email" | "phone" | "url" | "path" | "handle" | "digits" | "fact";

/** One "might be personal" warning: about a memory (`memoryId`) or about a field of the draft (`field`). */
export type ShareWarning = {
	kind: ShareWarningKind;
	/** The matching text, so the person can see what to remove. */
	sample: string;
	memoryId?: string;
	field?: "name" | "description" | "instructions";
};

/** `GET /api/bots/:slug/share` (and what Publish, Update and Delete answer with). */
export type ShareState = {
	draft?: ShareDraft;
	published?: SharePublished;
	/** `PI_BOT_PUBLIC_URL` is set: Publish has an address to put in a link (D1). */
	publicUrlConfigured: boolean;
	warnings: ShareWarning[];
};

/** The body Publish and Update send (D8): the draft, exactly which memories to leave out, and the hash it was reviewed at. */
export type SharePublishBody = {
	draftId: string;
	removedMemoryIds: string[];
	contentHash: string;
	/** What the owner typed in View Details; absent means no byline (D14). */
	author?: string;
};

/** The card's three states (D7). */
export type ShareStatus = "staged" | "published" | "replaced";

/** The status badge's words. */
export const STATUS_TEXT: Record<ShareStatus, string> = {
	staged: "Staged",
	published: "Published",
	replaced: "Replaced by a newer draft",
};

/** Why Publish is disabled without a public address (D1): the same sentence on the card and in the dialog. */
export const PUBLIC_URL_HINT =
	"Set PI_BOT_PUBLIC_URL to publish a link — you can still download the file";

/** Why Publish or Update was refused with a 409 (docs/share-plan.md D1, D8: the card reads `reason`). */
export type ShareRefusal = "no-public-url" | "already-published" | "stale-draft" | "not-published";

/** What a 409 `stale-draft` says: the draft was re-staged (or published elsewhere) since this dialog read it. */
export const STALE_DRAFT = "The draft changed — reopen it to see the latest";

/**
 * The sentence a 409's `reason` earns. The two the person can act on are the plan's own words; the rest (a link that
 * already exists, a link there is nothing to update) are stated plainly, and an unknown reason falls back to the stale
 * draft sentence — the card then re-reads the share state, which is right for every refusal.
 */
export function refusalText(reason: string | undefined): string {
	switch (reason) {
		case "no-public-url":
			return PUBLIC_URL_HINT;
		case "already-published":
			return "This template is already published — use Update to change it.";
		case "not-published":
			return "This template isn't published yet.";
		default:
			return STALE_DRAFT;
	}
}

/** The one plain line under a lint warning ("this might be personal"), by kind. */
export const WARNING_TEXT: Record<ShareWarningKind, string> = {
	email: "Looks like an email address",
	phone: "Looks like a phone number",
	url: "Looks like a web address",
	path: "Looks like a file path",
	handle: "Looks like a handle",
	digits: "Looks like a long number",
	fact: "Mentions something you told all your bots",
};

/** A warning's sentence: its kind in plain words, plus the bit of text it matched. */
export function warningText(warning: ShareWarning): string {
	const kind = WARNING_TEXT[warning.kind] ?? "This might be personal";
	return warning.sample ? `${kind} (“${warning.sample}”)` : kind;
}

/**
 * Is this draft what the link serves? A publish records when it happened (`updatedAt`): a draft staged at or before it is
 * what the owner published, a draft staged after it is not live yet. The server keeps the draft after a publish, so the
 * card tells the two apart with this and nothing else — no model text, no guess about the hashes.
 */
export function draftIsLive(draft: ShareDraft, published: SharePublished | undefined): boolean {
	return published !== undefined && published.updatedAt >= draft.at;
}

/**
 * What the card of the `stage_template` call `callId` is: `undefined` = no card (nothing was staged, so the call's card
 * cannot say anything the server confirms), `"replaced"` = a newer draft exists (D7: only the latest can be published).
 */
export function shareStatus(share: ShareState, callId: string): ShareStatus | undefined {
	const draft = share.draft;
	if (!draft) return undefined;
	if (draft.callId !== callId) return "replaced";
	return draftIsLive(draft, share.published) ? "published" : "staged";
}

/**
 * Staged while published (docs/share-plan.md slice S6): a link exists and the newest draft is newer than what it serves, so
 * the card offers **Update link** (`PUT …/share`) instead of Publish — which the server would refuse with 409
 * `already-published` (D8). True only when both come from the server: no link, no update.
 */
export function draftIsNewer(draft: ShareDraft, published: SharePublished | undefined): boolean {
	return published !== undefined && !draftIsLive(draft, published);
}

/** Why the Context text is not in the details dialog: the GET shape carries no full snapshot (S3's shape, D7). */
export const DETAILS_OPEN_HINT =
	"The shared copy's instructions and memories are not in the app's share state — open the link to read them.";

/** What the header's View template details shows (docs/share-plan.md "What Grok does", slice S6). */
export type PublishedDetails = {
	/** The dialog's template: the live draft's own text when the draft IS what the link serves, else the snapshot's fields. */
	template: {
		value: Record<string, unknown>;
		name: string;
		description: string;
		instructions: string;
		memories: { text: string }[];
		author?: string;
		updatedAt?: string;
	};
	/** "3 memories in the shared copy" — the server's own count of the immutable snapshot (D4). */
	countLine: string;
	/** Present when the Context text is not available: shown instead of the instructions and the memories. */
	missingContext?: string;
	/** A live draft whose memory list differs from the snapshot's count (removals at publish time, D8). */
	note?: string;
};

/**
 * The published template as the header's View template details shows it: the name, the description, the memory count and
 * "Last updated" come from the server's `published` (the immutable snapshot), and the full text only when the newest draft
 * is the one the link serves — otherwise the dialog says the text is not in the share state rather than inventing it.
 */
export function publishedDetails(share: ShareState | undefined): PublishedDetails | undefined {
	const published = share?.published;
	if (!published) return undefined;
	const count = published.memoryCount ?? 0;
	const countLine = `${count} ${count === 1 ? "memory" : "memories"} in the shared copy`;
	const updatedAt = isoDate(published.updatedAt);
	const draft = share.draft;
	if (draft === undefined || !draftIsLive(draft, published)) {
		return {
			template: {
				value: {},
				name: published.name ?? "",
				description: published.description ?? "",
				instructions: "",
				memories: [],
				...(updatedAt ? { updatedAt } : {}),
			},
			countLine,
			missingContext: DETAILS_OPEN_HINT,
		};
	}
	return {
		template: {
			value: {},
			name: draft.name,
			description: draft.description,
			instructions: draft.instructions,
			memories: draft.memories.map((memory) => ({ text: memory.text })),
			...(updatedAt ? { updatedAt } : {}),
		},
		countLine,
		...(draft.memories.length === count
			? {}
			: {
					note: `The shared copy has ${count === 1 ? "1 memory" : `${count} memories`}; this draft lists ${draft.memories.length}.`,
				}),
	};
}

/** "3 of 10 memories will be shared" — how many of the draft's memories the link would carry. */
export function memoriesLabel(kept: number, total: number): string {
	const word = total === 1 ? "memory" : "memories";
	return `${kept} of ${total} ${word} will be shared`;
}

/** The lint notes about one memory, joined for its row ("" when it has none). */
export function memoryNote(
	warnings: readonly ShareWarning[],
	memoryId: string,
): string | undefined {
	const about = warnings.filter((warning) => warning.memoryId === memoryId);
	return about.length === 0 ? undefined : about.map(warningText).join(" · ");
}

/** The lint notes about one field of the draft (name, description, instructions). */
export function fieldNote(
	warnings: readonly ShareWarning[],
	field: "name" | "description" | "instructions",
): string | undefined {
	const about = warnings.filter((warning) => warning.field === field);
	return about.length === 0 ? undefined : about.map(warningText).join(" · ");
}

/**
 * The draft's memories with their lint note, in the draft's own order (what View Details lists).
 */
export function memoryRows(share: ShareState): { id: string; text: string; note?: string }[] {
	const memories = share.draft?.memories ?? [];
	return memories.map((memory) => {
		const note = memoryNote(share.warnings, memory.id);
		return { id: memory.id, text: memory.text, ...(note ? { note } : {}) };
	});
}

/**
 * The ids Publish leaves out, in the draft's order, and only ones the draft has: what the checkbox state means as a body
 * field. An id the draft no longer carries (a re-staged draft) is dropped rather than sent.
 */
export function removedIds(memories: readonly ShareMemory[], removed: readonly string[]): string[] {
	const set = new Set(removed);
	return memories.filter((memory) => set.has(memory.id)).map((memory) => memory.id);
}

/** How many memories of the draft stay in. */
export function keptCount(memories: readonly ShareMemory[], removed: readonly string[]): number {
	return memories.length - removedIds(memories, removed).length;
}

/** The body of Publish (and Update), from what the person chose in View Details. */
export function publishPayload(input: {
	draft: Pick<ShareDraft, "draftId" | "memories" | "contentHash">;
	/** The memory ids the person removed in the dialog ([] when Publish came from the card). */
	removed: readonly string[];
	/** The author typed in the dialog; blank means no byline (D14). */
	author?: string;
}): SharePublishBody {
	const author = (input.author ?? "").trim();
	return {
		draftId: input.draft.draftId,
		removedMemoryIds: removedIds(input.draft.memories, input.removed),
		contentHash: input.draft.contentHash ?? "",
		...(author === "" ? {} : { author }),
	};
}

/** The downloadable template file of a draft (a plain `<a download>`; also the only way out without a public address). */
export function draftFileHref(slug: string, removed: readonly string[] = []): string {
	const path = `/api/bots/${encodeURIComponent(slug)}/share/draft.json`;
	return removed.length === 0
		? path
		: `${path}?removed=${removed.map(encodeURIComponent).join(",")}`;
}

/** A stored timestamp as the byline's date text (an ISO string the dialog's `templateByline` formats). */
function isoDate(at: number | undefined): string | undefined {
	return at === undefined ? undefined : new Date(at).toISOString();
}

/**
 * The draft as the details dialog shows it (the S1 `TemplatePreview` shape): the draft's own text, its memories, and the
 * byline — the author the owner typed (D14: never a memory, never prefilled), and the moment the content last changed
 * (the publish for a live link, the staging before that).
 */
export function draftPreview(
	share: ShareState,
	status: ShareStatus,
	author?: string,
): {
	value: Record<string, unknown>;
	name: string;
	description: string;
	instructions: string;
	memories: { text: string }[];
	author?: string;
	updatedAt?: string;
} {
	const draft = share.draft;
	const published = status === "published" ? share.published : undefined;
	const byline = (author ?? "").trim();
	const updatedAt = published ? isoDate(published.updatedAt) : isoDate(draft?.at);
	return {
		value: {},
		name: draft?.name ?? "",
		description: draft?.description ?? "",
		instructions: draft?.instructions ?? "",
		memories: (draft?.memories ?? []).map((memory) => ({ text: memory.text })),
		...(byline === "" ? {} : { author: byline }),
		...(updatedAt ? { updatedAt } : {}),
	};
}
