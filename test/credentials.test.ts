// Credentials: missing file = {}, broken existing file throws (fail closed, never written), atomic 0600 writes.
import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	fileCredentialStore,
	loadOrCreateDeviceId,
	modelAuthPath,
} from "../src/core/credentials.ts";

test("missing auth file reads as empty", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const store = fileCredentialStore(path.join(dir, "auth.json"));
		assert.deepEqual(await store.list(), []);
		assert.equal(await store.read("anthropic"), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a broken existing auth file throws and is never written", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "auth.json");
		writeFileSync(file, "{not json", { mode: 0o600 });
		const store = fileCredentialStore(file);
		await assert.rejects(() => store.read("anthropic"), /not valid JSON/);
		await assert.rejects(() => store.list(), /not valid JSON/);
		await assert.rejects(
			() => store.modify("anthropic", async () => ({ type: "api_key", key: "k" })),
			/not valid JSON/,
		);
		await assert.rejects(() => store.delete("anthropic"), /not valid JSON/);
		// Fail closed: the broken file is untouched, and no temp file was left behind.
		assert.equal(readFileSync(file, "utf8"), "{not json");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".tmp")),
			[],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a non-object auth file throws", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "auth.json");
		writeFileSync(file, "[1,2]", { mode: 0o600 });
		await assert.rejects(() => fileCredentialStore(file).list(), /must contain a JSON object/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("modify writes atomically at 0600 and leaves no temp file", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "auth.json");
		const store = fileCredentialStore(file);
		const stored = await store.modify("anthropic", async () => ({
			type: "api_key",
			key: "secret-key",
		}));
		assert.deepEqual(stored, { type: "api_key", key: "secret-key" });
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".tmp")),
			[],
		);
		const onDisk: unknown = JSON.parse(readFileSync(file, "utf8"));
		assert.deepEqual(onDisk, { anthropic: { type: "api_key", key: "secret-key" } });

		// A pre-existing file with loose permissions is tightened by the next write.
		chmodSync(file, 0o644);
		await store.modify("anthropic", async () => ({ type: "api_key", key: "rotated" }));
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".tmp")),
			[],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("modify returning undefined preserves the stored credential and resolves to current", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "model-auth.json");
		const store = fileCredentialStore(file);
		assert.equal(
			await store.modify("openai", async (cur) => {
				assert.equal(cur, undefined);
				return undefined;
			}),
			undefined,
		);
		assert.equal(existsSync(file), false);

		const initial = { type: "api_key" as const, key: "keep-me" };
		await store.modify("openai", async () => initial);
		const resolved = await store.modify("openai", async (cur) => {
			assert.deepEqual(cur, initial);
			return undefined;
		});
		assert.deepEqual(resolved, initial);
		assert.deepEqual(await store.read("openai"), initial);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent double-checked OAuth refresh runs once, persists rotated token at 0600, and returns it to both callers", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "model-auth.json");
		const store = fileCredentialStore(file);
		await store.modify("openai", async () => ({
			type: "oauth",
			access: "old-access",
			refresh: "old-refresh",
			expires: 100,
		}));

		let refreshCalls = 0;
		const refreshIfExpired = () =>
			store.modify("openai", async (current) => {
				if (current?.type === "oauth" && current.expires > 500) {
					return undefined;
				}
				refreshCalls += 1;
				await new Promise((resolve) => setTimeout(resolve, 25));
				return {
					type: "oauth",
					access: "new-access",
					refresh: "rotated-refresh",
					expires: 1000,
				};
			});

		const [first, second] = await Promise.all([refreshIfExpired(), refreshIfExpired()]);
		assert.equal(refreshCalls, 1);
		const expected = {
			type: "oauth",
			access: "new-access",
			refresh: "rotated-refresh",
			expires: 1000,
		};
		assert.deepEqual(first, expected);
		assert.deepEqual(second, expected);
		assert.deepEqual(await store.read("openai"), expected);
		assert.equal(statSync(file).mode & 0o777, 0o600);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("abort before fn throws without writing; abort after fn returns a rotated token still persists the write", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const file = path.join(dir, "model-auth.json");
		const store = fileCredentialStore(file);

		const preAborted = new AbortController();
		preAborted.abort();
		let fnCalled = false;
		await assert.rejects(
			() =>
				store.modify(
					"openai",
					async () => {
						fnCalled = true;
						return { type: "api_key", key: "never" };
					},
					{ signal: preAborted.signal },
				),
			/AbortError|aborted/i,
		);
		assert.equal(fnCalled, false);
		assert.equal(await store.read("openai"), undefined);

		const midAbort = new AbortController();
		const rotated = {
			type: "oauth" as const,
			access: "rotated-access",
			refresh: "rotated-refresh",
			expires: 2000,
		};
		const res = await store.modify(
			"openai",
			async () => {
				midAbort.abort();
				return rotated;
			},
			{ signal: midAbort.signal },
		);
		assert.deepEqual(res, rotated);
		assert.deepEqual(await store.read("openai"), rotated);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadOrCreateDeviceId creates a 0600 UUID in 0700 stateDir and reuses it across calls", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const stateDir = path.join(dir, "state");
		const first = loadOrCreateDeviceId(stateDir);
		assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		assert.equal(statSync(stateDir).mode & 0o777, 0o700);
		const file = path.join(stateDir, "device.id");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(loadOrCreateDeviceId(stateDir), first);

		// Invalid contents are replaced atomically.
		writeFileSync(file, "not-a-uuid\n", { mode: 0o600 });
		const regenerated = loadOrCreateDeviceId(stateDir);
		assert.match(regenerated, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
		assert.notEqual(regenerated, "not-a-uuid");
		assert.equal(loadOrCreateDeviceId(stateDir), regenerated);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("modelAuthPath defaults to <stateDir>/model-auth.json and respects PI_BOT_AUTH", () => {
	const prev = process.env.PI_BOT_AUTH;
	try {
		delete process.env.PI_BOT_AUTH;
		assert.equal(modelAuthPath("/tmp/pibot/state"), "/tmp/pibot/state/model-auth.json");
		process.env.PI_BOT_AUTH = "/tmp/override-auth.json";
		assert.equal(modelAuthPath("/tmp/pibot/state"), "/tmp/override-auth.json");
	} finally {
		if (prev === undefined) delete process.env.PI_BOT_AUTH;
		else process.env.PI_BOT_AUTH = prev;
	}
});

test("a delete issued during a slow modify is not undone", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-cred-"));
	try {
		const store = fileCredentialStore(path.join(dir, "auth.json"));
		await store.modify("a", async () => ({ type: "api_key", key: "ka" }));
		const slow = store.modify("b", async () => {
			await new Promise((r) => setTimeout(r, 50));
			return { type: "api_key", key: "kb" };
		});
		await new Promise((r) => setTimeout(r, 5));
		const del = store.delete("a");
		await Promise.all([slow, del]);
		assert.equal(await store.read("a"), undefined);
		assert.deepEqual(await store.read("b"), { type: "api_key", key: "kb" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
