// Subscriptions (M1): connect / sign out an AI subscription or API key. Session, Origin and JSON rules are the router's.
// No response carries a credential value.
import type { Subscriptions } from "../core/subscriptions.ts";
import { SubscriptionError } from "../core/subscriptions.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

async function guard<T>(run: () => Promise<T> | T): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof SubscriptionError) throw new HttpError(error.status, error.message);
		throw error;
	}
}

function need(subs: Subscriptions | undefined): Subscriptions {
	if (!subs) throw new HttpError(503, "subscriptions are not available");
	return subs;
}

/** `GET /api/settings/subscriptions` → `{ providers: [{ id, label, kind, connected, models, providerName, usesSubscription?, saved }] }`. */
export async function listSubscriptionsApi(subs: Subscriptions | undefined): Promise<ApiResult> {
	return { status: 200, json: { providers: await guard(() => need(subs).list()) } };
}

/** `POST …/:id/login` `{ kind?: "subscription"|"api_key" }` → 202 login state. */
export async function startLoginApi(
	subs: Subscriptions | undefined,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const kind = body.kind ?? "subscription";
	if (kind !== "subscription" && kind !== "api_key")
		throw new HttpError(400, '"kind" must be "subscription" or "api_key"');
	return { status: 202, json: await guard(() => need(subs).start(id, kind)) };
}

export async function loginStateApi(
	subs: Subscriptions | undefined,
	id: string,
	loginId: string,
): Promise<ApiResult> {
	return { status: 200, json: await guard(() => need(subs).state(id, loginId)) };
}

export async function loginInputApi(
	subs: Subscriptions | undefined,
	id: string,
	loginId: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	if (typeof body.value !== "string" || body.value.length > 8192)
		throw new HttpError(400, '"value" must be a string of at most 8192 characters');
	const { value } = body;
	return { status: 200, json: await guard(() => need(subs).answer(id, loginId, value)) };
}

export async function loginAbortApi(
	subs: Subscriptions | undefined,
	id: string,
	loginId: string,
): Promise<ApiResult> {
	return { status: 200, json: await guard(() => need(subs).abort(id, loginId)) };
}

export async function saveKeyApi(
	subs: Subscriptions | undefined,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	await guard(() => need(subs).saveKey(id, body.key, body.replace === true));
	return { status: 200, json: { ok: true } };
}

export async function signOutApi(subs: Subscriptions | undefined, id: string): Promise<ApiResult> {
	await guard(() => need(subs).signOut(id));
	return { status: 200, json: { ok: true } };
}

/** `GET /api/settings/subscriptions/import-pi` → `{ found, items, error? }` (read-only, no secrets). */
export async function previewPiAuthImportApi(subs: Subscriptions | undefined): Promise<ApiResult> {
	return { status: 200, json: await guard(() => need(subs).previewPiAuthImport()) };
}

/** `POST /api/settings/subscriptions/import-pi` `{ providerIds: string[] }` → `{ imported, skipped }`. */
export async function importPiAuthApi(
	subs: Subscriptions | undefined,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	if (!Array.isArray(body.providerIds)) {
		throw new HttpError(400, '"providerIds" must be an array of provider IDs');
	}
	return {
		status: 200,
		json: await guard(() => need(subs).importPiAuth(body.providerIds as readonly string[])),
	};
}
