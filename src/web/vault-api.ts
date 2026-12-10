// Settings › Vault API (owner decision D1; replaces the P0-8 Secrets routes). Owner-only like every route. A password or
// a private value goes IN only: answers carry explicit metadata or counts.
//   GET    /api/vault                     → { items: VaultItemView[] }
//   POST   /api/vault/logins              { websites, username?, password, hints? } → { item }
//   PUT    /api/vault/logins/:id          { websites, username?, password?, hints? } → { item } (no password: keep it)
//   PUT    /api/vault/secrets/:name       { value } → { item }
//   POST   /api/vault/cards               card fields → { item }
//   POST   /api/vault/contacts            contact fields → { item }
//   POST   /api/vault/logins/import       { logins } → { imported, duplicates }
//   DELETE /api/vault/items/:id           → { id, removed: true }
// Changing or removing a login drops every bot's remembered approval for it and every session it left: the owner's
// "Allow" was for THAT login on THOSE websites.
import type { BotHarness } from "../core/harness.ts";
import { removeVaultGrantsOfItem, vaultGrantsFile } from "../core/vault-grants.ts";
import type { VaultItemView } from "../core/vault-items.ts";
import {
	type LoginInput,
	MAX_IMPORT_LOGINS,
	VaultInputError,
} from "../shared/vault-login-input.ts";
import { CARD_FIELDS, CONTACT_FIELDS } from "../shared/vault-private-fields.ts";
import type { ApiResult } from "./api.ts";
import { HttpError } from "./http.ts";

/** Body limit of a Vault write (a value is at most 4096 characters). */
export const VAULT_BODY_LIMIT = 16 * 1024;

const LOGIN_FIELDS = ["websites", "username", "password", "hints"] as const;
const IMPORT_FIELDS = ["websites", "username", "password"] as const;

/** `GET /api/vault`: every item, never a password or value. */
export async function listVaultApi(bot: BotHarness): Promise<ApiResult> {
	return { status: 200, json: { items: await guard(() => bot.vault.list()) } };
}

/** `POST /api/vault/logins`: add a login. */
export async function addLoginApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, LOGIN_FIELDS, "a login");
	const item = await guard(() => bot.vault.addLogin(body as LoginInput));
	return { status: 200, json: { item } };
}

/** `PUT /api/vault/logins/:id`: change a login; drops its approvals and sessions. */
export async function updateLoginApi(
	bot: BotHarness,
	id: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, LOGIN_FIELDS, "a login");
	const before = (await guard(() => bot.vault.list())).find((item) => item.id === id);
	if (before?.kind !== "login") throw new HttpError(404, "no such login");
	const item = await guard(() => bot.vault.updateLogin(id, body as LoginInput));
	if (!item) throw new HttpError(404, "no such login");
	await forgetUses(bot, before);
	return { status: 200, json: { item } };
}

/** `PUT /api/vault/secrets/:name`: save (or replace) an "Other" secret. */
export async function putVaultSecretApi(
	bot: BotHarness,
	name: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, ["value"], "a secret");
	const item = await guard(() => bot.vault.putSecret({ name, value: body.value }));
	return { status: 200, json: { item } };
}

/** `POST /api/vault/cards`: store a card, returning only its masked view. */
export async function addVaultCardApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, CARD_FIELDS, "a card");
	const item = await guard(() => bot.vault.addCard(body));
	return { status: 200, json: { item } };
}

/** `POST /api/vault/contacts`: store contact info, returning only its label and item metadata. */
export async function addVaultContactApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, CONTACT_FIELDS, "contact info");
	const item = await guard(() => bot.vault.addContact(body));
	return { status: 200, json: { item } };
}

/** `POST /api/vault/logins/import`: save the selected logins; the raw CSV stays on the device. */
export async function importVaultLoginsApi(
	bot: BotHarness,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	onlyFields(body, ["logins"], "a login import");
	if (!Array.isArray(body.logins) || !body.logins.length || body.logins.length > MAX_IMPORT_LOGINS)
		throw new HttpError(400, `select between 1 and ${MAX_IMPORT_LOGINS} logins`);
	const logins = body.logins.map((row: unknown) => {
		if (row === null || typeof row !== "object" || Array.isArray(row))
			throw new HttpError(400, "each imported login must be an object");
		onlyFields(row as Record<string, unknown>, IMPORT_FIELDS, "an imported login");
		return row as LoginInput;
	});
	const counts = await guard(() => bot.vault.importLogins(logins));
	return { status: 200, json: counts };
}

/** `DELETE /api/vault/items/:id`: forget an item; a login's approvals and sessions go with it. */
export async function deleteVaultItemApi(bot: BotHarness, id: string): Promise<ApiResult> {
	const before = (await guard(() => bot.vault.list())).find((item) => item.id === id);
	if (!before) throw new HttpError(404, "no such item");
	await guard(() => bot.vault.remove(id));
	await forgetUses(bot, before);
	return { status: 200, json: { id, removed: true } };
}

async function forgetUses(bot: BotHarness, item: VaultItemView): Promise<void> {
	if (item.kind !== "login") return;
	removeVaultGrantsOfItem(vaultGrantsFile(bot.dataDir), item.id);
	for (const website of item.websites) bot.cookies.forgetEverywhere(website);
	await bot.browser.forgetWebsites(item.websites).catch(() => {});
}

/** A refused input is a 400 with its (value-free) message; any other failure is a 500 that names no value. */
async function guard<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof VaultInputError) throw new HttpError(400, error.message);
		if (error instanceof HttpError) throw error;
		process.stderr.write("pi-bot vault: store operation failed\n");
		throw new HttpError(500, "the Vault could not be updated");
	}
}

function onlyFields(body: Record<string, unknown>, allowed: readonly string[], what: string): void {
	for (const field of Object.keys(body))
		if (!allowed.includes(field))
			throw new HttpError(400, `unknown field: ${what} takes ${allowed.join(", ")}`);
}
