// M11 no-restart sign-in (`pot login` + `SigninTokenStore` + `POST /signin`): verifies 0700/0600 permissions,
// plaintext tokens never written to disk, HMAC tamper & key-rotation refusal, cap eviction, live CLI minting
// without server restart, revokeAll invalidation, and clean failure when no server is running.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey, SESSION_COOKIE } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import {
	clearRunningServer,
	MAX_DISK_SIGNIN_TOKENS,
	readRunningServer,
	SigninTokenStore,
	writeRunningServer,
} from "../../src/web/signin-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, tempDir } from "./helpers.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("SigninTokenStore: 0700 dir / 0600 files, no plaintext on disk, single use, expiry, tamper, rotation, cap, clear", () => {
	const stateDir = tempDir();
	try {
		let now = 1_000_000;
		const key = Buffer.alloc(32, 7);
		const store = new SigninTokenStore(stateDir, key, () => now);
		const token = store.issue(60_000);

		const dir = path.join(stateDir, "signin");
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		const files = readdirSync(dir);
		assert.equal(files.length, 1);
		const tokenFile = path.join(dir, files[0] as string);
		assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
		const raw = readFileSync(tokenFile, "utf8");
		assert.equal(raw.includes(token), false, "plaintext token never stored on disk");
		assert.equal(
			(files[0] as string).includes(token),
			false,
			"filename is SHA-256 hash, not token",
		);

		// Wrong key refuses and cleans up the unverified file.
		const otherKey = new SigninTokenStore(stateDir, Buffer.alloc(32, 9), () => now);
		assert.equal(
			otherKey.consume(token, () => "should-not-run"),
			undefined,
		);
		assert.equal(existsSync(tokenFile), false, "rejected file cleaned up");

		// Fresh token redeems once and deletes its file.
		const t2 = store.issue(60_000);
		assert.equal(
			store.consume(t2, () => "cookie-1"),
			"cookie-1",
		);
		assert.equal(
			store.consume(t2, () => "cookie-2"),
			undefined,
			"single use",
		);

		// Tampered expiry fails HMAC verification.
		const t3 = store.issue(60_000);
		const f3 = path.join(dir, readdirSync(dir)[0] as string);
		const parsed = JSON.parse(readFileSync(f3, "utf8")) as { expires: number; hmac: string };
		writeFileSync(f3, JSON.stringify({ expires: parsed.expires + 999_999, hmac: parsed.hmac }));
		assert.equal(
			store.consume(t3, () => "bad"),
			undefined,
		);
		assert.equal(existsSync(f3), false);

		// Renamed file fails HMAC (hash is bound into the HMAC).
		const t4 = store.issue(60_000);
		const f4 = path.join(dir, readdirSync(dir)[0] as string);
		const fakeName = path.join(dir, `${"a".repeat(64)}.json`);
		renameSync(f4, fakeName);
		assert.equal(
			store.consume(t4, () => "bad"),
			undefined,
		);
		store.prune();
		assert.equal(existsSync(fakeName), false);

		// Expired token is refused.
		const t5 = store.issue(1_000);
		now += 1_001;
		assert.equal(
			store.consume(t5, () => "expired"),
			undefined,
		);

		// Cap evicts oldest tokens when issuing past MAX_DISK_SIGNIN_TOKENS.
		const issued: string[] = [];
		for (let i = 0; i < MAX_DISK_SIGNIN_TOKENS + 2; i++) {
			now += 10;
			issued.push(store.issue(60_000));
		}
		assert.equal(readdirSync(dir).length, MAX_DISK_SIGNIN_TOKENS);
		assert.equal(
			store.consume(issued[0] as string, () => "evicted"),
			undefined,
		);
		assert.equal(
			store.consume(issued[issued.length - 1] as string, () => "latest-ok"),
			"latest-ok",
		);

		// clear() wipes remaining pending tokens.
		store.clear();
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("writeRunningServer / readRunningServer / clearRunningServer handle live PID, dead PID, and PID guard", () => {
	const stateDir = tempDir();
	try {
		writeRunningServer(stateDir, { url: "http://127.0.0.1:8787", pid: process.pid });
		const file = path.join(stateDir, "server.json");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(readRunningServer(stateDir), {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
		});

		// Mismatched PID does not erase another process's server.json.
		clearRunningServer(stateDir, process.pid + 1);
		assert.equal(existsSync(file), true);
		clearRunningServer(stateDir, process.pid);
		assert.equal(existsSync(file), false);

		// Dead PID is reported as not running.
		writeRunningServer(stateDir, { url: "http://127.0.0.1:8787", pid: 999_999_999 });
		assert.equal(readRunningServer(stateDir), undefined);

		// Valid https origin `secureUrl` round-trips; invalid or token-carrying `secureUrl` is dropped.
		writeRunningServer(stateDir, {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
			secureUrl: "https://my-mac.ts.net",
		});
		assert.deepEqual(readRunningServer(stateDir), {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
			secureUrl: "https://my-mac.ts.net",
		});
		writeRunningServer(stateDir, {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
			secureUrl: "https://my-mac.ts.net/signin?token=leak",
		});
		assert.deepEqual(readRunningServer(stateDir), {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
		});
		writeRunningServer(stateDir, {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
			secureUrl: "http://my-mac.ts.net",
		});
		assert.deepEqual(readRunningServer(stateDir), {
			url: "http://127.0.0.1:8787",
			pid: process.pid,
		});
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("scripts/login-cli.ts mints working POST & GET sign-in tokens without server restart and respects revokeAll", async () => {
	const dataDir = tempDir();
	const stateDir = path.join(dataDir, "state");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });

	// Before any server is running, login-cli fails cleanly with exit code 1.
	const stopped = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/login-cli.ts")], {
		env: { ...process.env, PI_BOT_DATA: dataDir },
		encoding: "utf8",
	});
	assert.equal(stopped.status, 1);
	assert.match(stopped.stderr, /Pot is not running/);

	const bot = await openFauxBot(dataDir);
	const ownerKey = loadOwnerKey(stateDir);
	const signinStore = new SigninTokenStore(stateDir, ownerKey);
	const auth = new Auth(ownerKey, new SessionStore(stateDir), undefined, signinStore);
	const web = await startWebServer({ bot, auth, host: "127.0.0.1", port: 0 });
	writeRunningServer(stateDir, { url: web.url, pid: process.pid });

	try {
		const host = new URL(web.url).host;

		// 1. Mint bare token via `--token-only` and redeem via POST /signin without restarting.
		const run1 = spawnSync(
			process.execPath,
			[path.join(REPO_ROOT, "scripts/login-cli.ts"), "--token-only"],
			{ env: { ...process.env, PI_BOT_DATA: dataDir }, encoding: "utf8" },
		);
		assert.equal(run1.status, 0, run1.stderr);
		const token1 = run1.stdout.trim();
		assert.match(token1, /^[A-Za-z0-9_-]{43}$/);

		const postSignIn = await httpRequest(
			`${web.url}/signin`,
			"POST",
			{
				Host: host,
				Origin: web.url,
				"Content-Type": "application/x-www-form-urlencoded",
			},
			`token=${encodeURIComponent(token1)}`,
		);
		assert.equal(postSignIn.status, 200);
		const cookie1 = (postSignIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] as string;
		assert.match(cookie1, new RegExp(`^${SESSION_COOKIE}=v2\\.`));
		assert.equal(
			(await httpRequest(`${web.url}/api/bots`, "GET", { Host: host, Cookie: cookie1 })).status,
			200,
		);

		// 2. Mint a second link, then trigger Sign out everywhere — the unused CLI link must be voided.
		const run2 = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/login-cli.ts")], {
			env: { ...process.env, PI_BOT_DATA: dataDir },
			encoding: "utf8",
		});
		assert.equal(run2.status, 0, run2.stderr);
		const linkMatch = /http:\/\/127\.0\.0\.1:\d+\/signin\?token=([A-Za-z0-9_-]{43})/.exec(
			run2.stdout,
		);
		assert.ok(linkMatch, `expected sign-in link in stdout: ${run2.stdout}`);
		const link2 = linkMatch[0];

		const revoked = await httpRequest(
			`${web.url}/api/sessions/revoke-all`,
			"POST",
			{ Host: host, Origin: web.url, Cookie: cookie1, "Content-Type": "application/json" },
			"{}",
		);
		assert.equal(revoked.status, 200);

		assert.equal((await httpRequest(link2, "GET", { Host: host })).status, 401);

		// 3. Running `login-cli.ts` right after Sign out everywhere mints a fresh working link without restart.
		const run3 = spawnSync(
			process.execPath,
			[path.join(REPO_ROOT, "scripts/login-cli.ts"), "--token-only"],
			{ env: { ...process.env, PI_BOT_DATA: dataDir }, encoding: "utf8" },
		);
		assert.equal(run3.status, 0, run3.stderr);
		const token3 = run3.stdout.trim();
		const ok3 = await httpRequest(`${web.url}/signin?token=${token3}`, "GET", { Host: host });
		assert.equal(ok3.status, 200);

		// 4. When server.json carries `secureUrl`, `login-cli.ts --qr` prints both local + Tailscale links and QR.
		writeRunningServer(stateDir, {
			url: web.url,
			pid: process.pid,
			secureUrl: "https://my-mac.ts.net",
		});
		const run4 = spawnSync(
			process.execPath,
			[path.join(REPO_ROOT, "scripts/login-cli.ts"), "--qr"],
			{ env: { ...process.env, PI_BOT_DATA: dataDir }, encoding: "utf8" },
		);
		assert.equal(run4.status, 0, run4.stderr);
		assert.match(run4.stdout, /http:\/\/127\.0\.0\.1:\d+\/signin\?token=[A-Za-z0-9_-]{43}/);
		assert.match(run4.stdout, /https:\/\/my-mac\.ts\.net\/signin\?token=[A-Za-z0-9_-]{43}/);
		assert.match(run4.stdout, /[█▀▄]/, "--qr prints Unicode half-block QR");
	} finally {
		clearRunningServer(stateDir, process.pid);
		await web.close();
		await bot.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
