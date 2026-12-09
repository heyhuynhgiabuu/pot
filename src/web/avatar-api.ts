// HTTP handlers of the uploaded avatar picture (info pane slice 5a, docs/info-pane-plan.md): `PUT` stores it, `GET`
// serves it back. The registry decides what exists (`avatarImage`); the sniffing and the storage live in core/bots.ts.
import type { IncomingMessage, ServerResponse } from "node:http";
import { AvatarImageError, type AvatarImageType } from "../core/avatar-image.ts";
import { readBotAvatarImage, setBotAvatarImage } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import type { ApiResult } from "./api.ts";
import { botDto, resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

const TYPES: readonly string[] = ["image/png", "image/webp"];

/**
 * `PUT /api/bots/:slug/avatar` (raw body, `Content-Type: image/png` or `image/webp`): store the bytes as the bot's
 * avatar picture. 404 unknown bot (before the body is read), 415 for another declared type, for bytes that are not a PNG
 * or a still WebP, or when they are not the declared type, 413 over 512 KiB, 400 for a damaged header or a side outside
 * 1…512 px. Returns `{bot}` like `PATCH /api/bots/:slug`, with the new `avatarImage` version.
 */
export async function putAvatarApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	readBody: () => Promise<Buffer>,
): Promise<ApiResult> {
	await resolveBot(bot, slug); // 404 first
	const declared = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	if (!TYPES.includes(declared))
		throw new HttpError(415, "Content-Type must be image/png or image/webp");
	const bytes = await readBody();
	try {
		const record = await setBotAvatarImage(bot, slug, bytes, declared as AvatarImageType);
		return { status: 200, json: { bot: await botDto(bot, record) } };
	} catch (error) {
		if (error instanceof AvatarImageError)
			throw new HttpError(
				error.problem === "too-large" ? 413 : error.problem === "invalid" ? 400 : 415,
				error.message,
			);
		if (error instanceof Error && /^unknown bot /.test(error.message))
			throw new HttpError(404, error.message); // deleted while this request waited for the slug
		throw error;
	}
}

/**
 * `GET /api/bots/:slug/avatar?v=<version>` (HEAD: no body): the stored picture, 404 unless the bot has one in the
 * registry. Writes its own response. The type is read again from the bytes; the CSP and `sandbox` keep a picture that
 * is somehow not an image from running anything. `v` equal to the stored version = a URL that never changes its bytes,
 * so it is cached for a year; anything else revalidates through the ETag.
 */
export async function getAvatarApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
): Promise<undefined> {
	await resolveBot(bot, slug); // 404 first
	const image = await readBotAvatarImage(bot, slug);
	if (!image) throw new HttpError(404, "this bot has no uploaded picture");
	const etag = `"${image.version}"`;
	const headers = {
		"Content-Type": image.type,
		"Content-Security-Policy": "default-src 'none'; sandbox",
		ETag: etag,
		"Cache-Control":
			url.searchParams.get("v") === image.version
				? "private, max-age=31536000, immutable"
				: "private, no-cache",
	};
	if (req.headers["if-none-match"] === etag) {
		res.writeHead(304, headers);
		res.end();
		return undefined;
	}
	res.writeHead(200, { ...headers, "Content-Length": image.bytes.length });
	res.end(req.method === "HEAD" ? undefined : image.bytes);
	return undefined;
}
