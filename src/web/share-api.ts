// `GET /api/bots/:slug/share` (docs/share-plan.md D6/D7/D10, slices S2/S3): what the bot has staged for sharing, what is
// published under a link, read from server state only — never from model text — plus the server-side "might be personal"
// lint the card shows before the user publishes. Reads only: publishing, updating and deleting a template are the user's
// own calls (D8, share-publish.ts); serving the link is the public listener (public-app.ts, slice S4).
// `publicUrlConfigured` says whether Publish can work at all (D1: no `PI_BOT_PUBLIC_URL` → Publish is disabled with an explanation); `published.url` is the link itself
// and is absent when no address is configured, since there is nothing to copy then.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type BotTemplate, parseTemplate } from "../core/bot-template.ts";
import type { BotHarness } from "../core/harness.ts";
import { UserMemoryDoc } from "../core/memory.ts";
import {
	lintShare,
	readShare,
	type ShareDraft,
	type SharePublished,
	type ShareWarning,
} from "../core/share-store.ts";
import { draftContentHash } from "../core/share-template.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";

const ctx = BACKGROUND_CONTEXT;

/**
 * A draft as the API shows it: the stored fields the card needs, `task` (the tool task) left out, plus `contentHash` —
 * the lowercase hex SHA-256 of the draft as a template with every memory and no author (`draftContentHash`). The card
 * sends it back with Publish and Update; the server recomputes it and refuses a mismatch with 409 `stale-draft`.
 */
export type ShareDraftDto = {
	draftId: string;
	callId: string;
	at: number;
	name: string;
	description: string;
	instructions: string;
	memories: { id: string; text: string }[];
	leftOut: number;
	contentHash: string;
};

/**
 * A published template as the API shows it (D4): the id the link carries, the link itself when there is a public
 * address, and what the immutable snapshot says — never the draft, which may have moved on since.
 */
export type SharePublishedDto = {
	linkId: string;
	/** `publicBaseUrl + "/t/" + linkId`; absent when no `PI_BOT_PUBLIC_URL` is configured (D1). */
	url?: string;
	publishedAt: number;
	updatedAt: number;
	name: string;
	description: string;
	memoryCount: number;
};

export type ShareDto = {
	draft?: ShareDraftDto;
	published?: SharePublishedDto;
	/** `PI_BOT_PUBLIC_URL` is set and is a usable http(s) URL: Publish has an address to put in a link. */
	publicUrlConfigured: boolean;
	/** "This might be personal" warnings about the draft (D10); [] when nothing is staged. Warnings never block. */
	warnings: ShareWarning[];
};

/** The `pibot.user` facts (every note text), the corpus the lint looks for a telling substring of (D10). */
async function userFacts(bot: BotHarness): Promise<string[]> {
	const doc = await bot.harness.snapshot(UserMemoryDoc, ctx);
	return (doc?.notes ?? []).map((note) => note.text);
}

/**
 * The template a stored snapshot holds. A snapshot is only ever written by share-publish.ts from a `parseTemplate` result,
 * so this parses on every read; a value this build cannot read (a corrupt doc, a newer format) shows as empty fields
 * rather than failing the whole card — the link itself keeps working through the public listener (S4).
 */
function snapshotTemplate(published: SharePublished): BotTemplate | undefined {
	let value: unknown;
	try {
		value = JSON.parse(published.snapshot);
	} catch {
		return undefined;
	}
	const parsed = parseTemplate(value);
	return parsed.ok ? parsed.template : undefined;
}

/** The link a published template is served at, or undefined when no `PI_BOT_PUBLIC_URL` is configured (D1). */
export function shareLinkUrl(publicUrl: string | undefined, linkId: string): string | undefined {
	return publicUrl === undefined ? undefined : `${publicUrl}/t/${linkId}`;
}

/** One published template as the API shows it. */
export function publishedDto(
	published: SharePublished,
	publicUrl: string | undefined,
): SharePublishedDto {
	const template = snapshotTemplate(published);
	const url = shareLinkUrl(publicUrl, published.linkId);
	return {
		linkId: published.linkId,
		...(url === undefined ? {} : { url }),
		publishedAt: published.publishedAt,
		updatedAt: published.updatedAt,
		name: template?.name ?? "",
		description: template?.description ?? "",
		memoryCount: template?.memories.length ?? 0,
	};
}

function draftDto(draft: ShareDraft): ShareDraftDto {
	return {
		draftId: draft.draftId,
		callId: draft.callId,
		at: draft.at,
		name: draft.name,
		description: draft.description,
		instructions: draft.instructions,
		memories: draft.memories.map((memory) => ({ id: memory.id, text: memory.text })),
		leftOut: draft.leftOut,
		contentHash: draftContentHash(draft),
	};
}

/** Where published links point, and whether there is such an address at all (D1). */
export type ShareOptions = { publicUrl?: string };

/**
 * The whole share state of bot `slug`, as `GET /api/bots/:slug/share` answers it and as Publish, Update and Delete
 * answer after their commit. 404 for an unknown bot.
 */
export async function shareStateFor(
	bot: BotHarness,
	slug: string,
	options: ShareOptions,
): Promise<ShareDto> {
	await resolveBot(bot, slug); // 404 first
	const share = await readShare(bot.harness, slug);
	return {
		publicUrlConfigured: options.publicUrl !== undefined,
		warnings: share?.draft ? lintShare(share.draft, await userFacts(bot)) : [],
		...(share?.draft ? { draft: draftDto(share.draft) } : {}),
		...(share?.published ? { published: publishedDto(share.published, options.publicUrl) } : {}),
	};
}

/**
 * `GET /api/bots/:slug/share` → `{ draft?, published?, publicUrlConfigured, warnings }`. 404 for an unknown bot.
 *
 * Everything comes from the share doc of the bot's slug and from the `pibot.user` facts, both read here; the model never
 * decides what the card says. The lint runs over the draft only: a published snapshot was reviewed and linted when it
 * was staged, and share-publish.ts re-reads the draft's own fields at publish time.
 */
export async function shareApi(
	bot: BotHarness,
	slug: string,
	options: ShareOptions,
): Promise<ApiResult> {
	return { status: 200, json: await shareStateFor(bot, slug, options) };
}
