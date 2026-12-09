// Remembered Vault approvals (owner decision D1, point 2): once the owner allows a bot to use a login, that bot may use
// THAT login again without a new card. One file, `<dataDir>/state/vault-grants.json` (0600, atomic), holding only ids —
// never a website, a username or a password. Removing a login drops its grants for every bot.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * The key a bot's Vault grants and sessions live under: its slug AND its own conversation id, so a bot deleted and
 * created again under the same slug starts with nothing (it is a different bot to the owner).
 */
export function vaultBotKey(bot: { slug: string; conversationId: unknown }): string {
	return `${bot.slug}#${Number(bot.conversationId)}`;
}

/** One remembered "Allow": `bot` (a `vaultBotKey`) may use Vault item `item`, decided on approval card `approval`. */
export type VaultGrant = { bot: string; item: string; approval: string; at: number };

type GrantsFile = { version: 1; grants: VaultGrant[] };

/** The grants file of an install. */
export function vaultGrantsFile(dataDir: string): string {
	return path.join(dataDir, "state", "vault-grants.json");
}

/** Every remembered grant; a missing or broken file is none (fail closed: the bot asks again). */
export function readVaultGrants(file: string): VaultGrant[] {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	try {
		const value = JSON.parse(raw) as Partial<GrantsFile>;
		return (Array.isArray(value.grants) ? value.grants : []).filter(
			(grant): grant is VaultGrant =>
				typeof grant?.bot === "string" &&
				typeof grant?.item === "string" &&
				typeof grant?.approval === "string" &&
				typeof grant?.at === "number",
		);
	} catch {
		return [];
	}
}

/** Whether `bot` may use `item` without a new card. */
export function hasVaultGrant(file: string, bot: string, item: string): boolean {
	return readVaultGrants(file).some((grant) => grant.bot === bot && grant.item === item);
}

/** Remember an Allow (idempotent per bot + item). */
export function addVaultGrant(file: string, grant: VaultGrant): void {
	const grants = readVaultGrants(file).filter(
		(g) => !(g.bot === grant.bot && g.item === grant.item),
	);
	grants.push(grant);
	writeGrants(file, grants);
}

/** Forget every grant of `item` (the owner removed the login). */
export function removeVaultGrantsOfItem(file: string, item: string): void {
	const before = readVaultGrants(file);
	const grants = before.filter((grant) => grant.item !== item);
	if (grants.length !== before.length) writeGrants(file, grants);
}

function writeGrants(file: string, grants: readonly VaultGrant[]): void {
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}`;
	const data: GrantsFile = { version: 1, grants: [...grants] };
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	chmodSync(file, 0o600);
}
