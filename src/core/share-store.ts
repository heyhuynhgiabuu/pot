// Share storage (M6, docs/share-plan.md D6/D10/D11, slices S2/S3): what a bot has staged for sharing, the index of
// published links, and the "might be personal" lint the card shows. Same split as rooms-store.ts / routine-store.ts: this
// module never imports bots.ts, so bots.ts can drop a deleted bot's share doc in its own commit.
//
//   - `pibot.share`        session doc family keyed by bot slug { draft?, published?, next } (a family cannot be listed).
//                          `next` is the per-bot `d<n>` counter of draft ids. Only the user's own API calls (share-publish.ts)
//                          write `published`; the `stage_template` tool never does (D8).
//   - `pibot.share-links`  session doc { [linkId]: slug } (D11): one map from a public link to its bot, because a family
//                          cannot be listed. share-publish.ts adds an entry when a template is published and removes it
//                          when the link is turned off or the bot is deleted.
//
// Why a draft names its tool task and call: a `stage_template` rerun after a crash must find its own draft (`task`, like
// MemoryNote.task) and a card in the chat finds the draft its call staged (`callId`, D7).
//
// What a draft becomes as a template file, and the content hash Publish is checked against, live in share-template.ts: that
// needs bot-template.ts, which imports bots.ts, which imports this module (a value import here would close the cycle).

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DocumentReader, Tx } from "@earendil-works/pi-durable";
import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

const ctx = BACKGROUND_CONTEXT;

/** One note a draft carries: the stored note's id and its text, copied from the bot's memory doc by the server. */
export type ShareMemory = { id: string; text: string };

/** What `stage_template` staged: the template's own fields plus what the card needs (D6, D7). */
export type ShareDraft = {
	/** `d1`, `d2`… per bot; a newer stage replaces the older draft. */
	draftId: string;
	/** The id of the model's `stage_template` call, so its card finds this draft rather than a newer one. */
	callId: string;
	/** Epoch ms (the harness clock). */
	at: number;
	name: string;
	description: string;
	instructions: string;
	memories: ShareMemory[];
	/** How many of the bot's own notes the draft does not carry. */
	leftOut: number;
	/** The `stage_template` tool task that staged it (replay dedupe, never rendered). */
	task: number;
};

/**
 * A published link (D4): the immutable template the public listener serves. Written by share-publish.ts only.
 * `snapshot` is the exact text of the template file (`serializeTemplate`), stored so what a link serves cannot drift with
 * the draft, with a later stage, or with this build's serializer. Update replaces it under the same `linkId` (new
 * `updatedAt`, `publishedAt` unchanged); Delete drops the link and the index entry.
 */
export type SharePublished = {
	linkId: string;
	snapshot: string;
	publishedAt: number;
	updatedAt: number;
};

export type Share = {
	slug: string;
	draft?: ShareDraft;
	published?: SharePublished;
	/** The next draft id number (`d<next>`). */
	next: number;
};

/** `linkId` → bot slug: the only way the public listener maps a link back to a bot (D11). */
export type ShareLinkIndex = Record<string, string>;

// A share doc is a few KB at most and changes per staging: a fresh base every 16 deltas keeps replay short.
const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

/** What bot `slug` has staged or published. Never written until a bot stages something. */
export const ShareDoc = defineDocFamily<Share, string>({
	kind: "pibot.share",
	version: 1,
	scope: "session",
	family: true,
	initial: (slug) => ({ slug, next: 1 }),
	checkpointWhen,
});

/** Every published link of the install, `{ [linkId]: slug }`. */
export const ShareLinksDoc = defineDoc<ShareLinkIndex>({
	kind: "pibot.share-links",
	version: 1,
	scope: "session",
	initial: () => ({}),
	checkpointWhen,
});

/** Bot `slug`'s share doc, or undefined when it never staged anything. */
export async function readShare(
	read: DocumentReader,
	slug: string,
): Promise<Readonly<Share> | undefined> {
	return read.snapshot(ShareDoc, slug, ctx);
}

/**
 * Inside the commit that deletes bot `slug` (bots.ts): drop its share doc and every link that points at it, so a later
 * bot with the same slug starts with nothing staged (D4: deleting the bot revokes its link).
 */
export async function removeShare(tx: Tx, slug: string): Promise<void> {
	await tx.retireDoc(ShareDoc, slug);
	const links = await tx.doc(ShareLinksDoc);
	for (const [linkId, owner] of Object.entries(links)) if (owner === slug) delete links[linkId];
}

// ── The "might be personal" lint (D10) ─────────────────────────────────────────────────────────────────────────

/** What a warning is about. Every one of them warns; none of them blocks publishing. */
export type ShareWarningKind = "email" | "phone" | "url" | "path" | "handle" | "digits" | "fact";

/**
 * One "this might be personal" warning about a draft. `memoryId` names the draft memory it came from, `field` the
 * draft's own text field; `sample` is the matching text (at most `WARNING_SAMPLE_CHARS`), so the user can see what to
 * remove.
 */
export type ShareWarning = {
	kind: ShareWarningKind;
	sample: string;
	memoryId?: string;
	field?: "name" | "description" | "instructions";
};

/** Longest piece of matching text a warning quotes. */
export const WARNING_SAMPLE_CHARS = 60;
/**
 * Shortest run of a user fact that counts as quoting it: a fact about the user (`pibot.user`) must not reach a shared
 * template, and 12 characters is long enough to mean something and short enough to catch a reworded copy.
 */
export const FACT_MATCH_CHARS = 12;

/** A slash path that names this machine: `/workspace` (the sandbox) or `/Users` (this computer). */
const ABS_PATH = /\/(?:workspace|Users)\b/u;
/** At least 9 digits in a row: account, card and phone numbers without separators, ids. */
const DIGIT_RUN = /\d{9,}/u;
/** A phone number candidate: a `+` number, or 3+ digit groups of 2–4 digits separated by a space, dot or dash. */
const PHONE = /(?:\+\d[\d\s().-]{6,}\d|\d{1,4}(?:[ .-]\d{2,4}){2,})/u;
/**
 * What the phone matcher also catches and a template is full of: a date (`2026-11-19`, `19.11.2026`) and a version
 * (`1.2.3`). Reported as a phone number they would bury the real warnings, so those candidates are skipped.
 */
const DATE_LIKE = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/u;
const VERSION_LIKE = /^\d+(?:\.\d+){2,}$/u;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/u;
const URL_LIKE = /(?:https?:\/\/|www\.)[^\s<>"'`]+/iu;
/** `@handle` (not an e-mail's `@`, which the e-mail matcher reports first). */
const HANDLE = /(?:^|[^\p{L}\p{N}_.+-])@[\p{L}\p{N}_]{2,}/u;

/** The matchers in reporting order, with the kind each one means. */
const MATCHERS: readonly { kind: ShareWarningKind; pattern: RegExp }[] = [
	{ kind: "email", pattern: EMAIL },
	{ kind: "phone", pattern: PHONE },
	{ kind: "url", pattern: URL_LIKE },
	{ kind: "path", pattern: ABS_PATH },
	{ kind: "handle", pattern: HANDLE },
	{ kind: "digits", pattern: DIGIT_RUN },
];

/** `text` shortened for a warning's `sample`. */
function sample(text: string): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length > WARNING_SAMPLE_CHARS ? `${flat.slice(0, WARNING_SAMPLE_CHARS)}…` : flat;
}

/**
 * The first `FACT_MATCH_CHARS` characters of a user fact that appear in `text` (any letter case), or undefined: a
 * template must not quote what the bot was told about the person. Any longer quotation contains such a window, so the
 * windows alone are enough; a window that is all whitespace cannot appear in cleaned text and is skipped.
 */
function factIn(text: string, facts: readonly string[]): string | undefined {
	const hay = text.toLowerCase();
	for (const fact of facts) {
		const needle = fact.toLowerCase();
		for (let start = 0; start + FACT_MATCH_CHARS <= needle.length; start++) {
			const window = needle.slice(start, start + FACT_MATCH_CHARS);
			if (window.trim() === "") continue;
			const at = hay.indexOf(window);
			if (at >= 0) return sample(text.slice(at, at + FACT_MATCH_CHARS + 8));
		}
	}
	return undefined;
}

/** Every candidate `pattern` matches in `text`, in order (the pattern may need to be global). */
function matches(pattern: RegExp, text: string): string[] {
	const global = new RegExp(pattern.source, `${pattern.flags.replace(/g|y/gu, "")}g`);
	return [...text.matchAll(global)].map((match) => match[0]);
}

/**
 * The text of `kind`'s first real match: a phone candidate that is a date or a version is not one.
 */
function firstMatch(pattern: RegExp, kind: ShareWarningKind, text: string): string | undefined {
	for (const match of matches(pattern, text)) {
		if (kind !== "phone") return match;
		if (DATE_LIKE.test(match) || VERSION_LIKE.test(match)) continue;
		return match;
	}
	return undefined;
}

/** Every warning about one piece of text, at most one per kind (the first match). */
function scan(
	text: string,
	facts: readonly string[],
): { kind: ShareWarningKind; sample: string }[] {
	const found: { kind: ShareWarningKind; sample: string }[] = [];
	for (const { kind, pattern } of MATCHERS) {
		const match = firstMatch(pattern, kind, text);
		if (match !== undefined) found.push({ kind, sample: sample(match) });
	}
	const fact = factIn(text, facts);
	if (fact !== undefined) found.push({ kind: "fact", sample: fact });
	return found;
}

/**
 * The "might be personal" warnings about a draft (D10): e-mails, phone numbers, URLs, `/workspace` and `/Users` paths,
 * `@handles`, runs of 9+ digits and any `FACT_MATCH_CHARS`-character run of a user fact, over every field a recipient
 * would read — the name, the description, the instructions and each memory. Computed server-side from stored state;
 * warnings warn, they never block.
 */
export function lintShare(
	draft: Pick<ShareDraft, "name" | "description" | "instructions" | "memories">,
	facts: readonly string[],
): ShareWarning[] {
	const warnings: ShareWarning[] = [];
	// The name and the description are on the card and in the published file: a handle in the name leaks like any other.
	for (const field of ["name", "description", "instructions"] as const)
		for (const found of scan(draft[field], facts)) warnings.push({ ...found, field });
	for (const memory of draft.memories)
		for (const found of scan(memory.text, facts)) warnings.push({ ...found, memoryId: memory.id });
	return warnings;
}
