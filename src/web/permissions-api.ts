// Owner permissions API (permissions wave 4, step 2); the router enforces session, Origin and JSON checks.
import type { BotHarness } from "../core/harness.ts";
import {
	addPermissionRule,
	isApprovalMode,
	isComputerRule,
	PermissionRuleError,
	type Permissions,
	readPermissions,
	removePermissionRule,
	setPermissions,
} from "../core/permissions-store.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

/** `GET /api/settings/permissions`: the owner's current approval mode and Computer rule. */
export async function permissionsApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: await readPermissions(bot.harness) };
}

/** Add an owner-written permission rule and return the saved lists. */
export async function addPermissionRuleApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	if (
		Object.keys(body).some((key) => key !== "list" && key !== "text") ||
		(body.list !== "ask" && body.list !== "allow") ||
		typeof body.text !== "string"
	)
		throw new HttpError(400, "Choose Always ask or Allow without asking and write a rule.");
	try {
		await addPermissionRule(bot.harness, body.list, body.text, bot.now());
	} catch (error) {
		if (error instanceof PermissionRuleError) throw new HttpError(400, error.message);
		throw error;
	}
	return permissionsApi(bot);
}

/** Remove an owner rule and return the saved lists. */
export async function removePermissionRuleApi(bot: BotHarness, id: string): Promise<ApiResult> {
	await removePermissionRule(bot.harness, id);
	return permissionsApi(bot);
}

/** `PUT /api/settings/permissions`: validate and save a nonempty patch, returning the current permissions. */
export async function setPermissionsApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const fields = Object.keys(body);
	if (fields.length === 0)
		throw new HttpError(400, "Choose an approval mode or a Computer rule to change.");
	if (fields.some((field) => field !== "mode" && field !== "computer"))
		throw new HttpError(400, "Permissions accepts only mode and computer.");
	const patch: Partial<Permissions> = {};
	if ("mode" in body) {
		if (!isApprovalMode(body.mode))
			throw new HttpError(400, 'Approval mode must be "ask", "auto" or "allow-all".');
		patch.mode = body.mode;
	}
	if ("computer" in body) {
		if (!isComputerRule(body.computer))
			throw new HttpError(400, 'Computer rule must be "allow", "ask" or "never".');
		patch.computer = body.computer;
	}
	await setPermissions(bot.harness, patch);
	return permissionsApi(bot);
}
