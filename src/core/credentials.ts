// CredentialStore over model-auth.json (<stateDir>/model-auth.json, or legacy auth.json).
// Per node_modules/@earendil-works/pi-ai/dist/auth/types.d.ts:71-76, modify() returning undefined leaves the
// stored credential unchanged and resolves with current; only delete() removes an entry.
// Fail-closed: a read or parse error of an EXISTING file throws and nothing is written.
// Credential values are never printed or logged anywhere in pi-bot.
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let tempSeq = 0;

/** pi-bot model auth location: `$PI_BOT_AUTH`, else `<stateDir>/model-auth.json`. */
export function modelAuthPath(stateDir: string): string {
	return process.env.PI_BOT_AUTH || path.join(stateDir, "model-auth.json");
}

/** Legacy pi CLI auth.json location: `$PI_BOT_AUTH`, else `~/.pi/agent/auth.json`. */
export function authPath(): string {
	return process.env.PI_BOT_AUTH || path.join(os.homedir(), ".pi", "agent", "auth.json");
}

/** Write `content` atomically to `file` (dir 0700, file 0600) using a unique temp path. */
function writePrivateFile(file: string, content: string): void {
	mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.tmp-${process.pid}-${tempSeq++}`;
	try {
		writeFileSync(tmp, content, { mode: 0o600 });
		renameSync(tmp, file);
		chmodSync(file, 0o600);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

/** Read `<stateDir>/device.id` if it exists and is a valid UUID; otherwise create and persist one atomically at 0600. */
export function loadOrCreateDeviceId(stateDir: string): string {
	const file = path.join(stateDir, "device.id");
	if (existsSync(file)) {
		try {
			const raw = readFileSync(file, "utf8").trim();
			if (UUID_PATTERN.test(raw)) return raw;
		} catch {
			// Fall through to recreate if unreadable or corrupt.
		}
	}
	const id = randomUUID();
	writePrivateFile(file, `${id}\n`);
	return id;
}

/** Read the auth file; a missing file is `{}`, a broken one throws (messages never quote file content). */
function readAuthFile(file: string): Record<string, Credential> {
	if (!existsSync(file)) return {};
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch (error) {
		throw new Error(
			`pi-bot: cannot read credentials file ${file}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error(`pi-bot: credentials file ${file} is not valid JSON`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`pi-bot: credentials file ${file} must contain a JSON object`);
	}
	return parsed as Record<string, Credential>;
}

/** Atomic write: `<file>.tmp-<pid>-<seq>` at 0600, rename over the target, then chmod 0600. */
function writeAuthFile(file: string, data: Record<string, Credential>): void {
	writePrivateFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** File-backed CredentialStore over one auth file in pi CLI format (written 0600, atomically). */
export function fileCredentialStore(file: string = authPath()): CredentialStore {
	// The whole file is the unit of mutual exclusion: modify and delete run one at a time, the lock is held across `fn`.
	let tail: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		const result = tail.then(() => {
			signal?.throwIfAborted();
			return run();
		});
		tail = result.catch(() => {});
		return result;
	};
	return {
		async read(providerId) {
			return readAuthFile(file)[providerId];
		},
		async list() {
			return Object.entries(readAuthFile(file)).map(([providerId, credential]) => ({
				providerId,
				type: credential?.type ?? "api_key",
			}));
		},
		modify(providerId, fn, options) {
			return exclusive(async () => {
				const data = readAuthFile(file);
				const current = data[providerId];
				// Check abort before calling fn so an abort after fn returns a rotated refresh token never drops the write.
				options?.signal?.throwIfAborted();
				const next = await fn(current);
				if (next === undefined) return current;
				data[providerId] = next;
				writeAuthFile(file, data);
				return next;
			}, options?.signal);
		},
		delete(providerId, options) {
			return exclusive(async () => {
				const data = readAuthFile(file);
				delete data[providerId];
				writeAuthFile(file, data);
			}, options?.signal);
		},
	};
}
