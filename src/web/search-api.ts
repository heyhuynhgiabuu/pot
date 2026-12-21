// HTTP handler for owner-facing cross-bot and group-chat message search (`GET /api/search`).
import type { BotHarness } from "../core/harness.ts";
import type { SearchScope } from "../core/message-search.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function parseScope(raw: string | null): SearchScope {
	if (raw === null || raw === "" || raw === "all") return { kind: "all" };
	if (raw.startsWith("bot:")) {
		const slug = raw.slice("bot:".length).trim();
		if (slug === "") throw new HttpError(400, "invalid search scope");
		return { kind: "bot", slug };
	}
	if (raw.startsWith("room:")) {
		const id = raw.slice("room:".length).trim();
		if (id === "") throw new HttpError(400, "invalid search scope");
		return { kind: "room", id };
	}
	throw new HttpError(400, "invalid search scope");
}

function parseLimit(raw: string | null): number {
	if (raw === null || raw === "") return DEFAULT_LIMIT;
	if (!/^\d+$/.test(raw)) throw new HttpError(400, "limit must be an integer between 1 and 50");
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
		throw new HttpError(400, "limit must be an integer between 1 and 50");
	}
	return value;
}

/** `GET /api/search?q=<query>&scope=<all|bot:slug|room:id>&limit=<1..50>`: search indexed owner/assistant/room messages. */
export async function searchApi(bot: BotHarness, url: URL): Promise<ApiResult> {
	const query = url.searchParams.get("q") ?? "";
	const scope = parseScope(url.searchParams.get("scope"));
	const limit = parseLimit(url.searchParams.get("limit"));
	const response = await bot.search.search({ query, scope, limit });
	return { status: 200, json: response };
}
