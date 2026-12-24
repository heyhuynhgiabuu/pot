// CLI-only atomic snapshot backup and restore for Pot's data directory (PR 2, 2026-12-09).
// Uses Node 24's built-in `node:sqlite` `backup()` API (`@types/node/sqlite.d.ts:1092`) for online WAL-safe SQLite
// snapshots, preserves durable job/routine outputs (`state/vm/*.raw.runs/`), excludes regenerable VM rootfs disks
// (`*.raw`) and ephemeral runtime state, and encrypts secrets (`scrypt` + `aes-256-gcm`) only when requested.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { acquireDiskLock } from "../sandbox/lib.ts";
import { packageVersion } from "./version.ts";

/** Current backup manifest format version. */
export const BACKUP_MANIFEST_VERSION = 1;
/** Minimum passphrase length required to encrypt or decrypt backup secrets. */
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

const SECRETS_AAD = Buffer.from("pot-backup-secrets-v1", "utf8");
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/** Top-level durable directories copied from `<dataDir>`. */
const TOP_LEVEL_DIRS = ["workspace", "skills", "apps", "avatars"] as const;

/** Explicit allowlist of durable non-secret files under `<dataDir>/state/`. */
const STATE_NON_SECRET_FILES = [
	"connector-servers.json",
	"custom-providers.json",
	"web-search.json",
	"app-pack-pins.json",
	"seen.json",
	"pending-notify.json",
	"provider-quota.json",
	"trace.json",
] as const;

/** Explicit allowlist of per-bot durable grant files under `<dataDir>/state/egress/<slug>/`. */
const EGRESS_GRANT_FILES = new Set([
	"grants.json",
	"tool-grants.json",
	"web-grants.json",
	"computer-grants.json",
]);

/** Explicit allowlist of secret files under `<dataDir>/state/` (exported ONLY inside `secrets.enc`). */
const STATE_SECRET_FILES = [
	"model-auth.json",
	"vault.json",
	"vault-items.json",
	"vault-grants.json",
	"owner.key",
	"sessions.json",
	"devices.json",
	"vapid.json",
	"push-subscriptions.json",
	"push-outbox.sqlite",
	"device.id",
	"passkeys.json",
] as const;

/** Explicit allowlist of secret directories under `<dataDir>/state/` (exported ONLY inside `secrets.enc`). */
const STATE_SECRET_DIRS = ["browser-sessions"] as const;

/** Metadata stored in `<snapshot>/manifest.json`. */
export type BackupManifest = {
	version: 1;
	createdAt: string;
	potVersion: string;
	includes: {
		trace: boolean;
		secrets: boolean;
		vmRuns: boolean;
	};
	files: string[];
	skippedSymlinks: number;
};

/** Options for `createBackup`. */
export type BackupOptions = {
	dataDir: string;
	destDir: string;
	includeSecrets?: boolean;
	includeTrace?: boolean;
	passphrase?: string;
	now?: () => number;
};

/** Summary returned by `createBackup`. */
export type BackupResult = {
	destDir: string;
	manifest: BackupManifest;
};

/** Options for `restoreBackup`. */
export type RestoreOptions = {
	backupDir: string;
	targetDir: string;
	force?: boolean;
	skipSecrets?: boolean;
	passphrase?: string;
	now?: () => number;
	/** Injectable rename function for rollback testing; defaults to `fs.renameSync`. */
	rename?: (from: string, to: string) => void;
};

/** Summary returned by `restoreBackup`. */
export type RestoreResult = {
	targetDir: string;
	restoredFiles: number;
	restoredSecrets: boolean;
	preRestoreDir?: string;
	notices: string[];
};

type EncryptedSecretsEnvelope = {
	v: 1;
	kdf: "scrypt";
	N: number;
	r: number;
	p: number;
	salt: string;
	iv: string;
	tag: string;
	ciphertext: string;
};

type SecretEntry = {
	relPath: string;
	dataBase64: string;
};

type SecretsPayload = {
	files: SecretEntry[];
};

/** Create an atomic, online-safe snapshot of `<dataDir>` at `<destDir>`. */
export async function createBackup(options: BackupOptions): Promise<BackupResult> {
	const dataDir = path.resolve(options.dataDir);
	const destDir = path.resolve(options.destDir);
	const includeSecrets = options.includeSecrets === true;
	const includeTrace = options.includeTrace === true;
	const now = options.now ?? Date.now;

	if (!existsSync(dataDir)) {
		throw new Error(`Data directory does not exist: ${dataDir}`);
	}
	const dataRealRoot = realpathSync(dataDir);
	const srcDbPath = path.join(dataDir, "state", "pibot.sqlite");
	if (!isRegularContainedFile(srcDbPath, dataRealRoot)) {
		throw new Error(`Pot database not found at ${srcDbPath}`);
	}
	if (existsSync(destDir)) {
		throw new Error(`Backup destination already exists: ${destDir}`);
	}
	if (isInside(destDir, dataDir)) {
		throw new Error("Backup destination must be outside the Pot data directory.");
	}
	if (includeSecrets) {
		assertPassphrase(options.passphrase);
	}

	const parentDir = path.dirname(destDir);
	mkdirSync(parentDir, { recursive: true, mode: 0o700 });
	const stageDir = path.join(
		parentDir,
		`.${path.basename(destDir)}.staging-${randomBytes(6).toString("hex")}`,
	);
	mkdirSync(stageDir, { recursive: true, mode: 0o700 });
	chmodSync(stageDir, 0o700);

	const files: string[] = [];
	let skippedSymlinks = 0;

	try {
		const stageStateDir = path.join(stageDir, "state");
		mkdirSync(stageStateDir, { recursive: true, mode: 0o700 });
		chmodSync(stageStateDir, 0o700);

		await backupSqliteFile(srcDbPath, path.join(stageStateDir, "pibot.sqlite"));
		files.push("state/pibot.sqlite");

		const srcNotifyDbPath = path.join(dataDir, "state", "notify.sqlite");
		if (isRegularContainedFile(srcNotifyDbPath, dataRealRoot)) {
			await backupSqliteFile(srcNotifyDbPath, path.join(stageStateDir, "notify.sqlite"));
			files.push("state/notify.sqlite");
		}

		let backedUpTrace = false;
		const srcTracePath = path.join(dataDir, "state", "trace.sqlite");
		if (includeTrace && isRegularContainedFile(srcTracePath, dataRealRoot)) {
			await backupSqliteFile(srcTracePath, path.join(stageStateDir, "trace.sqlite"));
			files.push("state/trace.sqlite");
			backedUpTrace = true;
		}

		for (const dirName of TOP_LEVEL_DIRS) {
			const src = path.join(dataDir, dirName);
			if (!existsSync(src)) continue;
			const stats = copyTreeSafe(src, path.join(stageDir, dirName), dataRealRoot, dirName, {
				modeFile: undefined,
			});
			files.push(...stats.files);
			skippedSymlinks += stats.skippedSymlinks;
		}

		const srcStateDir = path.join(dataDir, "state");
		for (const fileName of STATE_NON_SECRET_FILES) {
			const src = path.join(srcStateDir, fileName);
			if (!isRegularContainedFile(src, dataRealRoot)) continue;
			const dst = path.join(stageStateDir, fileName);
			try {
				copyFileSync(src, dst);
				chmodSync(dst, 0o600);
				files.push(`state/${fileName}`);
			} catch (error) {
				if (isEnoent(error)) {
					rmSync(dst, { force: true });
					continue;
				}
				throw error;
			}
		}

		const srcUsageDir = path.join(srcStateDir, "usage");
		if (existsSync(srcUsageDir)) {
			const stats = copyTreeSafe(
				srcUsageDir,
				path.join(stageStateDir, "usage"),
				dataRealRoot,
				"state/usage",
				{ modeFile: 0o600 },
			);
			files.push(...stats.files);
			skippedSymlinks += stats.skippedSymlinks;
		}

		const srcEgressDir = path.join(srcStateDir, "egress");
		if (existsSync(srcEgressDir) && isContainedDirectory(srcEgressDir, dataRealRoot)) {
			for (const entry of readdirSafe(srcEgressDir)) {
				if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
				const botEgressSrc = path.join(srcEgressDir, entry.name);
				if (!isContainedDirectory(botEgressSrc, dataRealRoot)) continue;
				for (const grantFile of EGRESS_GRANT_FILES) {
					const src = path.join(botEgressSrc, grantFile);
					if (!isRegularContainedFile(src, dataRealRoot)) continue;
					const dstDir = path.join(stageStateDir, "egress", entry.name);
					mkdirSync(dstDir, { recursive: true, mode: 0o700 });
					const dst = path.join(dstDir, grantFile);
					try {
						copyFileSync(src, dst);
						chmodSync(dst, 0o600);
						files.push(`state/egress/${entry.name}/${grantFile}`);
					} catch (error) {
						if (isEnoent(error)) {
							rmSync(dst, { force: true });
							continue;
						}
						throw error;
					}
				}
			}
		}

		let backedUpVmRuns = false;
		const srcVmDir = path.join(srcStateDir, "vm");
		if (existsSync(srcVmDir) && isContainedDirectory(srcVmDir, dataRealRoot)) {
			for (const entry of readdirSafe(srcVmDir)) {
				if (!entry.name.endsWith(".raw.runs")) continue;
				if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
				const runsSrc = path.join(srcVmDir, entry.name);
				const runsFilesSrc = path.join(runsSrc, "files");
				if (!existsSync(runsFilesSrc) || !isContainedDirectory(runsFilesSrc, dataRealRoot)) {
					continue;
				}
				const relPrefix = `state/vm/${entry.name}/files`;
				const stats = copyTreeSafe(
					runsFilesSrc,
					path.join(stageStateDir, "vm", entry.name, "files"),
					dataRealRoot,
					relPrefix,
					{},
				);
				files.push(...stats.files);
				skippedSymlinks += stats.skippedSymlinks;
				if (stats.files.length > 0) backedUpVmRuns = true;
			}
		}

		if (includeSecrets) {
			const secretEntries = collectSecretEntries(srcStateDir, dataRealRoot);
			const srcPushOutboxPath = path.join(srcStateDir, "push-outbox.sqlite");
			if (isRegularContainedFile(srcPushOutboxPath, dataRealRoot)) {
				const tmpOutbox = path.join(stageDir, ".push-outbox.sqlite.tmp");
				try {
					await backupSqliteFile(srcPushOutboxPath, tmpOutbox);
					secretEntries.push({
						relPath: "state/push-outbox.sqlite",
						dataBase64: readFileSync(tmpOutbox).toString("base64"),
					});
					secretEntries.sort((a, b) => a.relPath.localeCompare(b.relPath));
				} finally {
					rmSync(tmpOutbox, { force: true });
				}
			}
			const envelope = encryptSecrets({ files: secretEntries }, options.passphrase as string);
			const encPath = path.join(stageDir, "secrets.enc");
			writeFileSync(encPath, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600 });
			chmodSync(encPath, 0o600);
			files.push("secrets.enc");
		}

		files.sort();
		const manifest: BackupManifest = {
			version: BACKUP_MANIFEST_VERSION,
			createdAt: new Date(now()).toISOString(),
			potVersion: packageVersion(),
			includes: {
				trace: backedUpTrace,
				secrets: includeSecrets,
				vmRuns: backedUpVmRuns,
			},
			files,
			skippedSymlinks,
		};
		const manifestPath = path.join(stageDir, "manifest.json");
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
		chmodSync(manifestPath, 0o600);

		renameSync(stageDir, destDir);
		return { destDir, manifest };
	} catch (error) {
		rmSync(stageDir, { recursive: true, force: true });
		throw error;
	}
}

/** Restore a snapshot created by `createBackup` into `<targetDir>` with fail-closed lock and integrity checks. */
export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
	const backupDir = path.resolve(options.backupDir);
	const targetDir = path.resolve(options.targetDir);
	const force = options.force === true;
	const skipSecrets = options.skipSecrets === true;
	const now = options.now ?? Date.now;
	const rename = options.rename ?? renameSync;

	const manifest = readAndValidateManifest(backupDir);
	const backupRealRoot = realpathSync(backupDir);

	const snapshotDb = path.join(backupDir, "state", "pibot.sqlite");
	if (!isRegularContainedFile(snapshotDb, backupRealRoot)) {
		throw new Error("Backup is missing state/pibot.sqlite.");
	}
	verifySqliteIntegrity(snapshotDb);
	if (manifest.files.includes("state/notify.sqlite")) {
		const snapshotNotifyDb = path.join(backupDir, "state", "notify.sqlite");
		if (!isRegularContainedFile(snapshotNotifyDb, backupRealRoot)) {
			throw new Error("Backup is missing state/notify.sqlite.");
		}
		verifySqliteIntegrity(snapshotNotifyDb);
	}

	let decryptedSecrets: SecretEntry[] | undefined;
	const secretsEncPath = path.join(backupDir, "secrets.enc");
	if (manifest.includes.secrets && !skipSecrets) {
		if (!isRegularContainedFile(secretsEncPath, backupRealRoot)) {
			throw new Error("Backup manifest includes secrets, but secrets.enc is missing.");
		}
		assertPassphrase(options.passphrase);
		decryptedSecrets = decryptSecrets(
			readFileSync(secretsEncPath, "utf8"),
			options.passphrase as string,
		);
		for (const entry of decryptedSecrets) {
			assertSafeSecretRelPath(entry.relPath);
		}
	}

	const releaseLocks = await acquireTargetLocks(targetDir);
	let preRestoreDir: string | undefined;
	const targetParent = path.dirname(targetDir);
	mkdirSync(targetParent, { recursive: true, mode: 0o700 });
	const stageDir = path.join(
		targetParent,
		`.${path.basename(targetDir)}.restoring-${randomBytes(6).toString("hex")}`,
	);

	try {
		const targetHasContent = existsSync(targetDir) && readdirSync(targetDir).length > 0;
		if (targetHasContent && !force) {
			throw new Error(
				`Target data directory is not empty: ${targetDir}. Pass --force to move it aside before restoring.`,
			);
		}

		mkdirSync(stageDir, { recursive: true, mode: 0o700 });
		chmodSync(stageDir, 0o700);
		mkdirSync(path.join(stageDir, "state"), { recursive: true, mode: 0o700 });
		chmodSync(path.join(stageDir, "state"), 0o700);

		let restoredFiles = 0;
		for (const rel of manifest.files) {
			if (rel === "secrets.enc") continue;
			assertSafeBackupRelPath(rel);
			const src = path.join(backupDir, rel);
			if (!isRegularContainedFile(src, backupRealRoot)) {
				throw new Error(`Backup file missing or invalid: ${rel}`);
			}
			const dst = path.join(stageDir, rel);
			const isState = rel.startsWith("state/");
			mkdirSync(path.dirname(dst), { recursive: true, mode: isState ? 0o700 : 0o755 });
			copyFileSync(src, dst);
			if (isState) chmodSync(dst, 0o600);
			restoredFiles += 1;
		}

		let restoredSecrets = false;
		if (decryptedSecrets) {
			for (const entry of decryptedSecrets) {
				const dst = path.join(stageDir, entry.relPath);
				mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
				const bytes = Buffer.from(entry.dataBase64, "base64");
				writeFileSync(dst, bytes, { mode: 0o600 });
				chmodSync(dst, 0o600);
				restoredFiles += 1;
			}
			restoredSecrets = true;
		}

		// Release target locks immediately before rotating the existing target directory aside.
		releaseLocks();

		if (existsSync(targetDir)) {
			if (targetHasContent) {
				const stamp = new Date(now())
					.toISOString()
					.replaceAll(":", "-")
					.replace(/\.\d+Z$/, "Z");
				preRestoreDir = path.join(
					targetParent,
					`${path.basename(targetDir)}.pre-restore-${stamp}-${randomBytes(3).toString("hex")}`,
				);
				rename(targetDir, preRestoreDir);
			} else {
				rmSync(targetDir, { recursive: true, force: true });
			}
		}

		try {
			rename(stageDir, targetDir);
		} catch (swapError) {
			if (preRestoreDir && existsSync(preRestoreDir) && !existsSync(targetDir)) {
				try {
					rename(preRestoreDir, targetDir);
				} catch (rollbackError) {
					const swapMsg = swapError instanceof Error ? swapError.message : String(swapError);
					const rollMsg =
						rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
					throw new Error(
						`Restore swap failed (${swapMsg}) and rollback failed (${rollMsg}). Your previous data directory is preserved at: ${preRestoreDir}`,
					);
				}
			}
			throw swapError;
		}

		const notices: string[] = [];
		if (!restoredSecrets) {
			notices.push(
				"Secrets were not restored. Sign in to AI accounts and Vault again, and add your passkeys again after starting Pot.",
			);
		}
		notices.push("Bot VM disks are recreated automatically on next start.");
		if (preRestoreDir) {
			notices.push(`Previous data directory moved to: ${preRestoreDir}`);
		}

		return {
			targetDir,
			restoredFiles,
			restoredSecrets,
			...(preRestoreDir ? { preRestoreDir } : {}),
			notices,
		};
	} catch (error) {
		releaseLocks();
		rmSync(stageDir, { recursive: true, force: true });
		throw error;
	}
}

/** Read and validate `<backupDir>/manifest.json` before restore touches any target files. */
export function readAndValidateManifest(backupDir: string): BackupManifest {
	const manifestPath = path.join(backupDir, "manifest.json");
	if (!existsSync(manifestPath)) {
		throw new Error(`Backup manifest not found at ${manifestPath}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(
			`Invalid backup manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!raw || typeof raw !== "object") {
		throw new Error("Invalid backup manifest: expected JSON object.");
	}
	const record = raw as Record<string, unknown>;
	if (record.version !== BACKUP_MANIFEST_VERSION) {
		throw new Error(`Unsupported backup manifest version: ${String(record.version)}`);
	}
	if (typeof record.createdAt !== "string" || typeof record.potVersion !== "string") {
		throw new Error("Invalid backup manifest metadata.");
	}
	const includes = record.includes as Record<string, unknown> | undefined;
	if (
		!includes ||
		typeof includes.trace !== "boolean" ||
		typeof includes.secrets !== "boolean" ||
		typeof includes.vmRuns !== "boolean"
	) {
		throw new Error("Invalid backup manifest includes block.");
	}
	if (!Array.isArray(record.files) || !record.files.every((item) => typeof item === "string")) {
		throw new Error("Invalid backup manifest files list.");
	}
	for (const file of record.files) {
		assertSafeBackupRelPath(file);
	}
	if (!record.files.includes("state/pibot.sqlite")) {
		throw new Error("Invalid backup manifest: missing state/pibot.sqlite entry.");
	}
	return {
		version: BACKUP_MANIFEST_VERSION,
		createdAt: record.createdAt,
		potVersion: record.potVersion,
		includes: {
			trace: includes.trace,
			secrets: includes.secrets,
			vmRuns: includes.vmRuns,
		},
		files: record.files,
		skippedSymlinks: typeof record.skippedSymlinks === "number" ? record.skippedSymlinks : 0,
	};
}

async function backupSqliteFile(srcPath: string, dstPath: string): Promise<void> {
	const db = new DatabaseSync(srcPath, { timeout: 5_000 });
	try {
		await sqliteBackup(db, dstPath);
		chmodSync(dstPath, 0o600);
	} finally {
		db.close();
	}
}

function verifySqliteIntegrity(dbPath: string): void {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
		const value = row ? Object.values(row)[0] : undefined;
		if (value !== "ok") {
			throw new Error(`Snapshot SQLite integrity check failed: ${String(value)}`);
		}
	} finally {
		db.close();
	}
}

async function acquireTargetLocks(targetDir: string): Promise<() => void> {
	const stateDir = path.join(targetDir, "state");
	if (!existsSync(stateDir)) return () => {};

	const releases: Array<() => void> = [];
	const releaseAll = (): void => {
		while (releases.length > 0) {
			const fn = releases.pop();
			try {
				fn?.();
			} catch {
				// Best-effort unlock cleanup.
			}
		}
	};

	try {
		const dbPath = path.join(stateDir, "pibot.sqlite");
		if (existsSync(dbPath) || existsSync(`${dbPath}.lock`)) {
			releases.push(await acquireDiskLock(dbPath, { waitMs: 0 }));
		}
		const vmDir = path.join(stateDir, "vm");
		if (existsSync(vmDir)) {
			// Deduplicate disk paths so a crashed VM leaving both `<slug>.raw` and a stale `<slug>.raw.lock`
			// is locked once rather than self-deadlocking on our own PID.
			const diskPaths = new Set<string>();
			for (const entry of readdirSync(vmDir, { withFileTypes: true })) {
				if (entry.name.endsWith(".raw")) {
					diskPaths.add(path.join(vmDir, entry.name));
				} else if (entry.name.endsWith(".raw.lock")) {
					diskPaths.add(path.join(vmDir, entry.name.slice(0, -".lock".length)));
				}
			}
			for (const diskPath of diskPaths) {
				releases.push(await acquireDiskLock(diskPath, { waitMs: 0 }));
			}
		}
		return releaseAll;
	} catch (error) {
		releaseAll();
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Pot is currently running on ${targetDir} (${detail}). Stop Pot before restoring.`,
		);
	}
}

function collectSecretEntries(srcStateDir: string, dataRealRoot: string): SecretEntry[] {
	const entries: SecretEntry[] = [];
	for (const fileName of STATE_SECRET_FILES) {
		// SQLite WAL secret files are snapshotted online-safely via `backupSqliteFile` in `createBackup`.
		if (fileName === "push-outbox.sqlite") continue;
		const src = path.join(srcStateDir, fileName);
		if (!isRegularContainedFile(src, dataRealRoot)) continue;
		try {
			entries.push({
				relPath: `state/${fileName}`,
				dataBase64: readFileSync(src).toString("base64"),
			});
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
	}
	for (const dirName of STATE_SECRET_DIRS) {
		const srcDir = path.join(srcStateDir, dirName);
		if (!existsSync(srcDir) || !isContainedDirectory(srcDir, dataRealRoot)) continue;
		walkFilesSafe(srcDir, dataRealRoot, `state/${dirName}`, (absPath, relPath) => {
			try {
				entries.push({
					relPath,
					dataBase64: readFileSync(absPath).toString("base64"),
				});
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
		});
	}
	entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
	return entries;
}

function encryptSecrets(payload: SecretsPayload, passphrase: string): EncryptedSecretsEnvelope {
	const salt = randomBytes(SALT_BYTES);
	const iv = randomBytes(IV_BYTES);
	const key = scryptSync(passphrase, salt, KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(SECRETS_AAD);
	const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	const tag = cipher.getAuthTag();
	return {
		v: 1,
		kdf: "scrypt",
		N: SCRYPT_N,
		r: SCRYPT_R,
		p: SCRYPT_P,
		salt: salt.toString("base64"),
		iv: iv.toString("base64"),
		tag: tag.toString("base64"),
		ciphertext: ciphertext.toString("base64"),
	};
}

function decryptSecrets(rawJson: string, passphrase: string): SecretEntry[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch {
		throw new Error("Invalid secrets.enc format.");
	}
	const env = parsed as Partial<EncryptedSecretsEnvelope>;
	if (
		env?.v !== 1 ||
		env.kdf !== "scrypt" ||
		env.N !== SCRYPT_N ||
		env.r !== SCRYPT_R ||
		env.p !== SCRYPT_P ||
		typeof env.salt !== "string" ||
		typeof env.iv !== "string" ||
		typeof env.tag !== "string" ||
		typeof env.ciphertext !== "string"
	) {
		throw new Error("Unsupported or malformed secrets.enc envelope.");
	}
	const salt = Buffer.from(env.salt, "base64");
	const iv = Buffer.from(env.iv, "base64");
	const tag = Buffer.from(env.tag, "base64");
	if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES) {
		throw new Error("Unsupported or malformed secrets.enc envelope.");
	}
	const key = scryptSync(passphrase, salt, KEY_BYTES, {
		N: env.N,
		r: env.r,
		p: env.p,
	});
	const decipher = createDecipheriv("aes-256-gcm", key, iv, {
		authTagLength: AUTH_TAG_BYTES,
	});
	decipher.setAAD(SECRETS_AAD);
	decipher.setAuthTag(tag);
	let plaintext: string;
	try {
		plaintext = Buffer.concat([
			decipher.update(Buffer.from(env.ciphertext, "base64")),
			decipher.final(),
		]).toString("utf8");
	} catch {
		throw new Error("Wrong backup passphrase or tampered secrets.enc.");
	}
	const payload = JSON.parse(plaintext) as Partial<SecretsPayload>;
	if (!Array.isArray(payload.files)) {
		throw new Error("Malformed decrypted secrets payload.");
	}
	for (const entry of payload.files) {
		if (!entry || typeof entry.relPath !== "string" || typeof entry.dataBase64 !== "string") {
			throw new Error("Malformed entry in decrypted secrets payload.");
		}
	}
	return payload.files;
}

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function readdirSafe(dirPath: string) {
	try {
		return readdirSync(dirPath, { withFileTypes: true });
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
}

function copyTreeSafe(
	srcDir: string,
	dstDir: string,
	realRoot: string,
	relPrefix: string,
	options: { modeFile?: number },
): { files: string[]; skippedSymlinks: number } {
	const files: string[] = [];
	let skippedSymlinks = 0;

	try {
		lstatSync(srcDir);
	} catch (error) {
		if (isEnoent(error)) return { files, skippedSymlinks: 0 };
		throw error;
	}
	if (!isContainedDirectory(srcDir, realRoot)) {
		return { files, skippedSymlinks: 1 };
	}

	const walk = (curSrc: string, curDst: string, curRel: string): void => {
		for (const entry of readdirSafe(curSrc)) {
			const srcPath = path.join(curSrc, entry.name);
			const dstPath = path.join(curDst, entry.name);
			const relPath = `${curRel}/${entry.name}`;
			let stat: ReturnType<typeof lstatSync>;
			try {
				stat = lstatSync(srcPath);
			} catch (error) {
				if (isEnoent(error)) continue;
				throw error;
			}
			if (stat.isSymbolicLink()) {
				// Never follow symlinks out of <dataDir> (PLAN.md security invariant).
				skippedSymlinks += 1;
				continue;
			}
			if (stat.isDirectory()) {
				if (!isContainedDirectory(srcPath, realRoot)) {
					skippedSymlinks += 1;
					continue;
				}
				walk(srcPath, dstPath, relPath);
			} else if (stat.isFile()) {
				if (!isRegularContainedFile(srcPath, realRoot)) {
					skippedSymlinks += 1;
					continue;
				}
				mkdirSync(curDst, { recursive: true, mode: options.modeFile ? 0o700 : 0o755 });
				try {
					copyFileSync(srcPath, dstPath);
					if (options.modeFile !== undefined) chmodSync(dstPath, options.modeFile);
					files.push(relPath);
				} catch (error) {
					if (isEnoent(error)) {
						rmSync(dstPath, { force: true });
						continue;
					}
					throw error;
				}
			}
		}
	};

	walk(srcDir, dstDir, relPrefix);
	return { files, skippedSymlinks };
}

function walkFilesSafe(
	srcDir: string,
	realRoot: string,
	relPrefix: string,
	onFile: (absPath: string, relPath: string) => void,
): void {
	for (const entry of readdirSafe(srcDir)) {
		const srcPath = path.join(srcDir, entry.name);
		const relPath = `${relPrefix}/${entry.name}`;
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(srcPath);
		} catch (error) {
			if (isEnoent(error)) continue;
			throw error;
		}
		if (stat.isSymbolicLink()) continue;
		if (stat.isDirectory()) {
			if (isContainedDirectory(srcPath, realRoot)) {
				walkFilesSafe(srcPath, realRoot, relPath, onFile);
			}
		} else if (stat.isFile() && isRegularContainedFile(srcPath, realRoot)) {
			onFile(srcPath, relPath);
		}
	}
}

function isRegularContainedFile(filePath: string, realRoot: string): boolean {
	try {
		const stat = lstatSync(filePath);
		if (!stat.isFile() || stat.isSymbolicLink()) return false;
		const real = realpathSync(filePath);
		return isInside(real, realRoot);
	} catch {
		return false;
	}
}

function isContainedDirectory(dirPath: string, realRoot: string): boolean {
	try {
		const stat = lstatSync(dirPath);
		if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
		const real = realpathSync(dirPath);
		return real === realRoot || isInside(real, realRoot);
	} catch {
		return false;
	}
}

function isInside(candidate: string, parent: string): boolean {
	const rel = path.relative(parent, candidate);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function assertPassphrase(passphrase: string | undefined): void {
	if (!passphrase || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
		throw new Error(
			`A passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters is required for encrypted secrets.`,
		);
	}
}

function assertSafeBackupRelPath(rel: string): void {
	if (
		rel === "" ||
		rel.startsWith("/") ||
		rel.includes("\0") ||
		rel.includes("\\") ||
		rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
	) {
		throw new Error(`Invalid backup path: ${rel}`);
	}
}

function assertSafeSecretRelPath(rel: string): void {
	assertSafeBackupRelPath(rel);
	const allowedExact = STATE_SECRET_FILES.some((f) => rel === `state/${f}`);
	const allowedDir = STATE_SECRET_DIRS.some((d) => rel.startsWith(`state/${d}/`));
	if (!allowedExact && !allowedDir) {
		throw new Error(`Disallowed secret path in secrets.enc: ${rel}`);
	}
}
