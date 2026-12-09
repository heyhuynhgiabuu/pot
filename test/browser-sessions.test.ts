// Atomic `0600` per-bot browser session store tests for `src/core/browser-sessions.ts` (Slice 2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBrowserSessionStore } from "../src/core/browser-sessions.ts";

test("browser session store persists cookies atomically at 0600, reloads across instances, and clears cleanly", () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-sessions-"));
	try {
		const store = createBrowserSessionStore(dataDir, () => 1_700_000_000_000);
		assert.equal(store.hasData("pi"), false);
		assert.equal(store.load("pi"), undefined);

		store.save("pi", [
			{
				name: "sid",
				value: "secret-session-cookie",
				domain: "app.example.com",
				path: "/",
				secure: true,
				httpOnly: true,
				sameSite: "Lax",
			},
		]);
		assert.equal(store.hasData("pi"), true);
		const file = store.fileFor("pi");
		assert.equal(statSync(file).mode & 0o777, 0o600);

		const fresh = createBrowserSessionStore(dataDir);
		const loaded = fresh.load("pi");
		assert.ok(loaded);
		assert.equal(loaded.version, 1);
		assert.equal(loaded.savedAt, 1_700_000_000_000);
		assert.equal(loaded.cookies.length, 1);
		assert.equal(loaded.cookies[0]?.name, "sid");
		assert.equal(loaded.cookies[0]?.value, "secret-session-cookie");

		// Saving an empty list removes the file cleanly.
		fresh.save("pi", []);
		assert.equal(fresh.hasData("pi"), false);
		assert.equal(fresh.clear("pi"), false);

		// Save again and clear explicitly.
		fresh.save("pi", [{ name: "a", value: "b", domain: "example.com" }]);
		assert.equal(fresh.clear("pi"), true);
		assert.equal(fresh.clear("pi"), false);
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("browser session store rejects invalid slugs and path traversal attempts", () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-browser-sessions-bad-"));
	try {
		const store = createBrowserSessionStore(dataDir);
		for (const bad of ["", "../etc", "a/b", ".hidden", "pi.json", "UPPER"]) {
			assert.throws(() => store.fileFor(bad));
			assert.equal(store.load(bad), undefined);
			assert.equal(store.hasData(bad), false);
			assert.equal(store.clear(bad), false);
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
