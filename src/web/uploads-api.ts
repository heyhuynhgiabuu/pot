// HTTP handler of the files the owner attaches to a message (attach-files slice 7a, docs/attach-files-plan.md). The
// sanitizing and the symlink-safe write are in core/uploads.ts; this file is the HTTP shape.
import type { BotHarness } from "../core/harness.ts";
import { saveUpload, UploadError } from "../core/uploads.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

/**
 * `POST /api/bots/:slug/uploads?name=<encoded name>` (raw body, at most 20 MiB: 413 over it, from the declared length
 * and from the running total): store the bytes in the bot's workspace as `uploads/<utcstamp>-<rand4>-<safe name>`.
 * 404 unknown bot (before the body is read); 409 when `uploads/` of the workspace is not a plain folder (a symlink…) or
 * was swapped while writing — nothing is left outside the workspace. 201 → `{ path, name, size }`: `path` is
 * workspace-relative and "/"-separated, `name` the stored file name. The server picks the name, so a retried POST makes
 * a new file.
 */
export async function uploadApi(
	bot: BotHarness,
	slug: string,
	url: URL,
	readBody: () => Promise<Buffer>,
): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug); // 404 first
	const bytes = await readBody();
	try {
		const saved = await saveUpload(
			bot.workspaceFor(record.slug),
			url.searchParams.get("name") ?? "",
			bytes,
			{ now: () => bot.now() },
		);
		return { status: 201, json: saved };
	} catch (error) {
		if (error instanceof UploadError) throw new HttpError(409, error.message);
		throw error;
	}
}
