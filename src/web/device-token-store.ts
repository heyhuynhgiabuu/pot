// File-backed scoped device Bearer token store at `<stateDir>/devices.json` (mode 0600, atomic temp+rename).
// Keeps non-browser tokens strictly separate from `sessions.json`. Missing file means zero tokens; corrupt files fail
// closed on auth and throw on management calls so corruption is never silently wiped.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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
import {
	DEVICE_TOKEN_PREFIX,
	type DeviceScope,
	type DeviceTokenSummary,
	MAX_DEVICE_LABEL_CHARS,
	MAX_DEVICE_TOKENS,
	normalizeDeviceScopes,
} from "../shared/device-tokens.ts";

/** Hex 32-byte format for an opaque device token record `id` (independent of `tokenHash`). */
export const DEVICE_TOKEN_ID_PATTERN = /^[0-9a-f]{64}$/;
/** Exact wire format of a generated device Bearer token (`pot_dev_` + 32 random bytes base64url). */
export const DEVICE_TOKEN_PATTERN = /^pot_dev_[A-Za-z0-9_-]{43}$/;
/** Minimum gap between disk writes when only `lastUsedAt` changes. */
export const DEVICE_LAST_USED_PERSIST_MS = 15 * 60 * 1000;

/** Stored device token record (`tokenHash` is lowercase hex SHA-256 of the raw token; raw token is never persisted). */
export type DeviceTokenRecord = {
	id: string;
	tokenHash: string;
	label: string;
	scopes: DeviceScope[];
	createdAt: number;
	lastUsedAt?: number;
	expiresAt?: number;
};

/** Verified principal returned by `DeviceTokenStore.verify` (never exposes `tokenHash`). */
export type VerifiedDevicePrincipal = {
	id: string;
	label: string;
	scopes: DeviceScope[];
	expiresAt?: number;
};

/** Error raised by `DeviceTokenStore` for corrupt state or reaching `MAX_DEVICE_TOKENS`. */
export class DeviceTokenStoreError extends Error {
	readonly code: "corrupt" | "limit";
	constructor(code: "corrupt" | "limit", message: string) {
		super(message);
		this.name = "DeviceTokenStoreError";
		this.code = code;
	}
}

let tempSeq = 0;

/** SHA-256 lowercase hex digest of a raw device token. */
export function hashDeviceToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** Strip control characters, trim, and bound a user-visible device token label. */
export function cleanDeviceLabel(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i);
		if (code >= 0x20 && code !== 0x7f) out += raw[i];
	}
	const trimmed = out.trim();
	if (!trimmed) return undefined;
	return Array.from(trimmed).slice(0, MAX_DEVICE_LABEL_CHARS).join("");
}

/** File-backed allowlist of scoped device Bearer tokens. */
export class DeviceTokenStore {
	private readonly file: string;
	private readonly log: (line: string) => void;
	private readonly lastUsed = new Map<string, number>();
	private warned = false;

	constructor(
		stateDir: string,
		log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
	) {
		this.file = path.join(stateDir, "devices.json");
		this.log = log;
	}

	/** List live tokens for owner Settings; throws `DeviceTokenStoreError("corrupt")` instead of hiding corruption. */
	listStrict(now: number): DeviceTokenSummary[] {
		const records = this.loadStrict();
		this.pruneLastUsed(records, now);
		return records
			.filter((record) => record.expiresAt === undefined || record.expiresAt > now)
			.map((record) => this.toSummary(record))
			.sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt));
	}

	/** Create and persist a new scoped token atomically; returns the raw token exactly once. */
	create(input: { label: string; scopes: DeviceScope[]; now: number; expiresAt?: number }): {
		device: DeviceTokenSummary;
		token: string;
	} {
		const records = this.loadStrict();
		const live = records.filter(
			(record) => record.expiresAt === undefined || record.expiresAt > input.now,
		);
		if (live.length >= MAX_DEVICE_TOKENS) {
			throw new DeviceTokenStoreError(
				"limit",
				`maximum of ${MAX_DEVICE_TOKENS} device tokens reached`,
			);
		}
		const label = cleanDeviceLabel(input.label);
		const scopes = normalizeDeviceScopes(input.scopes);
		if (!label || !scopes) {
			throw new DeviceTokenStoreError("corrupt", "device token record is invalid");
		}
		let id = randomBytes(32).toString("hex");
		while (live.some((existing) => existing.id === id)) {
			id = randomBytes(32).toString("hex");
		}
		const token = `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
		const tokenHash = hashDeviceToken(token);
		const record: DeviceTokenRecord = {
			id,
			tokenHash,
			label,
			scopes,
			createdAt: input.now,
			...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
		};
		live.push(record);
		this.write(live);
		return { device: this.toSummary(record), token };
	}

	/**
	 * Verify a raw Bearer token in constant time across all stored records (no early exit).
	 * Returns `undefined` for malformed, unknown, expired, or corrupt store states.
	 */
	verify(token: string, now: number): VerifiedDevicePrincipal | undefined {
		if (!DEVICE_TOKEN_PATTERN.test(token)) return undefined;
		const records = this.load();
		if (!records) return undefined;
		const presented = Buffer.from(hashDeviceToken(token), "hex");
		let matchedIndex = -1;
		for (let i = 0; i < records.length; i++) {
			const record = records[i] as DeviceTokenRecord;
			const expected = Buffer.from(record.tokenHash, "hex");
			if (expected.length === presented.length && timingSafeEqual(expected, presented)) {
				matchedIndex = i;
			}
		}
		if (matchedIndex < 0) return undefined;
		const matched = records[matchedIndex] as DeviceTokenRecord;
		if (matched.expiresAt !== undefined && matched.expiresAt <= now) return undefined;

		this.lastUsed.set(matched.id, Math.max(this.lastUsed.get(matched.id) ?? 0, now));
		const dueForPersist =
			matched.lastUsedAt === undefined || now - matched.lastUsedAt >= DEVICE_LAST_USED_PERSIST_MS;
		if (dueForPersist) {
			try {
				records[matchedIndex] = {
					...matched,
					lastUsedAt: Math.max(matched.lastUsedAt ?? 0, now),
				};
				this.write(records);
			} catch {
				// Fail safe: keep serving a valid read-verified token if only lastUsedAt persistence fails.
			}
		}
		return {
			id: matched.id,
			label: matched.label,
			scopes: [...matched.scopes],
			...(matched.expiresAt !== undefined ? { expiresAt: matched.expiresAt } : {}),
		};
	}

	/** Whether device token `id` still exists and has not expired at `now`. */
	isLive(id: string, now: number): boolean {
		if (!DEVICE_TOKEN_ID_PATTERN.test(id)) return false;
		const records = this.load();
		if (!records) return false;
		return records.some(
			(record) => record.id === id && (record.expiresAt === undefined || record.expiresAt > now),
		);
	}

	/** Revoke one device token by opaque 64-hex `id`; throws on corrupt store so corruption is never wiped. */
	remove(id: string): boolean {
		if (!DEVICE_TOKEN_ID_PATTERN.test(id)) return false;
		const records = this.loadStrict();
		const kept = records.filter((record) => record.id !== id);
		if (kept.length === records.length) return false;
		this.lastUsed.delete(id);
		this.write(kept);
		return true;
	}

	/** Revoke every device token (used by "Sign out everywhere"; replaces corrupt files cleanly). */
	clear(): void {
		this.lastUsed.clear();
		this.write([]);
	}

	private toSummary(record: DeviceTokenRecord): DeviceTokenSummary {
		const latest = Math.max(record.lastUsedAt ?? 0, this.lastUsed.get(record.id) ?? 0);
		return {
			id: record.id,
			label: record.label,
			scopes: [...record.scopes],
			createdAt: record.createdAt,
			...(latest > 0 ? { lastUsedAt: latest } : {}),
			...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
		};
	}

	private loadStrict(): DeviceTokenRecord[] {
		const records = this.load();
		if (records === undefined) {
			throw new DeviceTokenStoreError("corrupt", "devices file is unreadable or corrupt");
		}
		return records;
	}

	private load(): DeviceTokenRecord[] | undefined {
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
		const envelope = parsed as { version?: unknown; devices?: unknown };
		if (envelope.version !== 1 || !Array.isArray(envelope.devices)) return this.corrupt();
		if (envelope.devices.length > MAX_DEVICE_TOKENS) return this.corrupt();
		const records: DeviceTokenRecord[] = [];
		const seenIds = new Set<string>();
		const seenHashes = new Set<string>();
		for (const item of envelope.devices) {
			const record = validateRecord(item);
			if (!record || seenIds.has(record.id) || seenHashes.has(record.tokenHash)) {
				return this.corrupt();
			}
			seenIds.add(record.id);
			seenHashes.add(record.tokenHash);
			records.push(record);
		}
		return records;
	}

	private corrupt(): undefined {
		if (!this.warned) {
			this.warned = true;
			this.log(`pi-bot web: ${this.file} cannot be read; device tokens disabled until fixed`);
		}
		return undefined;
	}

	private pruneLastUsed(records: readonly DeviceTokenRecord[], now: number): void {
		const live = new Set(
			records
				.filter((record) => record.expiresAt === undefined || record.expiresAt > now)
				.map((record) => record.id),
		);
		for (const id of this.lastUsed.keys()) {
			if (!live.has(id)) this.lastUsed.delete(id);
		}
	}

	private write(records: DeviceTokenRecord[]): void {
		const dir = path.dirname(this.file);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		tempSeq += 1;
		const temp = path.join(dir, `.devices.json.${process.pid}.${tempSeq}.tmp`);
		const data = `${JSON.stringify({ version: 1, devices: records }, null, "\t")}\n`;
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

function validateRecord(raw: unknown): DeviceTokenRecord | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const item = raw as Record<string, unknown>;
	if (typeof item.id !== "string" || !DEVICE_TOKEN_ID_PATTERN.test(item.id)) return undefined;
	if (typeof item.tokenHash !== "string" || !DEVICE_TOKEN_ID_PATTERN.test(item.tokenHash)) {
		return undefined;
	}
	const label = cleanDeviceLabel(item.label);
	if (!label) return undefined;
	const scopes = normalizeDeviceScopes(item.scopes);
	if (!scopes) return undefined;
	if (
		typeof item.createdAt !== "number" ||
		!Number.isFinite(item.createdAt) ||
		item.createdAt <= 0
	) {
		return undefined;
	}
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
	let expiresAt: number | undefined;
	if (item.expiresAt !== undefined) {
		if (
			typeof item.expiresAt !== "number" ||
			!Number.isFinite(item.expiresAt) ||
			item.expiresAt <= 0
		) {
			return undefined;
		}
		expiresAt = item.expiresAt;
	}
	return {
		id: item.id,
		tokenHash: item.tokenHash,
		label,
		scopes,
		createdAt: item.createdAt,
		...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
		...(expiresAt !== undefined ? { expiresAt } : {}),
	};
}
