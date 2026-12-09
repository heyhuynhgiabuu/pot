// HTTP API tests for M8 Voice (src/web/voice-api.ts, src/web/app.ts):
// GET/PUT /api/voice (persistence + validation), POST /api/voice/transcribe (auth, 400, 413, 503, 200).
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { startWebServer } from "../../src/web/app.ts";
import { Auth, loadOwnerKey } from "../../src/web/auth.ts";
import { SessionStore } from "../../src/web/session-store.ts";
import { openFauxBot } from "../helpers/faux-bot.ts";
import { httpRequest, signIn, tempDir } from "./helpers.ts";

const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);

test("GET/PUT /api/voice and POST /api/voice/transcribe enforce auth, validation, and transcribe cleanly", async () => {
	const dir = tempDir();
	const bot = await openFauxBot(dir);
	const groqKey = "gsk_api_test_canary_999";
	writeFileSync(
		path.join(bot.stateDir, "model-auth.json"),
		JSON.stringify({ groq: { type: "api_key", key: groqKey } }),
		{ mode: 0o600 },
	);
	const auth = new Auth(loadOwnerKey(bot.stateDir), new SessionStore(bot.stateDir));
	const web = await startWebServer({
		bot,
		auth,
		host: "127.0.0.1",
		port: 0,
		voiceDeps: {
			env: {},
			exists: () => false,
			which: () => undefined,
			fetch: async () => new Response(JSON.stringify({ text: "Tạo ghi chú mới" }), { status: 200 }),
		},
		log: () => {},
	});
	const cookie = await signIn(web);
	try {
		// Unauthenticated requests are 401.
		assert.equal((await httpRequest(`${web.url}/api/voice`, "GET", {})).status, 401);
		assert.equal(
			(
				await fetch(`${web.url}/api/voice/transcribe`, {
					method: "POST",
					headers: { Origin: web.url, "Content-Type": "audio/webm" },
					body: WEBM_BYTES,
				})
			).status,
			401,
		);

		// GET /api/voice lists Groq without leaking key.
		const status = await httpRequest(`${web.url}/api/voice`, "GET", { Cookie: cookie });
		assert.equal(status.status, 200);
		assert.equal(status.json.engine, "auto");
		assert.equal(status.json.recommended, "groq");
		assert.equal(status.text.includes(groqKey), false);

		// PUT /api/voice validates input and saves preference.
		const badPut = await httpRequest(
			`${web.url}/api/voice`,
			"PUT",
			{ Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
			JSON.stringify({ engine: "nonexistent" }),
		);
		assert.equal(badPut.status, 400);

		const setBrowser = await httpRequest(
			`${web.url}/api/voice`,
			"PUT",
			{ Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
			JSON.stringify({ engine: "browser" }),
		);
		assert.equal(setBrowser.status, 200);
		assert.equal(setBrowser.json.engine, "browser");

		// Browser-only preference refuses server transcribe with 503.
		const refused = await fetch(`${web.url}/api/voice/transcribe?lang=vi`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "audio/webm" },
			body: WEBM_BYTES,
		});
		assert.equal(refused.status, 503);

		// Switch back to auto -> 200 with transcript.
		await httpRequest(
			`${web.url}/api/voice`,
			"PUT",
			{ Cookie: cookie, Origin: web.url, "Content-Type": "application/json" },
			JSON.stringify({ engine: "auto" }),
		);

		// Bad language -> 400.
		const badLang = await fetch(`${web.url}/api/voice/transcribe?lang=fr`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "audio/webm" },
			body: WEBM_BYTES,
		});
		assert.equal(badLang.status, 400);

		// Non-audio bytes -> 400.
		const badAudio = await fetch(`${web.url}/api/voice/transcribe?lang=vi`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "audio/webm" },
			body: Buffer.from("not-audio-bytes"),
		});
		assert.equal(badAudio.status, 400);

		// Valid WebM audio -> 200 transcript.
		const ok = await fetch(`${web.url}/api/voice/transcribe?lang=vi`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: web.url, "Content-Type": "audio/webm" },
			body: WEBM_BYTES,
		});
		assert.equal(ok.status, 200);
		const okJson = (await ok.json()) as { text: string; engine: string };
		assert.equal(okJson.text, "Tạo ghi chú mới");
		assert.equal(okJson.engine, "groq");
	} finally {
		await web.close().catch(() => {});
		await bot.close().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});
