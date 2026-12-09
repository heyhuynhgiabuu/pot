// HTTP side of the run trace (src/core/run-trace.ts, src/core/trace-read.ts):
// `GET|PUT /api/settings/trace`, `GET /api/traces`, and `GET /api/traces/:id`.
// The switch is read once when pi-bot starts (the adapter must exist before the harness opens), so the answer says
// what is stored (`enabled`), whether this run records (`active`), and whether a storage error stopped it (`stopped`).

import path from "node:path";
import type { BotHarness } from "../core/harness.ts";
import { CHORD_ID, SLUG, setTraceEnabled, traceEnabled } from "../core/run-trace.ts";
import { readTraceDetail, readTracePage } from "../core/trace-read.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

/** The stored switch and this run's recorder, as the owner needs them: what is chosen, whether it records, and if it stopped. */
function view(bot: BotHarness): { enabled: boolean; active: boolean; stopped: boolean } {
	return {
		enabled: traceEnabled(bot.stateDir),
		active: bot.traceActive(),
		stopped: bot.traceStopped(),
	};
}

export async function traceConfigApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: view(bot) };
}

export async function setTraceConfigApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	if (typeof body.enabled !== "boolean") {
		throw new HttpError(400, "enabled must be true or false");
	}
	for (const field of Object.keys(body)) {
		if (field !== "enabled") {
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}: trace takes enabled`);
		}
	}
	setTraceEnabled(bot.stateDir, body.enabled);
	return { status: 200, json: view(bot) };
}

function parseLimit(raw: string | null): number {
	if (raw === null) return 20;
	if (!/^\d+$/.test(raw)) throw new HttpError(400, "limit must be an integer between 1 and 50");
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 1 || n > 50) {
		throw new HttpError(400, "limit must be an integer between 1 and 50");
	}
	return n;
}

function parseErrors(raw: string | null): boolean | undefined {
	if (raw === null) return undefined;
	if (raw === "1" || raw === "true") return true;
	if (raw === "0" || raw === "false") return false;
	throw new HttpError(400, "errors must be 1, true, 0, or false");
}

function parseBot(raw: string | null): string | undefined {
	if (raw === null) return undefined;
	if (!SLUG.test(raw)) throw new HttpError(400, "bot must be a valid bot slug");
	return raw;
}

function parseCursor(raw: string | null): string | undefined {
	if (raw === null) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new HttpError(400, "cursor is invalid");
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length !== 2 ||
		typeof parsed[0] !== "number" ||
		!Number.isInteger(parsed[0]) ||
		parsed[0] <= 0 ||
		typeof parsed[1] !== "string" ||
		!CHORD_ID.test(parsed[1])
	) {
		throw new HttpError(400, "cursor is invalid");
	}
	return raw;
}

/** Read-only paginated list of recorded runs (`GET /api/traces?limit&cursor&bot&errors`). */
export async function tracesApi(bot: BotHarness, url: URL): Promise<ApiResult> {
	const limit = parseLimit(url.searchParams.get("limit"));
	const botSlug = parseBot(url.searchParams.get("bot"));
	const errors = parseErrors(url.searchParams.get("errors"));
	const cursor = parseCursor(url.searchParams.get("cursor"));
	const dataDir = path.dirname(bot.stateDir);
	const page = await readTracePage(dataDir, {
		limit,
		...(cursor !== undefined ? { cursor } : {}),
		...(botSlug !== undefined ? { bot: botSlug } : {}),
		...(errors !== undefined ? { errors } : {}),
	});
	return { status: 200, json: page };
}

/** Read-only detail of one recorded run (`GET /api/traces/:id`). */
export async function traceDetailApi(bot: BotHarness, traceId: string): Promise<ApiResult> {
	if (!CHORD_ID.test(traceId)) {
		throw new HttpError(400, "trace id is invalid");
	}
	const dataDir = path.dirname(bot.stateDir);
	const detail = await readTraceDetail(dataDir, traceId, { knownTools: bot.traceTools });
	if (detail.corrupt !== undefined) {
		return { status: 200, json: { corrupt: detail.corrupt } };
	}
	if (detail.run === undefined) {
		throw new HttpError(404, "trace not found");
	}
	return { status: 200, json: { run: detail.run } };
}
