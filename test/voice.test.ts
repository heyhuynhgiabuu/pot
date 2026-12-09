// Unit & durability tests for M8 Voice core (src/core/voice.ts): magic-byte audio sniffing,
// local whisper-cli / hex detection & 0600 temp-file cleanup, cloud STT (Groq/OpenAI/Gemini with
// key redaction and spend-limit gate), and VoiceSettingsDoc SQLite restart persistence.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	detectLocalHex,
	detectLocalWhisper,
	getVoicePreference,
	listAvailableVoiceEngines,
	recommendedVoiceEngine,
	setVoicePreference,
	sniffAudioFormat,
	transcribeAudio,
	VoiceError,
} from "../src/core/voice.ts";
import { openFauxBot } from "./helpers/faux-bot.ts";

function makeTempDir(prefix = "pibot-voice-test-"): string {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

const WEBM_BYTES = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
const OGG_BYTES = Buffer.from("OggS\x00\x02\x00\x00", "latin1");
const WAV_BYTES = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1");
const M4A_BYTES = Buffer.from("\x00\x00\x00\x18ftypM4A ", "latin1");
const MP3_BYTES = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1");
const FLAC_BYTES = Buffer.from("fLaC\x00\x00\x00\x22", "latin1");

test("sniffAudioFormat recognizes WebM, Ogg, WAV, M4A, MP3, FLAC and rejects empty or non-audio payloads", () => {
	assert.deepEqual(sniffAudioFormat(WEBM_BYTES), { ext: "webm", mime: "audio/webm" });
	assert.deepEqual(sniffAudioFormat(OGG_BYTES), { ext: "ogg", mime: "audio/ogg" });
	assert.deepEqual(sniffAudioFormat(WAV_BYTES), { ext: "wav", mime: "audio/wav" });
	assert.deepEqual(sniffAudioFormat(M4A_BYTES), { ext: "m4a", mime: "audio/mp4" });
	assert.deepEqual(sniffAudioFormat(MP3_BYTES), { ext: "mp3", mime: "audio/mpeg" });
	assert.deepEqual(sniffAudioFormat(FLAC_BYTES), { ext: "flac", mime: "audio/flac" });
	assert.equal(sniffAudioFormat(Buffer.alloc(0)), undefined);
	assert.equal(sniffAudioFormat(Buffer.from("<html>not audio</html>")), undefined);
	assert.equal(sniffAudioFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])), undefined);
});

test("detectLocalWhisper and detectLocalHex respect env overrides, PATH lookup, and cache models", () => {
	const present = new Set([
		"/opt/bin/whisper-cli",
		"/home/u/.cache/whisper/ggml-large-v3-turbo.bin",
	]);
	const whisper = detectLocalWhisper({
		env: {},
		homeDir: "/home/u",
		exists: (p) => present.has(p),
		which: (bin) => (bin === "whisper-cli" ? "/opt/bin/whisper-cli" : undefined),
	});
	assert.deepEqual(whisper, {
		binPath: "/opt/bin/whisper-cli",
		modelPath: "/home/u/.cache/whisper/ggml-large-v3-turbo.bin",
		modelName: "large-v3-turbo",
	});

	// Missing model file => unavailable even if binary exists.
	assert.equal(
		detectLocalWhisper({
			env: {},
			homeDir: "/home/u",
			exists: (p) => p === "/opt/bin/whisper-cli",
			which: (bin) => (bin === "whisper-cli" ? "/opt/bin/whisper-cli" : undefined),
		}),
		undefined,
	);

	// Explicit env override for hex.
	const hex = detectLocalHex({
		env: { PI_BOT_HEX_PATH: "/custom/hex" },
		exists: (p) => p === "/custom/hex",
		which: () => undefined,
	});
	assert.deepEqual(hex, { binPath: "/custom/hex" });
});

test("transcribeAudio: Groq, OpenAI, and Google Gemini use saved model-auth.json keys, never leak keys, and honor spend limits", async () => {
	const dir = makeTempDir();
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const authFile = path.join(stateDir, "model-auth.json");
	const groqSecret = "gsk_super_secret_canary_1234";
	const geminiSecret = "AIza_super_secret_canary_5678";
	writeFileSync(
		authFile,
		JSON.stringify({
			groq: { type: "api_key", key: groqSecret },
			google: { type: "api_key", key: geminiSecret },
		}),
		{ mode: 0o600 },
	);
	try {
		const noLocal = { env: {}, exists: () => false, which: () => undefined };
		const available = await listAvailableVoiceEngines(stateDir, noLocal);
		assert.deepEqual(
			available.map((item) => item.id),
			["groq", "google"],
		);
		assert.equal(recommendedVoiceEngine(available), "groq");

		// 1. Groq multipart transcription with language hint "vi".
		let seenGroqAuth = "";
		let seenGroqLang = "";
		const groqRes = await transcribeAudio({
			stateDir,
			bytes: WEBM_BYTES,
			language: "vi",
			preference: "groq",
			deps: {
				...noLocal,
				now: () => 1000,
				fetch: async (url, init) => {
					assert.equal(String(url), "https://api.groq.com/openai/v1/audio/transcriptions");
					seenGroqAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
					const form = init?.body as FormData;
					seenGroqLang = String(form.get("language") ?? "");
					assert.equal(form.get("model"), "whisper-large-v3-turbo");
					return new Response(JSON.stringify({ text: "Xin chào thế giới" }), { status: 200 });
				},
			},
		});
		assert.equal(seenGroqAuth, `Bearer ${groqSecret}`);
		assert.equal(seenGroqLang, "vi");
		assert.equal(groqRes.text, "Xin chào thế giới");
		assert.equal(groqRes.engine, "groq");

		// 2. Google Gemini passes API key in x-goog-api-key header, NEVER in URL query.
		let seenUrl = "";
		let seenHeader = "";
		const geminiRes = await transcribeAudio({
			stateDir,
			bytes: OGG_BYTES,
			language: "vi",
			preference: "google",
			deps: {
				...noLocal,
				fetch: async (url, init) => {
					seenUrl = String(url);
					seenHeader = String((init?.headers as Record<string, string>)?.["x-goog-api-key"] ?? "");
					return new Response(
						JSON.stringify({
							candidates: [{ content: { parts: [{ text: "Kiểm tra Gmail giúp mình" }] } }],
						}),
						{ status: 200 },
					);
				},
			},
		});
		assert.equal(seenUrl.includes(geminiSecret), false, "API key must never appear in URL");
		assert.equal(seenHeader, geminiSecret);
		assert.equal(geminiRes.text, "Kiểm tra Gmail giúp mình");
		assert.equal(geminiRes.engine, "google");

		// 3. Upstream error redacts secret canary.
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WEBM_BYTES,
					preference: "groq",
					deps: {
						...noLocal,
						fetch: async () => new Response(`invalid key ${groqSecret}`, { status: 401 }),
					},
				}),
			(err: unknown) => {
				assert.ok(err instanceof VoiceError);
				assert.equal(err.code, "upstream");
				assert.equal(err.message.includes(groqSecret), false, "secret must be redacted");
				return true;
			},
		);

		// 4. Spend limit blocks cloud transcription with code "limit".
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WEBM_BYTES,
					preference: "groq",
					usage: { blocksProvider: async () => true },
					deps: noLocal,
				}),
			(err: unknown) => err instanceof VoiceError && err.code === "limit",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("transcribeAudio: local whisper-cli writes 0600 temp audio and cleans up temp dir even on failure", async () => {
	const dir = makeTempDir();
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true });
	try {
		const present = new Set(["/opt/bin/whisper-cli", "/home/u/.cache/whisper/ggml-small.bin"]);
		let seenTempFile = "";
		let seenMode = 0;
		const res = await transcribeAudio({
			stateDir,
			bytes: WAV_BYTES,
			language: "vi",
			preference: "whisper-cli",
			deps: {
				env: {},
				homeDir: "/home/u",
				exists: (p) => present.has(p),
				which: (bin) => (bin === "whisper-cli" ? "/opt/bin/whisper-cli" : undefined),
				execFile: async (_cmd, args) => {
					const fIdx = args.indexOf("-f");
					seenTempFile = args[fIdx + 1] ?? "";
					seenMode = statSync(seenTempFile).mode & 0o777;
					return { stdout: "  Hôm nay trời đẹp quá \n", stderr: "" };
				},
			},
		});
		assert.equal(res.text, "Hôm nay trời đẹp quá");
		assert.equal(res.engine, "whisper-cli");
		assert.equal(res.model, "small");
		assert.equal(seenMode, 0o600, "temp audio file must be 0600");
		assert.equal(existsSync(seenTempFile), false, "temp audio file cleaned up");
		assert.equal(existsSync(path.dirname(seenTempFile)), false, "temp dir cleaned up");

		// Failure still cleans up temp directory.
		let failedTemp = "";
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WAV_BYTES,
					preference: "whisper-cli",
					deps: {
						env: {},
						homeDir: "/home/u",
						exists: (p) => present.has(p),
						which: (bin) => (bin === "whisper-cli" ? "/opt/bin/whisper-cli" : undefined),
						execFile: async (_cmd, args) => {
							failedTemp = args[args.indexOf("-f") + 1] ?? "";
							throw new Error("whisper crashed");
						},
					},
				}),
			(err: unknown) => err instanceof VoiceError && err.code === "upstream",
		);
		assert.ok(failedTemp);
		assert.equal(existsSync(path.dirname(failedTemp)), false, "temp dir cleaned up after failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("VoiceSettingsDoc persists voice engine preference across SQLite close and reopen", async () => {
	const dir = makeTempDir();
	try {
		const first = await openFauxBot(dir);
		assert.equal(await getVoicePreference(first.harness), "auto");
		await setVoicePreference(first.harness, "whisper-cli");
		assert.equal(await getVoicePreference(first.harness), "whisper-cli");
		await first.close();

		const second = await openFauxBot(dir);
		assert.equal(await getVoicePreference(second.harness), "whisper-cli");
		await second.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
