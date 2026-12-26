// App Packs HTTP management API (docs/app-packs-and-extensions-design.md Slice 4):
// list, inspect, import, approve (SHA-256 hash-verified), revoke, remove, and live-reload App Packs.
// Never returns raw Vault secrets; mutations require authenticated session + same-origin CSRF check in app.ts.
import { AppPackError, parseAppPackManifest, summarizeAppPack } from "../core/app-packs.ts";
import { listBots } from "../core/bots.ts";
import { DEFAULT_ACCOUNT } from "../core/connector-vault.ts";
import type { BotHarness } from "../core/harness.ts";
import {
	APP_PACK_ID_PATTERN,
	type AppPackManifest,
	type AppPackSummaryDto,
} from "../shared/app-pack-types.ts";
import { presetServerName } from "../shared/connector-presets.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

/** Body size cap for `POST /api/apps/import` (app.json + SKILL.md + handler.js <= 192 KiB). */
export const APP_PACK_BODY_LIMIT = 192 * 1024;

export type AppPackListItemDto = AppPackSummaryDto & {
	hasCredential: boolean;
};

async function withCredentialState(
	bot: BotHarness,
	summary: AppPackSummaryDto,
): Promise<AppPackListItemDto> {
	if (summary.authKind === "none") return { ...summary, hasCredential: true };
	const serverName = presetServerName(summary.id);
	if (summary.authKind === "mcp-oauth" || summary.authKind === "static-oauth") {
		const accounts = await bot.connectors.vault
			.listOAuthAccounts(serverName)
			.catch(() => [] as string[]);
		return { ...summary, hasCredential: accounts.length > 0 };
	}
	const secret = await bot.connectors.vault.read(serverName, DEFAULT_ACCOUNT);
	return { ...summary, hasCredential: secret.state === "present" };
}

function assertValidPackId(id: string): void {
	if (!APP_PACK_ID_PATTERN.test(id)) {
		throw new HttpError(400, `invalid app pack id ${JSON.stringify(id)}`);
	}
}

/** `GET /api/apps`: list all discovered App Packs (bundled + custom) with integrity & credential presence. */
export async function listAppPacksApi(bot: BotHarness): Promise<ApiResult> {
	const summaries = bot.appPacks.summaries();
	const apps = await Promise.all(summaries.map((summary) => withCredentialState(bot, summary)));
	return { status: 200, json: { apps } };
}

/** `GET /api/apps/:id`: inspect one App Pack's summary and files (never Vault credentials). */
export async function getAppPackApi(bot: BotHarness, id: string): Promise<ApiResult> {
	assertValidPackId(id);
	const pack = bot.appPacks.get(id);
	if (!pack) throw new HttpError(404, `unknown app pack ${JSON.stringify(id)}`);
	const summary = await withCredentialState(bot, summarizeAppPack(pack));
	return {
		status: 200,
		json: {
			app: summary,
			...(pack.manifest !== undefined ? { manifest: pack.manifest } : {}),
			...(pack.skillText !== undefined ? { skillText: pack.skillText } : {}),
			...(pack.handlerCode !== undefined ? { handlerCode: pack.handlerCode } : {}),
		},
	};
}

/** `POST /api/apps/import`: validate, write, optionally approve, and live-reload a custom App Pack. */
export async function importAppPackApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const rawManifest = body.manifest;
	let parsedRaw: unknown = rawManifest;
	if (typeof rawManifest === "string") {
		try {
			parsedRaw = JSON.parse(rawManifest);
		} catch (error) {
			throw new HttpError(
				400,
				`manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (typeof parsedRaw !== "object" || parsedRaw === null || Array.isArray(parsedRaw)) {
		throw new HttpError(400, "manifest must be a JSON object or JSON string");
	}
	const rawId = "id" in parsedRaw ? String((parsedRaw as { id?: unknown }).id ?? "") : "";
	let manifest: AppPackManifest;
	try {
		manifest = parseAppPackManifest(parsedRaw, rawId);
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
	const skillText =
		body.skillText === undefined || body.skillText === null || body.skillText === ""
			? undefined
			: typeof body.skillText === "string"
				? body.skillText
				: (() => {
						throw new HttpError(400, "skillText must be a string");
					})();
	const handlerCode =
		body.handlerCode === undefined || body.handlerCode === null || body.handlerCode === ""
			? undefined
			: typeof body.handlerCode === "string"
				? body.handlerCode
				: (() => {
						throw new HttpError(400, "handlerCode must be a string");
					})();
	const approveNow = body.approve === true;

	const serverName = presetServerName(manifest.id);
	if (bot.connectors.servers().some((s) => s.name === serverName && s.appPack !== manifest.id)) {
		throw new HttpError(
			409,
			`app pack id "${manifest.id}" collides with existing connector server "${serverName}"`,
		);
	}

	const prev = bot.appPacks.get(manifest.id);
	const wipeVault =
		prev?.source === "custom" &&
		(!prev.manifest ||
			prev.manifest.origins.length !== manifest.origins.length ||
			!manifest.origins.every((origin) => prev.manifest?.origins.includes(origin)) ||
			JSON.stringify(prev.manifest.auth) !== JSON.stringify(manifest.auth));

	try {
		const loaded = await bot.connectors.exclusive(async () => {
			let pack = bot.appPacks.writeCustomPack({
				manifest,
				...(skillText !== undefined ? { skillText } : {}),
				...(handlerCode !== undefined ? { handlerCode } : {}),
			});
			if (approveNow) {
				pack = bot.appPacks.approve(pack.id, pack.hash);
			}
			if (wipeVault) {
				await bot.connectors.vault.removeServer(serverName);
				await bot.connectors.vault.removeOAuthClient(manifest.id);
			}
			return pack;
		});
		await bot.connectors.reloadAppPacks();
		const app = await withCredentialState(bot, summarizeAppPack(loaded));
		return { status: 201, json: { app } };
	} catch (error) {
		if (error instanceof AppPackError) throw new HttpError(400, error.message);
		throw error;
	}
}

/** `POST /api/apps/:id/approve`: pin the exact reviewed SHA-256 hash and live-reload. */
export async function approveAppPackApi(
	bot: BotHarness,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	assertValidPackId(id);
	const hash = body.hash;
	if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
		throw new HttpError(400, "hash must be a 64-character lowercase hex SHA-256 digest");
	}
	const current = bot.appPacks.get(id);
	if (!current) throw new HttpError(404, `unknown app pack ${JSON.stringify(id)}`);
	if (current.source === "bundled") {
		throw new HttpError(400, `bundled app pack "${id}" does not require approval`);
	}
	try {
		const updated = bot.appPacks.approve(id, hash);
		await bot.connectors.reloadAppPacks();
		const app = await withCredentialState(bot, summarizeAppPack(updated));
		return { status: 200, json: { app } };
	} catch (error) {
		if (error instanceof AppPackError) {
			const status = error.message.includes("changed on disk") ? 409 : 400;
			throw new HttpError(status, error.message);
		}
		throw error;
	}
}

/** `POST /api/apps/:id/revoke`: remove approval pin and live-reload (uninstalls extensions). */
export async function revokeAppPackApi(bot: BotHarness, id: string): Promise<ApiResult> {
	assertValidPackId(id);
	const current = bot.appPacks.get(id);
	if (!current) throw new HttpError(404, `unknown app pack ${JSON.stringify(id)}`);
	if (current.source === "bundled") {
		throw new HttpError(400, `cannot revoke bundled app pack "${id}"`);
	}
	bot.appPacks.revoke(id);
	await bot.connectors.reloadAppPacks();
	const updated = bot.appPacks.get(id);
	const app = updated ? await withCredentialState(bot, summarizeAppPack(updated)) : null;
	return { status: 200, json: { app } };
}

/** `DELETE /api/apps/:id`: remove a custom App Pack if not bundled and not attached to any bot. */
export async function deleteAppPackApi(bot: BotHarness, id: string): Promise<ApiResult> {
	assertValidPackId(id);
	const current = bot.appPacks.get(id);
	if (!current) throw new HttpError(404, `unknown app pack ${JSON.stringify(id)}`);
	if (current.source === "bundled") {
		throw new HttpError(400, `cannot remove bundled app pack "${id}"`);
	}
	const serverName = presetServerName(id);
	const bots = await listBots(bot.harness);
	const users = bots
		.filter((record) => (record.connectors ?? []).some((c) => c.server === serverName))
		.map((record) => record.slug);
	if (users.length > 0) {
		throw new HttpError(409, `cannot remove app pack "${id}" while used by: ${users.join(", ")}`);
	}
	try {
		await bot.connectors.exclusive(async () => {
			bot.appPacks.removeCustomPack(id);
			await bot.connectors.vault.removeServer(serverName);
			await bot.connectors.vault.removeOAuthClient(id);
		});
		await bot.connectors.reloadAppPacks();
		return { status: 200, json: { removed: id } };
	} catch (error) {
		if (error instanceof AppPackError) throw new HttpError(400, error.message);
		throw error;
	}
}

/** `POST /api/apps/reload`: rescan disk App Packs & pins and live-reconcile bot extensions. */
export async function reloadAppPacksApi(bot: BotHarness): Promise<ApiResult> {
	const summaries = await bot.connectors.reloadAppPacks();
	const apps = await Promise.all(summaries.map((summary) => withCredentialState(bot, summary)));
	return { status: 200, json: { apps } };
}
