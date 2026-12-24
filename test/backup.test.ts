// CLI-only pot backup and pot restore: online WAL SQLite snapshots, vm run-folder preservation, encrypted secrets, lock refusal, and path safety.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { createBackup, readAndValidateManifest, restoreBackup } from "../src/core/backup.ts";
import { createBot, listBots } from "../src/core/bots.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

function makeTempDir(prefix: string): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function collectAllFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string, rel: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
			const nextAbs = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(nextAbs, nextRel);
			else out.push(nextRel);
		}
	};
	walk(root, "");
	return out.sort();
}

test("backup and restore round-trips SQLite, workspace, skills, vm run outputs, and non-secret state while excluding VM disks and ephemeral files", async () => {
	const root = makeTempDir("pibot-backup-roundtrip-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "snap");
	const restoredDir = path.join(root, "restored");
	const outsideFile = path.join(root, "outside-secret.txt");
	writeFileSync(outsideFile, "DO-NOT-LEAK");

	const bot = await openFauxBot(dataDir, {
		responses: [fauxAssistantMessage("hello from alpha")],
	});
	try {
		const created = await createBot(bot.harness, { slug: "alpha", role: "Alpha helper" });
		const sub = await created.conversation.submit(
			{ type: "input", content: "say hi", requestId: "req-1" },
			ctx,
		);
		await sub.wait(ctx);
	} finally {
		await bot.close();
	}

	// Populate durable files, vm run outputs, non-secret state, secrets, and excluded ephemeral files.
	mkdirSync(path.join(dataDir, "workspace", "alpha"), { recursive: true });
	writeFileSync(path.join(dataDir, "workspace", "alpha", "notes.md"), "# Tracker\nitem 1\n");
	symlinkSync(outsideFile, path.join(dataDir, "workspace", "alpha", "escape-link.txt"));

	mkdirSync(path.join(dataDir, "skills", "shared", "my-skill"), { recursive: true });
	writeFileSync(path.join(dataDir, "skills", "shared", "my-skill", "SKILL.md"), "# My Skill\n");

	mkdirSync(path.join(dataDir, "state", "vm", "alpha.raw.runs", "files", "j1", "j1"), {
		recursive: true,
	});
	writeFileSync(
		path.join(dataDir, "state", "vm", "alpha.raw.runs", "files", "j1", "j1", "report.md"),
		"job output ok",
	);
	writeFileSync(
		path.join(dataDir, "state", "vm", "alpha.raw.runs", "files", "j1", "j1", "active"),
		"legitimate output named active",
	);
	writeFileSync(path.join(dataDir, "state", "vm", "alpha.raw.runs", "active"), "j1");
	writeFileSync(path.join(dataDir, "state", "vm", "alpha.raw"), "FAKE-HUGE-VM-DISK");
	writeFileSync(path.join(dataDir, "state", "vm", "alpha.raw.lock"), "99999");

	mkdirSync(path.join(dataDir, "state", "egress", "alpha"), { recursive: true });
	writeFileSync(path.join(dataDir, "state", "egress", "alpha", "grants.json"), '{"allow":[]}');
	writeFileSync(
		path.join(dataDir, "state", "egress", "alpha", "blocked.jsonl"),
		'{"host":"bad"}\n',
	);

	writeFileSync(path.join(dataDir, "state", "seen.json"), '{"alpha":1}');
	writeFileSync(path.join(dataDir, "state", "server.json"), '{"pid":1}');
	writeFileSync(path.join(dataDir, "state", "model-auth.json"), '{"apiKey":"sk-secret-123"}');
	writeFileSync(path.join(dataDir, "state", "owner.key"), "deadbeef");
	writeFileSync(
		path.join(dataDir, "state", "passkeys.json"),
		'[{"id":"pk-nonsecret-test","credentialId":"cred-nonsecret-123"}]',
		{ mode: 0o600 },
	);
	writeFileSync(
		path.join(dataDir, "state", "devices.json"),
		'{"version":1,"devices":[{"id":"dev-nonsecret-test","tokenHash":"hash-nonsecret-123"}]}',
		{ mode: 0o600 },
	);
	mkdirSync(path.join(dataDir, "trash"), { recursive: true });
	writeFileSync(path.join(dataDir, "trash", "deleted.txt"), "gone");

	try {
		const res = await createBackup({
			dataDir,
			destDir: backupDir,
			now: () => Date.parse("2026-12-09T02:00:00Z"),
		});
		assert.equal(res.manifest.version, 1);
		assert.equal(res.manifest.includes.secrets, false);
		assert.equal(res.manifest.includes.vmRuns, true);
		assert.equal(res.manifest.skippedSymlinks, 1);

		const snapFiles = collectAllFiles(backupDir);
		assert.ok(snapFiles.includes("manifest.json"));
		assert.ok(snapFiles.includes("state/pibot.sqlite"));
		assert.ok(snapFiles.includes("workspace/alpha/notes.md"));
		assert.ok(snapFiles.includes("skills/shared/my-skill/SKILL.md"));
		assert.ok(snapFiles.includes("state/vm/alpha.raw.runs/files/j1/j1/report.md"));
		assert.ok(snapFiles.includes("state/vm/alpha.raw.runs/files/j1/j1/active"));
		assert.ok(snapFiles.includes("state/egress/alpha/grants.json"));
		assert.ok(snapFiles.includes("state/seen.json"));

		// Excluded items must not exist in snapshot.
		assert.ok(!snapFiles.includes("workspace/alpha/escape-link.txt"));
		assert.ok(!snapFiles.includes("state/vm/alpha.raw"));
		assert.ok(!snapFiles.includes("state/vm/alpha.raw.lock"));
		assert.ok(!snapFiles.includes("state/vm/alpha.raw.runs/active"));
		assert.ok(!snapFiles.includes("state/egress/alpha/blocked.jsonl"));
		assert.ok(!snapFiles.includes("state/server.json"));
		assert.ok(!snapFiles.includes("state/model-auth.json"));
		assert.ok(!snapFiles.includes("state/owner.key"));
		assert.ok(!snapFiles.includes("state/passkeys.json"));
		assert.ok(!snapFiles.includes("state/devices.json"));
		assert.ok(!snapFiles.includes("trash/deleted.txt"));
		assert.ok(!snapFiles.includes("secrets.enc"));

		const restored = await restoreBackup({
			backupDir,
			targetDir: restoredDir,
			now: () => Date.parse("2026-12-09T03:00:00Z"),
		});
		assert.equal(restored.restoredSecrets, false);
		assert.equal(
			readFileSync(path.join(restoredDir, "workspace", "alpha", "notes.md"), "utf8"),
			"# Tracker\nitem 1\n",
		);
		assert.equal(
			readFileSync(
				path.join(restoredDir, "state", "vm", "alpha.raw.runs", "files", "j1", "j1", "report.md"),
				"utf8",
			),
			"job output ok",
		);
		assert.equal(existsSync(path.join(restoredDir, "state", "model-auth.json")), false);
		assert.equal(existsSync(path.join(restoredDir, "state", "passkeys.json")), false);
		assert.equal(existsSync(path.join(restoredDir, "state", "devices.json")), false);

		// Reopen harness on restored dataDir and verify durable bot & transcript survived.
		const reopened = await openFauxBot(restoredDir);
		try {
			const bots = await listBots(reopened.harness);
			const alpha = bots.find((b) => b.slug === "alpha");
			assert.ok(alpha);
			const conv = await reopened.harness.conversation(alpha.conversationId, ctx);
			assert.ok(conv);
			const page = await conv.entries({}, 50, undefined, ctx);
			assert.ok(page.items.some((e) => e.kind === AssistantEntry.kind));
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("online WAL backup succeeds while openBotHarness is open and committing concurrently", async () => {
	const root = makeTempDir("pibot-backup-wal-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "snap");
	const restoredDir = path.join(root, "restored");

	const bot = await openFauxBot(dataDir, {
		responses: [fauxAssistantMessage("committed before online backup")],
		exclusive: true,
	});
	try {
		const created = await createBot(bot.harness, { slug: "livebot", role: "Live bot" });
		const sub = await created.conversation.submit(
			{ type: "input", content: "ping", requestId: "req-wal-1" },
			ctx,
		);
		await sub.wait(ctx);

		// Backup while harness is STILL open and holding WAL + exclusive lock.
		await createBackup({ dataDir, destDir: backupDir });

		// Restore into the LIVE locked dataDir must fail closed!
		await assert.rejects(
			() => restoreBackup({ backupDir, targetDir: dataDir, force: true }),
			/currently running/i,
		);
	} finally {
		await bot.close();
	}

	try {
		await restoreBackup({ backupDir, targetDir: restoredDir });
		const reopened = await openFauxBot(restoredDir);
		try {
			const bots = await listBots(reopened.harness);
			assert.ok(bots.some((b) => b.slug === "livebot"));
		} finally {
			await reopened.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("encrypted --include-secrets writes 0600 secrets.enc without plaintext leaks and fails closed on wrong passphrase", async () => {
	const root = makeTempDir("pibot-backup-secrets-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "snap");
	const restoredDir = path.join(root, "restored");
	const secretToken = "sk-ant-ultra-secret-value-99887766";
	const passkeyCredId = "passkey-cred-id-99887766";
	const passkeyPubKey = "passkey-pub-key-spki-99887766";
	const deviceHash = "device-token-hash-99887766";

	const bot = await openFauxBot(dataDir);
	await bot.close();

	writeFileSync(
		path.join(dataDir, "state", "model-auth.json"),
		JSON.stringify({ anthropic: { apiKey: secretToken } }),
		{ mode: 0o600 },
	);
	writeFileSync(
		path.join(dataDir, "state", "passkeys.json"),
		JSON.stringify([{ id: "pk-1", credentialId: passkeyCredId, publicKey: passkeyPubKey }]),
		{ mode: 0o600 },
	);
	writeFileSync(
		path.join(dataDir, "state", "devices.json"),
		JSON.stringify({ version: 1, devices: [{ id: "dev-1", tokenHash: deviceHash }] }),
		{ mode: 0o600 },
	);
	writeFileSync(path.join(dataDir, "state", "vault.json"), JSON.stringify({ k: "vault-secret" }), {
		mode: 0o600,
	});
	mkdirSync(path.join(dataDir, "state", "browser-sessions"), { recursive: true, mode: 0o700 });
	writeFileSync(
		path.join(dataDir, "state", "browser-sessions", "main.json"),
		JSON.stringify({ cookies: ["sid=secret-cookie"] }),
		{ mode: 0o600 },
	);

	try {
		// Short/missing passphrase must fail.
		await assert.rejects(
			() =>
				createBackup({ dataDir, destDir: backupDir, includeSecrets: true, passphrase: "short" }),
			/at least 8 characters/i,
		);

		await createBackup({
			dataDir,
			destDir: backupDir,
			includeSecrets: true,
			passphrase: "correct-horse-battery",
		});

		const encPath = path.join(backupDir, "secrets.enc");
		assert.equal(existsSync(encPath), true);
		assert.equal(statSync(encPath).mode & 0o777, 0o600);

		// Keep plaintext secret bytes out of every snapshot file (push-outbox.sqlite is only inside secrets.enc).
		for (const rel of collectAllFiles(backupDir)) {
			const content = readFileSync(path.join(backupDir, rel), "utf8");
			assert.equal(content.includes(secretToken), false, `secret leaked in ${rel}`);
			assert.equal(content.includes("secret-cookie"), false, `cookie leaked in ${rel}`);
			assert.equal(content.includes(passkeyCredId), false, `passkey id leaked in ${rel}`);
			assert.equal(content.includes(passkeyPubKey), false, `passkey key leaked in ${rel}`);
			assert.equal(content.includes(deviceHash), false, `device hash leaked in ${rel}`);
		}

		// Wrong passphrase fails closed before creating targetDir.
		await assert.rejects(
			() =>
				restoreBackup({
					backupDir,
					targetDir: restoredDir,
					passphrase: "wrong-passphrase-123",
				}),
			/Wrong backup passphrase/i,
		);
		assert.equal(existsSync(restoredDir), false);

		// Truncated 4-byte GCM auth tag must be rejected before touching targetDir.
		const origEnc = readFileSync(encPath, "utf8");
		const parsedEnc = JSON.parse(origEnc) as { tag: string };
		const shortTag = Buffer.from(parsedEnc.tag, "base64").subarray(0, 4).toString("base64");
		writeFileSync(encPath, JSON.stringify({ ...parsedEnc, tag: shortTag }), { mode: 0o600 });
		await assert.rejects(
			() =>
				restoreBackup({
					backupDir,
					targetDir: restoredDir,
					passphrase: "correct-horse-battery",
				}),
			/malformed secrets\.enc/i,
		);
		writeFileSync(encPath, origEnc, { mode: 0o600 });

		// Correct passphrase restores 0600 secrets identically.
		const restored = await restoreBackup({
			backupDir,
			targetDir: restoredDir,
			passphrase: "correct-horse-battery",
		});
		assert.equal(restored.restoredSecrets, true);
		const authPath = path.join(restoredDir, "state", "model-auth.json");
		assert.equal(readFileSync(authPath, "utf8").includes(secretToken), true);
		assert.equal(statSync(authPath).mode & 0o777, 0o600);
		const passkeysPath = path.join(restoredDir, "state", "passkeys.json");
		assert.equal(readFileSync(passkeysPath, "utf8").includes(passkeyCredId), true);
		assert.equal(readFileSync(passkeysPath, "utf8").includes(passkeyPubKey), true);
		assert.equal(statSync(passkeysPath).mode & 0o777, 0o600);
		const devicesPath = path.join(restoredDir, "state", "devices.json");
		assert.equal(readFileSync(devicesPath, "utf8").includes(deviceHash), true);
		assert.equal(statSync(devicesPath).mode & 0o777, 0o600);
		assert.equal(
			readFileSync(
				path.join(restoredDir, "state", "browser-sessions", "main.json"),
				"utf8",
			).includes("secret-cookie"),
			true,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("restore refuses non-empty target without --force, preserves pre-restore dir with --force, and rejects path traversal", async () => {
	const root = makeTempDir("pibot-backup-guards-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "snap");
	const targetDir = path.join(root, "existing-target");

	const bot = await openFauxBot(dataDir);
	await bot.close();

	try {
		await createBackup({ dataDir, destDir: backupDir });

		mkdirSync(path.join(targetDir, "state", "vm"), { recursive: true });
		writeFileSync(path.join(targetDir, "old-marker.txt"), "keep-me-on-force");
		// Simulate a crashed VM leaving both `<slug>.raw` and a stale `<slug>.raw.lock` (dead PID).
		writeFileSync(path.join(targetDir, "state", "vm", "alpha.raw"), "stale-vm-disk");
		writeFileSync(
			path.join(targetDir, "state", "vm", "alpha.raw.lock"),
			`${JSON.stringify({ pid: 999999999, startedAt: "" })}\n`,
		);

		await assert.rejects(() => restoreBackup({ backupDir, targetDir }), /not empty.*--force/i);

		const res = await restoreBackup({
			backupDir,
			targetDir,
			force: true,
			now: () => Date.parse("2026-12-09T04:00:00Z"),
		});
		assert.ok(res.preRestoreDir);
		assert.equal(
			readFileSync(path.join(res.preRestoreDir, "old-marker.txt"), "utf8"),
			"keep-me-on-force",
		);

		// Manifest omitting state/pibot.sqlite must fail closed.
		const manifest = readAndValidateManifest(backupDir);
		const manifestPath = path.join(backupDir, "manifest.json");
		chmodSync(manifestPath, 0o600);
		writeFileSync(
			manifestPath,
			JSON.stringify({
				...manifest,
				files: manifest.files.filter((f) => f !== "state/pibot.sqlite"),
			}),
		);
		await assert.rejects(
			() => restoreBackup({ backupDir, targetDir: path.join(root, "fresh-missing-db") }),
			/missing state\/pibot\.sqlite/i,
		);

		// Tampered manifest with path traversal must fail closed.
		writeFileSync(
			manifestPath,
			JSON.stringify({ ...manifest, files: [...manifest.files, "../escape.txt"] }),
		);
		await assert.rejects(
			() => restoreBackup({ backupDir, targetDir: path.join(root, "fresh") }),
			/Invalid backup path/i,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pot.sh backup and restore CLI works end-to-end with POT_BACKUP_PASSPHRASE", async () => {
	const root = makeTempDir("pibot-backup-cli-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "cli-snap");
	const restoredDir = path.join(root, "cli-restored");

	const bot = await openFauxBot(dataDir);
	await bot.close();
	writeFileSync(path.join(dataDir, "state", "owner.key"), "0123456789abcdef", { mode: 0o600 });

	const potSh = path.resolve("scripts/pot.sh");
	try {
		const helpOut = execFileSync("sh", [potSh, "backup", "--help"], { encoding: "utf8" });
		assert.match(helpOut, /pot backup <dest-dir>/);

		const backupOut = execFileSync(
			"sh",
			[potSh, "backup", "./cli-snap", "--data", "./data", "--include-secrets"],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, POT_BACKUP_PASSPHRASE: "cli-passphrase-123" },
			},
		);
		assert.match(backupOut, /Backup created:/);
		assert.match(backupOut, /secrets: encrypted/);
		assert.equal(existsSync(backupDir), true);

		const restoreOut = execFileSync(
			"sh",
			[potSh, "restore", "./cli-snap", "--data", "./cli-restored"],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, POT_BACKUP_PASSPHRASE: "cli-passphrase-123" },
			},
		);
		assert.match(restoreOut, /Backup restored to:/);
		assert.equal(
			readFileSync(path.join(restoredDir, "state", "owner.key"), "utf8"),
			"0123456789abcdef",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("restoreBackup rolls back preRestoreDir to targetDir if the final swap rename fails", async () => {
	const root = makeTempDir("pibot-backup-rollback-");
	const dataDir = path.join(root, "data");
	const backupDir = path.join(root, "snap");
	const targetDir = path.join(root, "target");

	const bot = await openFauxBot(dataDir);
	await bot.close();
	await createBackup({ dataDir, destDir: backupDir });

	mkdirSync(path.join(targetDir, "workspace"), { recursive: true });
	writeFileSync(path.join(targetDir, "workspace", "keep.txt"), "original-user-data");

	try {
		const { renameSync } = await import("node:fs");
		let renameCalls = 0;
		await assert.rejects(
			() =>
				restoreBackup({
					backupDir,
					targetDir,
					force: true,
					rename: (from, to) => {
						renameCalls += 1;
						// Call 1 moves targetDir -> preRestoreDir; fail Call 2 (stageDir -> targetDir); allow Call 3 (rollback).
						if (renameCalls === 2) throw new Error("simulated EXDEV swap failure");
						renameSync(from, to);
					},
				}),
			/simulated EXDEV swap failure/,
		);
		assert.equal(renameCalls, 3, "should have rolled back preRestoreDir -> targetDir");
		assert.equal(
			readFileSync(path.join(targetDir, "workspace", "keep.txt"), "utf8"),
			"original-user-data",
			"original targetDir must be restored intact after failed swap",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("backup/restore handles notify.sqlite integrity checks and encrypts push-outbox.sqlite only with includeSecrets", async () => {
	const root = makeTempDir("pibot-backup-notify-");
	const dataDir = path.join(root, "data");
	const plainBackupDir = path.join(root, "snap-plain");
	const secretBackupDir = path.join(root, "snap-secret");
	const restoredPlainDir = path.join(root, "restored-plain");
	const restoredSecretDir = path.join(root, "restored-secret");
	const endpointToken = "secret-push-endpoint-token-xyz";
	const endpoint = `https://fcm.googleapis.com/fcm/send/${endpointToken}`;

	const { openNotifyDb, openPushOutboxDb } = await import("../src/core/notify-db.ts");
	const bot = await openFauxBot(dataDir);
	await bot.close();

	const notifyDb = openNotifyDb(path.join(dataDir, "state"));
	try {
		notifyDb.setSeen("alpha", 15, 1_700_000_000_000);
	} finally {
		notifyDb.close();
	}

	const outboxDb = openPushOutboxDb(path.join(dataDir, "state"));
	try {
		outboxDb.enqueuePush({
			id: "row-1",
			dedupeKey: "reply:alpha:15",
			target: "alpha",
			endpoint,
			topic: "topic-alpha",
			payloadJson: '{"kind":"reply","target":"alpha"}',
			now: 1_700_000_000_000,
		});
	} finally {
		outboxDb.close();
	}

	try {
		await createBackup({ dataDir, destDir: plainBackupDir, includeSecrets: false });
		assert.equal(existsSync(path.join(plainBackupDir, "state", "notify.sqlite")), true);
		assert.equal(existsSync(path.join(plainBackupDir, "state", "push-outbox.sqlite")), false);
		assert.equal(
			readFileSync(path.join(plainBackupDir, "state", "notify.sqlite")).includes(
				Buffer.from(endpointToken),
			),
			false,
		);

		await restoreBackup({ backupDir: plainBackupDir, targetDir: restoredPlainDir });
		const restoredNotify = openNotifyDb(path.join(restoredPlainDir, "state"));
		try {
			assert.equal(restoredNotify.loadSeen().get("alpha"), 15);
		} finally {
			restoredNotify.close();
		}
		assert.equal(existsSync(path.join(restoredPlainDir, "state", "push-outbox.sqlite")), false);

		// Corrupting state/notify.sqlite inside the snapshot must fail closed before restore.
		writeFileSync(path.join(plainBackupDir, "state", "notify.sqlite"), "not-a-sqlite-db");
		await assert.rejects(
			() => restoreBackup({ backupDir: plainBackupDir, targetDir: path.join(root, "bad-restore") }),
			/file is not a database|integrity|SQLITE/i,
		);

		// With includeSecrets: true, push-outbox.sqlite is stored ONLY inside secrets.enc and restored cleanly.
		await createBackup({
			dataDir,
			destDir: secretBackupDir,
			includeSecrets: true,
			passphrase: "correct-horse-battery",
		});
		assert.equal(existsSync(path.join(secretBackupDir, "state", "push-outbox.sqlite")), false);
		for (const rel of collectAllFiles(secretBackupDir)) {
			const buf = readFileSync(path.join(secretBackupDir, rel));
			assert.equal(buf.includes(Buffer.from(endpointToken)), false, `endpoint leaked in ${rel}`);
		}

		await restoreBackup({
			backupDir: secretBackupDir,
			targetDir: restoredSecretDir,
			passphrase: "correct-horse-battery",
		});
		const restoredOutbox = openPushOutboxDb(path.join(restoredSecretDir, "state"));
		try {
			assert.equal(restoredOutbox.outboxStats().pending, 1);
			assert.equal(restoredOutbox.duePushRows(1_700_000_000_000)[0]?.endpoint, endpoint);
		} finally {
			restoredOutbox.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
