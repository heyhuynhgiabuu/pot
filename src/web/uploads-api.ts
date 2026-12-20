// HTTP handler of the files the owner attaches to a message (attach-files slice 7a, docs/attach-files-plan.md). The
// sanitizing, sniffing, streaming, and symlink-safe write are in core/uploads.ts; this file is the HTTP shape.
import type { IncomingMessage } from "node:http";
import type { BotHarness } from "../core/harness.ts";
import { saveUploadStream, UploadError } from "../core/uploads.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

function parseContentLength(header: string | undefined): number | undefined {
	if (header === undefined) return undefined;
	const trimmed = header.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new HttpError(400, "invalid Content-Length", { Connection: "close" });
	}
	const value = Number(trimmed);
	if (!Number.isSafeInteger(value)) {
		throw new HttpError(400, "invalid Content-Length", { Connection: "close" });
	}
	return value;
}

/**
 * `POST /api/bots/:slug/uploads?name=<encoded name>` (raw streamed body: up to 100 MiB for sniffed playable
 * video/audio, 20 MiB for everything else and forced-attachment names; 413 over the cap without buffering the whole
 * file in RAM): store the bytes in the bot's workspace as `uploads/<utcstamp>-<rand4>-<safe name>`.
 * 404 unknown bot (before the body is read); 400 invalid Content-Length; 409 when `uploads/` is not a plain folder or
 * was swapped while writing. 201 → `{ path, name, size }`.
 */
export async function uploadApi(
	bot: BotHarness,
	slug: string,
	req: IncomingMessage,
	url: URL,
): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug); // 404 first
	const declaredLength = parseContentLength(req.headers["content-length"]);
	try {
		const saved = await saveUploadStream(
			bot.workspaceFor(record.slug),
			url.searchParams.get("name") ?? "",
			req,
			{
				declaredLength,
				contentType: req.headers["content-type"],
				now: () => bot.now(),
			},
		);
		return { status: 201, json: saved };
	} catch (error) {
		if (error instanceof UploadError) {
			if (error.problem === "too-large") {
				throw new HttpError(413, error.message, { Connection: "close" });
			}
			throw new HttpError(409, error.message, { Connection: "close" });
		}
		throw error;
	}
}
