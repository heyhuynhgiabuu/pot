// CLI entry for `pot backup` and `pot restore` (PR 2, 2026-12-09): atomic local snapshot and restore with
// optional passphrase-encrypted secrets (`POT_BACKUP_PASSPHRASE` env var or hidden TTY prompt; never a CLI flag).
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createBackup,
	MIN_BACKUP_PASSPHRASE_LENGTH,
	readAndValidateManifest,
	restoreBackup,
} from "../src/core/backup.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function printHelp(): void {
	console.log(`Usage:
  pot backup <dest-dir> [--data <dir>] [--include-secrets] [--include-trace]
  pot restore <backup-dir> [--data <dir>] [--force] [--skip-secrets]

Create or restore an atomic snapshot of Pot's data directory.
  - SQLite databases are snapshotted online-safe via Node's built-in backup API.
  - Bot VM disks (*.raw) are excluded and recreated automatically on next start;
    job and routine output files (*.raw.runs/) are preserved.
  - Secrets (AI credentials, Vault, owner key, sessions) are excluded by default.
    Pass --include-secrets to export them into an encrypted secrets.enc file.

Passphrase (for --include-secrets or restoring encrypted secrets):
  Set POT_BACKUP_PASSPHRASE in the environment, or enter it interactively in a TTY.
  Passphrases are never accepted as command-line flags.

Options:
  --data <dir>        Pot data directory (default: $PI_BOT_DATA or <repo>/data)
  --include-secrets   Include encrypted secrets.enc (backup only; requires passphrase)
  --include-trace     Include state/trace.sqlite if present (backup only)
  --force             Move a non-empty target data directory aside before restoring
  --skip-secrets      Do not restore secrets.enc even if present in the backup
  --help, -h          Show this help message`);
}

async function promptHiddenPassphrase(promptText: string): Promise<string> {
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		throw new Error("Set POT_BACKUP_PASSPHRASE when running without an interactive terminal.");
	}
	return await new Promise<string>((resolve, reject) => {
		const stdin = process.stdin;
		const wasRaw = stdin.isRaw;
		let value = "";
		process.stderr.write(promptText);
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");

		const cleanup = (): void => {
			stdin.removeListener("data", onData);
			stdin.setRawMode(wasRaw);
			stdin.pause();
		};

		const onData = (chunk: string): void => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") {
					cleanup();
					process.stderr.write("\n");
					resolve(value);
					return;
				}
				if (ch === "\u0003") {
					cleanup();
					process.stderr.write("\n");
					reject(new Error("Cancelled."));
					return;
				}
				if (ch === "\u007f" || ch === "\b") {
					value = value.slice(0, -1);
					continue;
				}
				value += ch;
			}
		};

		stdin.on("data", onData);
	});
}

async function resolvePassphrase(confirm: boolean): Promise<string> {
	const fromEnv = process.env.POT_BACKUP_PASSPHRASE;
	if (fromEnv !== undefined) {
		if (fromEnv.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
			throw new Error(
				`POT_BACKUP_PASSPHRASE must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`,
			);
		}
		return fromEnv;
	}
	const first = await promptHiddenPassphrase("Backup passphrase: ");
	if (first.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
		throw new Error(`Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`);
	}
	if (confirm) {
		const second = await promptHiddenPassphrase("Confirm passphrase: ");
		if (first !== second) throw new Error("Passphrases did not match.");
	}
	return first;
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const mode = args[0];
	if (!mode || mode === "--help" || mode === "-h") {
		printHelp();
		return 0;
	}
	if (mode !== "backup" && mode !== "restore") {
		console.error(`Unknown subcommand: ${mode}`);
		printHelp();
		return 1;
	}

	let positional: string | undefined;
	let dataDir = path.resolve(process.env.PI_BOT_DATA || path.join(REPO_ROOT, "data"));
	let includeSecrets = false;
	let includeTrace = false;
	let force = false;
	let skipSecrets = false;

	for (let i = 1; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === undefined) continue;
		if (arg === "--help" || arg === "-h") {
			printHelp();
			return 0;
		}
		if (arg === "--data") {
			const next = args[i + 1];
			if (!next) {
				console.error("Missing value for --data");
				return 1;
			}
			dataDir = path.resolve(next);
			i += 1;
		} else if (arg === "--include-secrets" && mode === "backup") {
			includeSecrets = true;
		} else if (arg === "--include-trace" && mode === "backup") {
			includeTrace = true;
		} else if (arg === "--force" && mode === "restore") {
			force = true;
		} else if (arg === "--skip-secrets" && mode === "restore") {
			skipSecrets = true;
		} else if (arg.startsWith("-")) {
			console.error(`Unknown option for 'pot ${mode}': ${arg}`);
			return 1;
		} else if (!positional) {
			positional = arg;
		} else {
			console.error(`Unexpected extra argument: ${arg}`);
			return 1;
		}
	}

	if (!positional) {
		console.error(
			mode === "backup"
				? "Missing destination directory. Usage: pot backup <dest-dir>"
				: "Missing backup directory. Usage: pot restore <backup-dir>",
		);
		return 1;
	}

	if (mode === "backup") {
		const passphrase = includeSecrets ? await resolvePassphrase(true) : undefined;
		const result = await createBackup({
			dataDir,
			destDir: path.resolve(positional),
			includeSecrets,
			includeTrace,
			passphrase,
		});
		console.log(`Backup created: ${result.destDir}`);
		console.log(
			`Files: ${result.manifest.files.length} (secrets: ${result.manifest.includes.secrets ? "encrypted" : "excluded"}, trace: ${result.manifest.includes.trace ? "included" : "excluded"})`,
		);
		if (result.manifest.skippedSymlinks > 0) {
			console.log(`Skipped symlinks: ${result.manifest.skippedSymlinks}`);
		}
		return 0;
	}

	const backupDir = path.resolve(positional);
	const manifest = readAndValidateManifest(backupDir);
	const passphrase =
		manifest.includes.secrets && !skipSecrets ? await resolvePassphrase(false) : undefined;
	const result = await restoreBackup({
		backupDir,
		targetDir: dataDir,
		force,
		skipSecrets,
		passphrase,
	});
	console.log(`Backup restored to: ${result.targetDir} (${result.restoredFiles} files)`);
	for (const notice of result.notices) {
		console.log(`Note: ${notice}`);
	}
	return 0;
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		console.error(`pot: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
