// Web Push endpoints (M7b2, docs/m7-design.md): `GET /api/push/key` (the VAPID public key), `POST /api/push/subscribe`
// `{endpoint, keys: {p256dh, auth}}` and `POST /api/push/unsubscribe` `{endpoint}`. Session, Origin and JSON rules are the
// router's. Validation (https, push-service allowlist, key shapes, cap) lives in core/push.ts: the allowlist is the
// SSRF defence, because the server will POST to whatever endpoint is stored here.
import type { BotHarness } from "../core/harness.ts";
import { MAX_ENDPOINT_CHARS, PushError } from "../core/push.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

function only(body: Record<string, unknown>, allowed: string[]): void {
	for (const field of Object.keys(body))
		if (!allowed.includes(field))
			throw new HttpError(400, `unknown field ${JSON.stringify(field)}`);
}

export async function pushKeyApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: { publicKey: bot.push.publicKey } };
}

export async function pushSubscribeApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	only(body, ["endpoint", "keys"]);
	const keys = body.keys;
	if (keys === null || typeof keys !== "object" || Array.isArray(keys))
		throw new HttpError(400, '"keys" must be an object with "p256dh" and "auth"');
	only(keys as Record<string, unknown>, ["p256dh", "auth"]);
	try {
		bot.push.subscribe({
			endpoint: body.endpoint,
			p256dh: (keys as Record<string, unknown>).p256dh,
			auth: (keys as Record<string, unknown>).auth,
		});
	} catch (error) {
		if (error instanceof PushError) throw new HttpError(error.status, error.message);
		throw error;
	}
	return { status: 200, json: { ok: true } };
}

export async function pushUnsubscribeApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	only(body, ["endpoint"]);
	const { endpoint } = body;
	if (typeof endpoint !== "string" || endpoint === "" || endpoint.length > MAX_ENDPOINT_CHARS)
		throw new HttpError(400, '"endpoint" must be a string of at most 2048 characters');
	return { status: 200, json: { ok: true, removed: bot.push.unsubscribe(endpoint) } };
}
