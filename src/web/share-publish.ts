// Publish, Update, Delete and the draft download of a share (docs/share-plan.md D1, D4, D8, D11, D12, D14, slice S3): the
// ONLY places that write `ShareDoc.published` and the `pibot.share-links` index. The `stage_template` tool has no such
// action and no way to reach these routes (they are HTTP + session cookie + Origin + JSON only), so nothing the model can
// do makes a template public (D8). Every write is one commit: the bot's share doc, the index entry and the checks that
// decide them — so a double-click can yield only one link (the second commit sees `published` and answers 409
// `already-published`), and a Delete or bot deletion cannot half-apply (D4).
//
// The body of Publish and Update is `{ draftId, removedMemoryIds, contentHash, author? }`: `contentHash` is the draft's own
// hash as `GET /api/bots/:slug/share` reported it (`draftContentHash`), which guards against a re-stage between the moment
// the owner reviewed the draft and the moment they pressed the button (D8, refined in S3: the hash covers the draft, not
// the published file, because the browser cannot recompute what a removal does to a file it never builds).

import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	BOT_TEMPLATE_AUTHOR_MAX,
	type BotTemplate,
	cleanLine,
	parseTemplate,
	serializeTemplate,
} from "../core/bot-template.ts";
import { withBotLock } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import { StageTemplateError, stageBotTemplate } from "../core/share.ts";
import { readShare, ShareDoc, type ShareDraft, ShareLinksDoc } from "../core/share-store.ts";
import { draftContentHash, draftTemplate } from "../core/share-template.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";
import { type ShareOptions, shareStateFor } from "./share-api.ts";

const ctx = BACKGROUND_CONTEXT;

/** A fresh public link id: `randomBytes(18)` base64url = 24 characters, 144 bits (D3's strict pattern). */
export function newLinkId(): string {
	return randomBytes(18).toString("base64url");
}

/** The body Publish and Update carry, already validated and cleaned. */
type PublishInput = {
	draftId: string;
	removedMemoryIds: string[];
	contentHash: string;
	/** Present only when the owner typed a name (D14: never filled by the server, never read from memory). */
	author?: string;
};

/** A body field that must be a string: 400 with plain words, never a 500. */
function requiredString(body: Record<string, unknown>, field: string): string {
	const value = body[field];
	if (typeof value !== "string") throw new HttpError(400, `"${field}" must be a string`);
	return value;
}

/** `author`: absent or blank = no byline; otherwise one clean line, at most `BOT_TEMPLATE_AUTHOR_MAX` characters. */
function wantedAuthor(body: Record<string, unknown>): string | undefined {
	const value = body.author;
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new HttpError(400, '"author" must be a string');
	const author = cleanLine(value);
	if (author === "") return undefined; // a blank name is no name (D14), not a refusal
	if (author.length > BOT_TEMPLATE_AUTHOR_MAX)
		throw new HttpError(400, `"author" is longer than ${BOT_TEMPLATE_AUTHOR_MAX} characters`);
	return author;
}

/** The draft id, the ids to leave out and the hash the owner reviewed. */
function publishInput(body: Record<string, unknown>): PublishInput {
	const draftId = requiredString(body, "draftId").trim();
	if (draftId === "") throw new HttpError(400, '"draftId" must not be empty');
	const raw = body.removedMemoryIds;
	if (!Array.isArray(raw))
		throw new HttpError(400, '"removedMemoryIds" must be a list of memory ids');
	const removedMemoryIds: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string")
			throw new HttpError(400, '"removedMemoryIds" must be a list of memory ids');
		removedMemoryIds.push(entry);
	}
	// Any string is compared as given against the recomputed hash: one that does not match — a stale one, a truncated
	// one, an empty one — is the same refusal (`stale-draft`), so the card always gets the reason it can act on.
	const contentHash = requiredString(body, "contentHash");
	const author = wantedAuthor(body);
	return { draftId, removedMemoryIds, contentHash, ...(author === undefined ? {} : { author }) };
}

/** A 409 with the machine-readable reason the card reads (`no-public-url`, `already-published`, `stale-draft`,
 * `not-published`). */
function conflict(reason: string, error: string): ApiResult {
	return { status: 409, json: { error, reason } };
}

/**
 * The template the draft becomes: the draft minus the memories the owner removed, the author when one was typed, and
 * `updatedAt` = now (D12). `parseTemplate` is the gate (D12's caps, cleaning and the 64 KiB limit); its result is what is
 * stored, so the snapshot a link serves is exactly a file the recipient could import.
 */
function finalTemplate(
	draft: ShareDraft,
	removed: ReadonlySet<string>,
	author: string | undefined,
	at: number,
): ReturnType<typeof parseTemplate> {
	const built: BotTemplate = {
		...draftTemplate(draft),
		memories: draft.memories
			.filter((memory) => !removed.has(memory.id))
			.map((memory) => ({ text: memory.text })),
		...(author === undefined ? {} : { author }),
		updatedAt: new Date(at).toISOString(),
	};
	return parseTemplate(built);
}

/**
 * The checks and the template build shared by Publish and Update, inside the caller's commit: the current draft, its hash,
 * and that every removed id is a memory of it. Returns the serialized snapshot, or the refusal to answer with.
 */
function snapshotFor(
	draftId: string,
	input: PublishInput,
	draft: ShareDraft | undefined,
	at: number,
): { snapshot: string } | { refusal: ApiResult } {
	if (!draft || draft.draftId !== draftId)
		return {
			refusal: conflict(
				"stale-draft",
				"The draft changed since the card was opened: reopen it and try again.",
			),
		};
	if (draftContentHash(draft) !== input.contentHash)
		return {
			refusal: conflict(
				"stale-draft",
				"The draft changed since the card was opened: reopen it and try again.",
			),
		};
	const known = new Set(draft.memories.map((memory) => memory.id));
	for (const id of input.removedMemoryIds) {
		if (!known.has(id))
			throw new HttpError(
				400,
				`"removedMemoryIds" names ${JSON.stringify(id)}, which this draft does not carry`,
			);
	}
	const parsed = finalTemplate(draft, new Set(input.removedMemoryIds), input.author, at);
	if (!parsed.ok) throw new HttpError(400, parsed.message);
	return { snapshot: serializeTemplate(parsed.template) };
}

function optionalString(body: Record<string, unknown>, field: string): string | undefined {
	const value = body[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new HttpError(400, `"${field}" must be a string`);
	return value;
}

function optionalStringList(body: Record<string, unknown>, field: string): string[] | undefined {
	const value = body[field];
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
		throw new HttpError(400, `"${field}" must be a list of strings`);
	return value as string[];
}

/**
 * `POST /api/bots/:slug/share/stage { name?, description?, instructions?, keepMemoryIds? }` → 201 with the GET shape:
 * stages a fresh template draft directly from the bot's server state (never publishes, D8).
 */
export async function stageShareApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
	options: ShareOptions,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	const name = optionalString(body, "name");
	const description = optionalString(body, "description");
	const instructions = optionalString(body, "instructions");
	const keepMemoryIds = optionalStringList(body, "keepMemoryIds");
	return withBotLock(bot.harness, slug, async () => {
		await resolveBot(bot, slug);
		try {
			await stageBotTemplate(bot.harness, slug, {
				...(name !== undefined ? { name } : {}),
				...(description !== undefined ? { description } : {}),
				...(instructions !== undefined ? { instructions } : {}),
				...(keepMemoryIds !== undefined ? { keepMemoryIds } : {}),
				now: bot.now,
			});
		} catch (error) {
			if (error instanceof StageTemplateError) throw new HttpError(400, error.message);
			throw error;
		}
		return { status: 201, json: await shareStateFor(bot, slug, options) };
	});
}

/**
 * `POST /api/bots/:slug/share/publish { draftId, removedMemoryIds, contentHash, author? }` → 201 with the GET shape: make
 * the draft public under a NEW link id. 409 `no-public-url` when `PI_BOT_PUBLIC_URL` is not configured (D1: there is no
 * address to put in a link; the file download still works), 409 `already-published` when a link exists (Update replaces
 * it), 409 `stale-draft` when the draft is gone, re-staged or its hash does not match, 400 for a removed id the draft does
 * not carry, an author that is not one line of at most 120 characters, or a template `parseTemplate` refuses (its 64 KiB
 * cap included). The snapshot, the link id and the index entry are one commit.
 */
export async function publishShareApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
	options: ShareOptions,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	if (options.publicUrl === undefined)
		return conflict(
			"no-public-url",
			"Set PI_BOT_PUBLIC_URL to publish a link — you can still download the file.",
		);
	const input = publishInput(body);
	return withBotLock(bot.harness, slug, async () => {
		await resolveBot(bot, slug); // 404 for a bot deleted while this request waited for the lock
		const outcome = await bot.harness.commit<ApiResult | undefined>(async (tx) => {
			const share = await tx.doc(ShareDoc, slug, slug);
			if (share.published)
				return conflict(
					"already-published",
					"This template is already published: use Update to change it.",
				);
			const at = bot.now();
			const built = snapshotFor(input.draftId, input, share.draft, at);
			if ("refusal" in built) return built.refusal;
			const linkId = newLinkId();
			share.published = { linkId, snapshot: built.snapshot, publishedAt: at, updatedAt: at };
			const links = await tx.doc(ShareLinksDoc);
			links[linkId] = slug;
			return undefined;
		}, ctx);
		if (outcome) return outcome;
		return { status: 201, json: await shareStateFor(bot, slug, options) };
	});
}

/**
 * `PUT /api/bots/:slug/share { draftId, removedMemoryIds, contentHash, author? }` → 200 with the GET shape: replace the
 * live snapshot under the SAME link id (D4), with a new `updatedAt` and the original `publishedAt`. 409 `not-published`
 * when there is no link yet (Publish makes one), the same `stale-draft` and 400 checks as Publish. Contrast with Delete +
 * Publish, which makes a NEW id (an old link stays dead).
 */
export async function updateShareApi(
	bot: BotHarness,
	slug: string,
	body: Record<string, unknown>,
	options: ShareOptions,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	const input = publishInput(body);
	return withBotLock(bot.harness, slug, async () => {
		await resolveBot(bot, slug); // 404 for a bot deleted while this request waited for the lock
		const outcome = await bot.harness.commit<ApiResult | undefined>(async (tx) => {
			const share = await tx.doc(ShareDoc, slug, slug);
			const published = share.published;
			if (!published) return conflict("not-published", "This template is not published yet.");
			const at = bot.now();
			const built = snapshotFor(input.draftId, input, share.draft, at);
			if ("refusal" in built) return built.refusal;
			share.published = {
				linkId: published.linkId,
				snapshot: built.snapshot,
				publishedAt: published.publishedAt,
				updatedAt: at,
			};
			return undefined;
		}, ctx);
		if (outcome) return outcome;
		return { status: 200, json: await shareStateFor(bot, slug, options) };
	});
}

/**
 * `DELETE /api/bots/:slug/share` → 200 with the GET shape: turn the public link off. The draft stays (the card can
 * publish it again), and publishing again later makes a NEW link id, so the old link stays dead (D4). 409
 * `not-published` when nothing is published. The share doc and the index entry change in one commit, so the public
 * listener never serves a link the index no longer has.
 */
export async function deleteShareApi(
	bot: BotHarness,
	slug: string,
	options: ShareOptions,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	return withBotLock(bot.harness, slug, async () => {
		await resolveBot(bot, slug); // 404 for a bot deleted while this request waited
		const outcome = await bot.harness.commit<ApiResult | undefined>(async (tx) => {
			const share = await tx.doc(ShareDoc, slug, slug);
			const published = share.published;
			if (!published) return conflict("not-published", "This template is not published yet.");
			delete share.published;
			const links = await tx.doc(ShareLinksDoc);
			if (links[published.linkId] === slug) delete links[published.linkId];
			return undefined;
		}, ctx);
		if (outcome) return outcome;
		return { status: 200, json: await shareStateFor(bot, slug, options) };
	});
}

/** A memory id in `?removed=`: the draft's own ids (`b1`, `b2`…), bounded before any lookup. */
const REMOVED_ID = /^[A-Za-z0-9_-]{1,40}$/;

/**
 * `GET /api/bots/:slug/share/draft.json?removed=b1,b3`: the staged draft as a template file the owner can hand over
 * themselves — the way out when there is no `PI_BOT_PUBLIC_URL` (D1). Writes its own response: the exact bytes of
 * `serializeTemplate` (`application/json; charset=utf-8`, `Content-Disposition: attachment; filename="<slug>.bot.json"`,
 * `no-store`, which `setSecurityHeaders` already set). 404 when nothing is staged, 400 for a `?removed=` id the draft does
 * not carry. The removals are the same ones Publish takes: a file built here is the file the link would serve.
 */
export async function draftFileApi(
	bot: BotHarness,
	slug: string,
	res: ServerResponse,
	url: URL,
	head: boolean,
): Promise<undefined> {
	await resolveBot(bot, slug); // 404 first
	const raw = url.searchParams.get("removed");
	const wanted =
		raw === null || raw.trim() === ""
			? []
			: raw
					.split(",")
					.map((entry) => entry.trim())
					.filter((entry) => entry !== "");
	for (const id of wanted) {
		if (!REMOVED_ID.test(id))
			throw new HttpError(400, `"removed" names ${JSON.stringify(id)}, which is not a memory id`);
	}
	const share = await readShare(bot.harness, slug);
	const draft = share?.draft;
	if (!draft) throw new HttpError(404, "this bot has not staged a template");
	const known = new Set(draft.memories.map((memory) => memory.id));
	for (const id of wanted) {
		if (!known.has(id))
			throw new HttpError(
				400,
				`"removed" names ${JSON.stringify(id)}, which this draft does not carry`,
			);
	}
	const removed = new Set(wanted);
	const file: BotTemplate = {
		...draftTemplate(draft),
		memories: draft.memories
			.filter((memory) => !removed.has(memory.id))
			.map((memory) => ({ text: memory.text })),
	};
	const text = serializeTemplate(file);
	res.writeHead(200, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Disposition": `attachment; filename="${slug}.bot.json"`,
		"Cache-Control": "no-store",
		"Content-Length": Buffer.byteLength(text, "utf8"),
	});
	res.end(head ? undefined : text);
	return undefined;
}
