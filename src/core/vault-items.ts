// The owner's Vault (Settings › Vault, Grok Bot S18–S23): logins, cards, contacts and secrets in one 0600 file,
// `<dataDir>/state/vault-items.json`. Private values live here, outside memory notes, transcripts and tool results.
//
// File format: `{ "version": 2, "items": [...] }`. Version 1 logins and secrets upgrade without changing their ids:
//  - a file without `version` (`{ "items": [...] }`) reads as version 1;
//  - the P0-8 Secrets page kept each secret as `_secret:<name>` in `state/vault.json` (connector-vault.ts). `migrate`
//    copies those into this file as `secret` ("Other") items FIRST, then removes them from `vault.json`, so a crash in
//    between leaves a copy in both places and the next start finishes the move (an item of the same name is not copied
//    twice). Nothing is ever deleted before its copy is on disk.
//
// Writes are serialised (one promise chain) and atomic (temp file at 0600, rename), the same rules as credentials.ts.
// Error messages never quote a value.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	cleanLogin,
	cleanValue,
	type LoginDraft,
	type LoginInput,
	loginKeys,
	MAX_IMPORT_LOGINS,
	newLoginWebsites,
	VaultInputError,
} from "../shared/vault-login-input.ts";
import {
	type CardFields,
	type ContactFields,
	cleanCard,
	cleanContact,
} from "../shared/vault-private-fields.ts";
import type { ConnectorVault } from "./connector-vault.ts";

export { websiteHost } from "../shared/vault-login-input.ts";

/** The persisted format this code writes. */
export const VAULT_FORMAT_VERSION = 2;

/** A login the bot may use to sign in for the owner: the password is filled by the server, never shown to the model. */
export type VaultLogin = {
	id: string;
	kind: "login";
	/** The websites (lowercase hosts) the login may be filled on; the first one names the item. */
	websites: string[];
	username: string;
	password: string;
	hints: string;
	savedAt: number;
};

/** Any other secret ("Other" tab): a name and a value. No bot can read or use it. */
export type VaultSecret = {
	id: string;
	kind: "secret";
	name: string;
	value: string;
	savedAt: number;
};

type VaultCard = { id: string; kind: "card"; savedAt: number } & CardFields;
type VaultContact = { id: string; kind: "contact"; savedAt: number } & ContactFields;

/** Stored item kinds recognized by this version. */
export type VaultItem = VaultLogin | VaultSecret | VaultCard | VaultContact;

/** All the card metadata available to bots. */
export type VaultCardSummary = { nickname: string; last4: string };

/** Owner's list metadata. Card and contact fields are write-only apart from their labels and the card's last four. */
export type VaultItemView =
	| {
			id: string;
			kind: "login";
			name: string;
			websites: string[];
			username: string;
			hints: string;
			savedAt: number;
	  }
	| { id: string; kind: "secret" | "contact"; name: string; savedAt: number }
	| { id: string; kind: "card"; name: string; last4: string; savedAt: number };

/** A secret as the owner submits it. */
export type SecretInput = { name: unknown; value: unknown };

/** The Vault: one file, serialised writes, and views that never carry a password. */
export type VaultItems = {
	readonly file: string;
	/** Every item as the page shows it (no password, no value), logins first by name, then the others by name. */
	list(): Promise<VaultItemView[]>;
	/** One item WITH its secret: only the server-side filler (vault-login.ts) calls this. */
	read(id: string): Promise<VaultItem | undefined>;
	/** Every login WITH its password: only the server-side filler calls this. */
	logins(): Promise<VaultLogin[]>;
	/** Card metadata safe to include in the Vault tool's result. */
	cardSummaries(): Promise<VaultCardSummary[]>;
	/** Add a login; returns its view. */
	addLogin(input: LoginInput): Promise<VaultItemView>;
	/** Import valid logins in one write. Each row saves only its new host/username pairs. */
	importLogins(inputs: readonly LoginInput[]): Promise<{ imported: number; duplicates: number }>;
	/** Replace a login's fields under a NEW id; an absent or empty password keeps the stored one. Undefined when no login. */
	updateLogin(id: string, input: LoginInput): Promise<VaultItemView | undefined>;
	/** Save (or replace by name) an "Other" secret. */
	putSecret(input: SecretInput): Promise<VaultItemView>;
	/** Add a card, returning masked metadata. */
	addCard(input: Partial<Record<keyof CardFields, unknown>>): Promise<VaultItemView>;
	/** Add contact info, returning its label. */
	addContact(input: Partial<Record<keyof ContactFields, unknown>>): Promise<VaultItemView>;
	/** Forget an item. Whether one was removed. */
	remove(id: string): Promise<boolean>;
	/** Upgrade the format and move the P0-8 `_secret:<name>` entries of `legacy`. Idempotent. */
	migrate(legacy: ConnectorVault): Promise<number>;
};

type VaultFile = { version: number; items: VaultItem[] };

/** The Vault over `file` (default name `vault-items.json` next to `vault.json`). */
export function createVaultItems(
	file: string,
	now: () => number = Date.now,
	onChange?: (hasLogins: boolean) => void,
): VaultItems {
	let tail: Promise<unknown> = Promise.resolve();
	function serial<T>(operation: () => T | Promise<T>): Promise<T> {
		const run = tail.then(operation, operation);
		tail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
	const mutate = <T>(change: (items: VaultItem[]) => T): Promise<T> =>
		serial(() => {
			const { items, unknown } = readFile(file);
			const result = change(items);
			writeItems(file, items, unknown);
			onChange?.(items.some((item) => item.kind === "login"));
			return result;
		});
	const loginFrom = (draft: LoginDraft): VaultLogin => ({
		id: newId("l"),
		kind: "login",
		...draft,
		savedAt: now(),
	});
	const append = (item: VaultItem) =>
		mutate((items) => {
			items.push(item);
			return viewOf(item);
		});
	return {
		file,
		async list() {
			const items = readItems(file).map(viewOf);
			const name = (item: VaultItemView) => item.name.toLowerCase();
			const order = { login: 0, card: 1, contact: 2, secret: 3 };
			return items.sort((a, b) => order[a.kind] - order[b.kind] || name(a).localeCompare(name(b)));
		},
		async read(id) {
			return readItems(file).find((item) => item.id === id);
		},
		async logins() {
			return readItems(file).filter((item): item is VaultLogin => item.kind === "login");
		},
		async cardSummaries() {
			return readItems(file)
				.filter((item): item is VaultCard => item.kind === "card")
				.map(cardSummary);
		},
		async addLogin(input) {
			return append(loginFrom(cleanLogin(input)));
		},
		async importLogins(inputs) {
			if (inputs.length === 0 || inputs.length > MAX_IMPORT_LOGINS)
				throw new VaultInputError(`select between 1 and ${MAX_IMPORT_LOGINS} logins`);
			const drafts = inputs.map(({ websites, username, password }) =>
				cleanLogin({ websites, username, password }),
			);
			return serial(() => {
				const { items, unknown } = readFile(file);
				const seen = new Set(
					items.flatMap((item) => (item.kind === "login" ? loginKeys(item) : [])),
				);
				let imported = 0;
				for (const draft of drafts) {
					const websites = newLoginWebsites(draft, seen);
					if (!websites.length) continue;
					const login = loginFrom({ ...draft, websites });
					items.push(login);
					for (const key of loginKeys(login)) seen.add(key);
					imported++;
				}
				if (imported > 0) {
					writeItems(file, items, unknown);
					onChange?.(items.some((item) => item.kind === "login"));
				}
				return { imported, duplicates: drafts.length - imported };
			});
		},
		async updateLogin(id, input) {
			return mutate((items) => {
				const at = items.findIndex((item) => item.id === id && item.kind === "login");
				const before = items[at];
				if (before?.kind !== "login") return undefined;
				// A new id: a card raised for the old version (its site on it) can never authorize the changed login.
				const next: VaultLogin = {
					...before,
					...cleanLogin(input, before.password),
					id: newId("l"),
					savedAt: now(),
				};
				items[at] = next;
				return viewOf(next);
			});
		},
		async putSecret(input) {
			const name = cleanName(input.name);
			const value = cleanValue(input.value, "a secret");
			return mutate((items) => {
				const at = items.findIndex((item) => item.kind === "secret" && item.name === name);
				const secret: VaultSecret = {
					id: items[at]?.id ?? newId("s"),
					kind: "secret",
					name,
					value,
					savedAt: now(),
				};
				if (at >= 0) items[at] = secret;
				else items.push(secret);
				return viewOf(secret);
			});
		},
		async addCard(input) {
			return append({ id: newId("c"), kind: "card", ...cleanCard(input), savedAt: now() });
		},
		async addContact(input) {
			return append({ id: newId("p"), kind: "contact", ...cleanContact(input), savedAt: now() });
		},
		remove(id) {
			return mutate((items) => {
				const at = items.findIndex((item) => item.id === id);
				if (at >= 0) items.splice(at, 1);
				return at >= 0;
			});
		},
		async migrate(legacy) {
			const names = await legacy.listSecrets();
			const values = names.length > 0 ? await legacy.readSecrets() : new Map<string, string>();
			const safeToRemove: string[] = [];
			const moved = await serial(() => {
				const { version, items, unknown } = readFile(file);
				let count = 0;
				for (const { name, savedAt } of names) {
					const value = values.get(name);
					if (value === undefined || value.trim() === "") continue;
					const same = items.find((item) => item.kind === "secret" && item.name === name);
					// A Vault secret of that name with ANOTHER value is the owner's newer one: keep the old copy in
					// `vault.json` rather than delete a value that exists nowhere else.
					if (same) {
						if (same.kind === "secret" && same.value === value) safeToRemove.push(name);
						continue;
					}
					items.push({ id: newId("s"), kind: "secret", name, value, savedAt: savedAt || now() });
					safeToRemove.push(name);
					count++;
				}
				if (count > 0 || version < VAULT_FORMAT_VERSION) writeItems(file, items, unknown);
				return count;
			});
			// Only after the copy is on disk, and only names whose value is now in the Vault: never neither copy.
			for (const name of safeToRemove) await legacy.removeSecret(name);
			return moved;
		},
	};
}

function viewOf(item: VaultItem): VaultItemView {
	const { id, savedAt } = item;
	switch (item.kind) {
		case "secret":
			return { id, savedAt, kind: item.kind, name: item.name };
		case "contact":
			return { id, savedAt, kind: item.kind, name: item.label || "Contact info" };
		case "card": {
			const { nickname, last4 } = cardSummary(item);
			return { id, savedAt, kind: item.kind, name: nickname || "Card", last4 };
		}
		case "login":
			return {
				id,
				savedAt,
				kind: item.kind,
				name: item.websites[0] ?? "",
				websites: [...item.websites],
				username: item.username,
				hints: item.hints,
			};
	}
}

function cardSummary(card: VaultCard): VaultCardSummary {
	return { nickname: card.nickname, last4: card.number.slice(-4) };
}

function newId(prefix: string): string {
	return `${prefix}${randomBytes(6).toString("hex")}`;
}

/** Read the file; a missing one is empty, a broken one throws (the message names the file, never a value). */
function readItems(file: string): VaultItem[] {
	return readFile(file).items;
}

/**
 * The file's items this version understands, and the ones it does not (a kind or shape from a later pi-bot of the same
 * format version): those are written back untouched on every rewrite, never dropped.
 */
function readFile(file: string): { version: number; items: VaultItem[]; unknown: unknown[] } {
	if (!existsSync(file)) return { version: VAULT_FORMAT_VERSION, items: [], unknown: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		throw new Error(`pi-bot: vault file ${file} is not valid JSON`);
	}
	const value = parsed as Partial<VaultFile> | null;
	if (typeof value !== "object" || value === null || !Array.isArray(value.items))
		throw new Error(`pi-bot: vault file ${file} has no item list`);
	if (typeof value.version === "number" && value.version > VAULT_FORMAT_VERSION)
		throw new Error(`pi-bot: vault file ${file} is from a newer pi-bot (version ${value.version})`);
	return {
		version: typeof value.version === "number" ? value.version : 1,
		items: value.items.filter(isItem),
		unknown: value.items.filter((item) => !isItem(item)),
	};
}

function isItem(item: unknown): item is VaultItem {
	if (typeof item !== "object" || item === null) return false;
	const value = item as Record<string, unknown>;
	if (typeof value.id !== "string") return false;
	if (value.kind === "secret")
		return typeof value.name === "string" && typeof value.value === "string";
	if (value.kind === "card")
		return (
			typeof value.nickname === "string" &&
			typeof value.number === "string" &&
			/^\d{12,19}$/.test(value.number)
		);
	if (value.kind === "contact")
		return typeof value.label === "string" && typeof value.fullName === "string";
	return (
		value.kind === "login" &&
		Array.isArray(value.websites) &&
		typeof value.password === "string" &&
		typeof value.username === "string"
	);
}

function writeItems(file: string, items: readonly VaultItem[], unknown: readonly unknown[]): void {
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}`;
	const data = { version: VAULT_FORMAT_VERSION, items: [...items, ...unknown] };
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	chmodSync(file, 0o600);
}

/** Letters, digits, ".", "_" and "-": the P0-8 secret name rule, kept so migrated names stay valid. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function cleanName(value: unknown): string {
	const name = typeof value === "string" ? value.trim() : "";
	if (!NAME_PATTERN.test(name))
		throw new VaultInputError(
			'a name must be 1 to 64 letters, digits, ".", "_" or "-", starting with a letter or digit',
		);
	return name;
}
