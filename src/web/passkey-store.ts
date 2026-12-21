// File-backed WebAuthn passkey store at `<stateDir>/passkeys.json` (mode 0600, atomic temp+rename).
// Missing file means zero passkeys; corrupt files fail closed on auth and are never overwritten.
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

/** Maximum number of registered passkeys for the single owner. */
export const MAX_PASSKEYS = 16;
/** Minimum gap between disk writes when only `lastUsedAt` changes (signCount increments write immediately). */
export const PASSKEY_LAST_USED_PERSIST_MS = 15 * 60 * 1000;
/** Hex SHA-256 format of a stored passkey id (`passkeyId(credentialIdBytes)`). */
export const PASSKEY_ID_PATTERN = /^[0-9a-f]{64}$/;
const MAX_LABEL_CHARS = 80;
const MAX_UINT32 = 0xffff_ffff;
const VALID_TRANSPORTS = new Set(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+=*$/;

/** Supported COSE public-key algorithms for WebAuthn verification. */
export type PasskeyAlgorithm = "ES256" | "RS256";

/** Allowed WebAuthn authenticator transport hints stored alongside a credential. */
export type PasskeyTransport = "usb" | "nfc" | "ble" | "smart-card" | "hybrid" | "internal";

/** Stored passkey credential record (public key only; never private material). */
export type PasskeyRecord = {
	id: string;
	credentialId: string;
	rpId: string;
	algorithm: PasskeyAlgorithm;
	publicKeySpki: string;
	signCount: number;
	createdAt: number;
	label: string;
	lastUsedAt?: number;
	transports?: PasskeyTransport[];
};

/** Safe passkey summary returned to the owner UI. */
export type PasskeySummary = {
	id: string;
	label: string;
	rpId: string;
	createdAt: number;
	lastUsedAt?: number;
};

/** Error raised by `PasskeyStore` for corrupt state, duplicate credentials, or reaching `MAX_PASSKEYS`. */
export class PasskeyStoreError extends Error {
	readonly code: "corrupt" | "duplicate" | "limit";
	constructor(code: "corrupt" | "duplicate" | "limit", message: string) {
		super(message);
		this.name = "PasskeyStoreError";
		this.code = code;
	}
}

let tempSeq = 0;

/** Deterministic hex SHA-256 identifier derived from raw WebAuthn `credentialId` bytes. */
export function passkeyId(credentialIdBytes: Uint8Array): string {
	return createHash("sha256").update(credentialIdBytes).digest("hex");
}

/** Strip control characters, trim, and bound a user-visible passkey label to 80 code points. */
export function cleanPasskeyLabel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code >= 0x20 && code !== 0x7f) out += raw[i];
	}
	const trimmed = out.trim();
	if (!trimmed) return undefined;
	return Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
}

/** Filter optional authenticator transport hints to the closed WebAuthn allowlist. */
export function cleanPasskeyTransports(raw: unknown): PasskeyTransport[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<PasskeyTransport>();
	for (const item of raw) {
		if (typeof item === "string" && VALID_TRANSPORTS.has(item)) {
			seen.add(item as PasskeyTransport);
		}
	}
	return seen.size > 0 ? [...seen] : undefined;
}

/** File-backed credential store for the owner's WebAuthn passkeys. */
export class PasskeyStore {
	private readonly file: string;
	private readonly log: (line: string) => void;
	private readonly lastUsed = new Map<string, number>();
	private warned = false;

	constructor(
		stateDir: string,
		log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
	) {
		this.file = path.join(stateDir, "passkeys.json");
		this.log = log;
	}

	/** List stored passkeys for owner settings; throws `PasskeyStoreError("corrupt")` instead of hiding corruption. */
	listStrict(): PasskeySummary[] {
		const records = this.loadStrict();
		this.pruneLastUsed(records);
		return records
			.map((record) => {
				const latest = Math.max(record.lastUsedAt ?? 0, this.lastUsed.get(record.id) ?? 0);
				return {
					id: record.id,
					label: record.label,
					rpId: record.rpId,
					createdAt: record.createdAt,
					...(latest > 0 ? { lastUsedAt: latest } : {}),
				};
			})
			.sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
	}

	/** Credential records registered for `rpId`; fails closed to an empty array when the store is corrupt. */
	listForRpId(rpId: string): PasskeyRecord[] {
		const records = this.load();
		if (!records) return [];
		return records.filter((record) => record.rpId === rpId);
	}

	/** Whether at least one valid passkey is registered for `rpId`; fails closed on corruption. */
	hasAnyForRpId(rpId: string): boolean {
		const records = this.load();
		if (!records) return false;
		return records.some((record) => record.rpId === rpId);
	}

	/** Look up one credential by canonical base64url `credentialId`; fails closed on corruption. */
	findByCredentialId(credentialId: string): PasskeyRecord | undefined {
		const records = this.load();
		if (!records) return undefined;
		return records.find((record) => record.credentialId === credentialId);
	}

	/** Persist a new passkey record atomically, refusing corrupt stores, duplicates, or exceeding `MAX_PASSKEYS`. */
	add(record: PasskeyRecord): PasskeySummary {
		const records = this.loadStrict();
		if (records.length >= MAX_PASSKEYS) {
			throw new PasskeyStoreError("limit", `maximum of ${MAX_PASSKEYS} passkeys reached`);
		}
		if (
			records.some(
				(existing) => existing.id === record.id || existing.credentialId === record.credentialId,
			)
		) {
			throw new PasskeyStoreError("duplicate", "that passkey is already registered");
		}
		const stored = validateRecord(record);
		if (!stored) {
			throw new PasskeyStoreError("corrupt", "passkey record is invalid");
		}
		records.push(stored);
		this.write(records);
		return {
			id: stored.id,
			label: stored.label,
			rpId: stored.rpId,
			createdAt: stored.createdAt,
			...(stored.lastUsedAt !== undefined ? { lastUsedAt: stored.lastUsedAt } : {}),
		};
	}

	/** Record a verified assertion: writes `signCount` immediately, throttles `lastUsedAt`-only updates. */
	recordUsage(id: string, nextSignCount: number, now: number): void {
		const records = this.loadStrict();
		const index = records.findIndex((record) => record.id === id);
		if (index < 0) {
			throw new PasskeyStoreError("corrupt", "passkey disappeared during sign-in");
		}
		const existing = records[index] as PasskeyRecord;
		const counterIncreased = nextSignCount > existing.signCount;
		const dueForLastUsed =
			existing.lastUsedAt === undefined ||
			now - existing.lastUsedAt >= PASSKEY_LAST_USED_PERSIST_MS;
		if (!counterIncreased && !dueForLastUsed) {
			this.lastUsed.set(id, Math.max(this.lastUsed.get(id) ?? 0, now));
			return;
		}
		records[index] = {
			...existing,
			signCount: Math.max(existing.signCount, nextSignCount),
			lastUsedAt: Math.max(existing.lastUsedAt ?? 0, now),
		};
		this.write(records);
		this.lastUsed.set(id, Math.max(this.lastUsed.get(id) ?? 0, now));
	}

	/** Remove one passkey by hex SHA-256 id; throws on corrupt store so corruption is never silently wiped. */
	remove(id: string): boolean {
		if (!PASSKEY_ID_PATTERN.test(id)) return false;
		const records = this.loadStrict();
		const kept = records.filter((record) => record.id !== id);
		if (kept.length === records.length) return false;
		this.lastUsed.delete(id);
		this.write(kept);
		return true;
	}

	private loadStrict(): PasskeyRecord[] {
		const records = this.load();
		if (records === undefined) {
			throw new PasskeyStoreError("corrupt", "passkeys file is unreadable or corrupt");
		}
		return records;
	}

	private load(): PasskeyRecord[] | undefined {
		let text: string;
		try {
			text = readFileSync(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			return this.corrupt();
		}
		try {
			if ((statSync(this.file).mode & 0o077) !== 0) chmodSync(this.file, 0o600);
		} catch {
			return this.corrupt();
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return this.corrupt();
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return this.corrupt();
		const envelope = parsed as { version?: unknown; passkeys?: unknown };
		if (envelope.version !== 1 || !Array.isArray(envelope.passkeys)) return this.corrupt();
		if (envelope.passkeys.length > MAX_PASSKEYS) return this.corrupt();
		const records: PasskeyRecord[] = [];
		const seenIds = new Set<string>();
		const seenCreds = new Set<string>();
		for (const item of envelope.passkeys) {
			const record = validateRecord(item);
			if (!record || seenIds.has(record.id) || seenCreds.has(record.credentialId)) {
				return this.corrupt();
			}
			seenIds.add(record.id);
			seenCreds.add(record.credentialId);
			records.push(record);
		}
		return records;
	}

	private corrupt(): undefined {
		if (!this.warned) {
			this.warned = true;
			this.log(`pi-bot web: ${this.file} cannot be read; passkey sign-in disabled until fixed`);
		}
		return undefined;
	}

	private pruneLastUsed(records: readonly PasskeyRecord[]): void {
		const live = new Set(records.map((record) => record.id));
		for (const id of this.lastUsed.keys()) {
			if (!live.has(id)) this.lastUsed.delete(id);
		}
	}

	private write(records: PasskeyRecord[]): void {
		const dir = path.dirname(this.file);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		tempSeq += 1;
		const temp = path.join(dir, `.passkeys.json.${process.pid}.${tempSeq}.tmp`);
		const data = `${JSON.stringify({ version: 1, passkeys: records }, null, "\t")}\n`;
		try {
			writeFileSync(temp, data, { mode: 0o600 });
			chmodSync(temp, 0o600);
			renameSync(temp, this.file);
			chmodSync(this.file, 0o600);
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
	}
}

function validateRecord(raw: unknown): PasskeyRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const item = raw as Record<string, unknown>;
	if (typeof item.id !== "string" || !PASSKEY_ID_PATTERN.test(item.id)) return undefined;
	if (typeof item.credentialId !== "string" || !BASE64URL_PATTERN.test(item.credentialId)) {
		return undefined;
	}
	const credBytes = Buffer.from(item.credentialId, "base64url");
	if (credBytes.length < 1 || credBytes.length > 1023) return undefined;
	if (credBytes.toString("base64url") !== item.credentialId) return undefined;
	if (passkeyId(credBytes) !== item.id) return undefined;
	if (typeof item.rpId !== "string" || item.rpId.trim() === "") return undefined;
	if (item.algorithm !== "ES256" && item.algorithm !== "RS256") return undefined;
	if (
		typeof item.publicKeySpki !== "string" ||
		item.publicKeySpki.length === 0 ||
		!BASE64_PATTERN.test(item.publicKeySpki) ||
		Buffer.from(item.publicKeySpki, "base64").toString("base64") !== item.publicKeySpki
	) {
		return undefined;
	}
	if (
		typeof item.signCount !== "number" ||
		!Number.isInteger(item.signCount) ||
		item.signCount < 0 ||
		item.signCount > MAX_UINT32
	) {
		return undefined;
	}
	if (
		typeof item.createdAt !== "number" ||
		!Number.isFinite(item.createdAt) ||
		item.createdAt <= 0
	) {
		return undefined;
	}
	const label = cleanPasskeyLabel(item.label);
	if (!label) return undefined;
	let lastUsedAt: number | undefined;
	if (item.lastUsedAt !== undefined) {
		if (
			typeof item.lastUsedAt !== "number" ||
			!Number.isFinite(item.lastUsedAt) ||
			item.lastUsedAt <= 0
		) {
			return undefined;
		}
		lastUsedAt = item.lastUsedAt;
	}
	const transports = cleanPasskeyTransports(item.transports);
	return {
		id: item.id,
		credentialId: item.credentialId,
		rpId: item.rpId,
		algorithm: item.algorithm,
		publicKeySpki: item.publicKeySpki,
		signCount: item.signCount,
		createdAt: item.createdAt,
		label,
		...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
		...(transports !== undefined ? { transports } : {}),
	};
}
