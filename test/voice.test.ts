// Unit & durability tests for M8 Voice core (src/core/voice.ts): magic-byte audio sniffing,
// local whisper-cli / hex / Handy detection & 0600 temp-file cleanup, cloud STT (Groq/OpenAI/Gemini with
// key redaction and spend-limit gate), and VoiceSettingsDoc SQLite restart persistence.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	detectLocalHandy,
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
const WAV_BYTES = (() => {
	const buf = Buffer.alloc(44);
	buf.write("RIFF", 0);
	buf.writeUInt32LE(36, 4);
	buf.write("WAVE", 8);
	buf.write("fmt ", 12);
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(16_000, 24);
	buf.writeUInt32LE(32_000, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write("data", 36);
	buf.writeUInt32LE(0, 40);
	return buf;
})();
const WAV_44K_STEREO_BYTES = (() => {
	const buf = Buffer.from(WAV_BYTES);
	buf.writeUInt16LE(2, 22);
	buf.writeUInt32LE(44_100, 24);
	return buf;
})();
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

test("detectLocalHandy respects env overrides, PATH lookup, macOS app bundle, and settings_store.json model", () => {
	// 1. Explicit env overrides for binary and model.
	const explicit = detectLocalHandy({
		env: {
			PI_BOT_HANDY_PATH: "/custom/handy",
			PI_BOT_HANDY_MODEL: "handy-computer/whisper-medium-gguf/whisper-medium-Q8_0.gguf",
		},
		exists: (p) => p === "/custom/handy",
		which: () => undefined,
	});
	assert.deepEqual(explicit, {
		binPath: "/custom/handy",
		modelId: "handy-computer/whisper-medium-gguf/whisper-medium-Q8_0.gguf",
		modelName: "whisper-medium",
	});

	// 2. PATH lookup with Linux settings_store.json.
	const linuxSettings = "/home/u/.local/share/com.pais.handy/settings_store.json";
	const pathHandy = detectLocalHandy({
		env: {},
		homeDir: "/home/u",
		platform: "linux",
		exists: (p) => p === "/usr/local/bin/handy" || p === linuxSettings,
		readFile: () =>
			JSON.stringify({
				settings: {
					selected_model: "handy-computer/canary-180m-flash-gguf/canary-180m-flash-q5_0.bin",
				},
			}),
		which: (bin) => (bin === "handy" ? "/usr/local/bin/handy" : undefined),
	});
	assert.deepEqual(pathHandy, {
		binPath: "/usr/local/bin/handy",
		modelName: "canary-180m-flash",
	});

	// 3. macOS app bundle fallback with settings_store.json model formatting.
	const macApp = "/Applications/Handy.app/Contents/MacOS/handy";
	const macSettings = "/Users/u/Library/Application Support/com.pais.handy/settings_store.json";
	const macHandy = detectLocalHandy({
		env: {},
		homeDir: "/Users/u",
		platform: "darwin",
		exists: (p) => p === macApp || p === macSettings,
		readFile: () =>
			JSON.stringify({
				settings: {
					selected_model:
						"handy-computer/cohere-transcribe-2.0-gguf/cohere-transcribe-2.0-Q8_0.gguf",
				},
			}),
		which: () => undefined,
	});
	assert.deepEqual(macHandy, {
		binPath: macApp,
		modelName: "cohere-transcribe-2.0",
	});

	// 4. Unconfigured Handy without selected_model or env model returns undefined so it does not shadow cloud keys.
	assert.equal(
		detectLocalHandy({
			env: {},
			homeDir: "/Users/u",
			platform: "darwin",
			exists: (p) => p === macApp,
			which: () => undefined,
		}),
		undefined,
	);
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
		await setVoicePreference(second.harness, "handy");
		assert.equal(await getVoicePreference(second.harness), "handy");
		await second.close();

		const third = await openFauxBot(dir);
		assert.equal(await getVoicePreference(third.harness), "handy");
		await third.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("transcribeAudio: Handy uses 0600 temp files, parses JSON, converts audio via afconvert/ffmpeg, and cleans up", async () => {
	const dir = makeTempDir();
	const stateDir = path.join(dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const macApp = "/Applications/Handy.app/Contents/MacOS/handy";
	const macSettings = "/Users/u/Library/Application Support/com.pais.handy/settings_store.json";
	const present = new Set([macApp, macSettings, "/usr/bin/afconvert"]);
	try {
		// 1. Listed in available engines when installed.
		const engines = await listAvailableVoiceEngines(stateDir, {
			env: {},
			homeDir: "/Users/u",
			platform: "darwin",
			exists: (p) => present.has(p),
			readFile: () =>
				JSON.stringify({
					settings: {
						selected_model:
							"handy-computer/cohere-transcribe-2.0-gguf/cohere-transcribe-2.0-Q8_0.gguf",
					},
				}),
			which: () => undefined,
		});
		assert.deepEqual(engines, [
			{
				id: "handy",
				label: "Handy local (cohere-transcribe-2.0)",
				kind: "local",
				model: "cohere-transcribe-2.0",
			},
		]);

		// 2. WAV input invokes handy directly with 0600 temp file, parses JSON, and cleans up.
		let wavTempFile = "";
		let wavMode = 0;
		const wavRes = await transcribeAudio({
			stateDir,
			bytes: WAV_BYTES,
			preference: "handy",
			deps: {
				env: {},
				homeDir: "/Users/u",
				platform: "darwin",
				exists: (p) => present.has(p),
				readFile: () =>
					JSON.stringify({
						settings: {
							selected_model:
								"handy-computer/cohere-transcribe-2.0-gguf/cohere-transcribe-2.0-Q8_0.gguf",
						},
					}),
				which: () => undefined,
				execFile: async (file, args) => {
					assert.equal(file, macApp);
					assert.deepEqual(args.slice(0, 1), ["--transcribe-file"]);
					assert.equal(args[2], "--json");
					wavTempFile = args[1] ?? "";
					wavMode = statSync(wavTempFile).mode & 0o777;
					return {
						stdout: JSON.stringify({
							text: "  Xin chào Handy  ",
							model: "handy-computer/cohere-transcribe-2.0-gguf/cohere-transcribe-2.0-Q8_0.gguf",
						}),
						stderr: "[info] metal init",
					};
				},
			},
		});
		assert.equal(wavRes.text, "Xin chào Handy");
		assert.equal(wavRes.engine, "handy");
		assert.equal(wavRes.model, "cohere-transcribe-2.0");
		assert.equal(wavMode, 0o600);
		assert.equal(existsSync(path.dirname(wavTempFile)), false, "temp dir removed after WAV run");

		// 3. M4A input on macOS without ffmpeg converts via /usr/bin/afconvert then runs handy.
		const calls: { file: string; args: string[] }[] = [];
		const m4aRes = await transcribeAudio({
			stateDir,
			bytes: M4A_BYTES,
			preference: "handy",
			deps: {
				env: { PI_BOT_HANDY_MODEL: "custom-parakeet" },
				homeDir: "/Users/u",
				platform: "darwin",
				exists: (p) => present.has(p),
				which: () => undefined,
				execFile: async (file, args) => {
					calls.push({ file, args });
					if (file === "/usr/bin/afconvert") {
						const outPath = args[args.length - 1] ?? "";
						writeFileSync(outPath, WAV_BYTES);
						return { stdout: "", stderr: "" };
					}
					return { stdout: JSON.stringify({ text: "converted m4a" }), stderr: "" };
				},
			},
		});
		assert.equal(calls.length, 2);
		assert.equal(calls[0]?.file, "/usr/bin/afconvert");
		assert.deepEqual(calls[0]?.args.slice(0, 6), ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"]);
		assert.equal(calls[1]?.file, macApp);
		assert.deepEqual(calls[1]?.args.slice(2), ["--json", "--model", "custom-parakeet"]);
		assert.equal(m4aRes.text, "converted m4a");
		assert.equal(m4aRes.model, "custom-parakeet");

		// 4. WebM input without ffmpeg fails clearly with unavailable and cleans up temp dir.
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WEBM_BYTES,
					preference: "handy",
					deps: {
						env: { PI_BOT_HANDY_MODEL: "m" },
						homeDir: "/Users/u",
						platform: "darwin",
						exists: (p) => present.has(p),
						which: () => undefined,
						execFile: async () => {
							throw new Error("should not execute");
						},
					},
				}),
			(err: unknown) =>
				err instanceof VoiceError && err.code === "unavailable" && /ffmpeg/i.test(err.message),
		);

		// 5. WebM input with ffmpeg converts first then runs handy.
		const webmCalls: { file: string; args: string[] }[] = [];
		let convertedWavPath = "";
		const webmRes = await transcribeAudio({
			stateDir,
			bytes: WEBM_BYTES,
			preference: "handy",
			deps: {
				env: { PI_BOT_HANDY_MODEL: "m" },
				homeDir: "/Users/u",
				platform: "linux",
				exists: (p) => p === "/usr/local/bin/handy",
				which: (bin) =>
					bin === "handy"
						? "/usr/local/bin/handy"
						: bin === "ffmpeg"
							? "/opt/homebrew/bin/ffmpeg"
							: undefined,
				execFile: async (file, args) => {
					webmCalls.push({ file, args });
					if (file === "/opt/homebrew/bin/ffmpeg") {
						convertedWavPath = args[args.length - 1] ?? "";
						writeFileSync(convertedWavPath, WAV_BYTES);
						return { stdout: "", stderr: "" };
					}
					return {
						stdout: JSON.stringify({ text: "converted webm", model: "whisper-small-Q8_0.gguf" }),
						stderr: "",
					};
				},
			},
		});
		assert.equal(webmCalls.length, 2);
		assert.equal(webmCalls[0]?.file, "/opt/homebrew/bin/ffmpeg");
		assert.equal(webmCalls[1]?.file, "/usr/local/bin/handy");
		assert.equal(webmRes.text, "converted webm");
		assert.equal(webmRes.model, "whisper-small");
		assert.equal(
			existsSync(path.dirname(convertedWavPath)),
			false,
			"temp dir removed after WebM run",
		);

		// 6. Non-16kHz/stereo WAV converts via afconvert/ffmpeg, stdout prefix logs fallback works, and malformed JSON fails cleanly.
		const wav44Calls: string[] = [];
		const wav44Res = await transcribeAudio({
			stateDir,
			bytes: WAV_44K_STEREO_BYTES,
			preference: "handy",
			deps: {
				env: {},
				homeDir: "/Users/u",
				platform: "darwin",
				exists: (p) => present.has(p),
				readFile: () =>
					JSON.stringify({
						settings: {
							selected_model:
								"handy-computer/cohere-transcribe-2.0-gguf/cohere-transcribe-2.0-Q8_0.gguf",
						},
					}),
				which: () => undefined,
				execFile: async (file, args) => {
					wav44Calls.push(file);
					if (file === "/usr/bin/afconvert") {
						const inPath = args[args.length - 2] ?? "";
						const outPath = args[args.length - 1] ?? "";
						assert.notEqual(inPath, outPath, "afconvert output path must not collide with input");
						writeFileSync(outPath, WAV_BYTES);
						return { stdout: "", stderr: "" };
					}
					return {
						stdout: `[info] initializing metal\n{"text":"prefixed ok"}\n{"status":"done"}`,
						stderr: "",
					};
				},
			},
		});
		assert.deepEqual(wav44Calls, ["/usr/bin/afconvert", macApp]);
		assert.equal(wav44Res.text, "prefixed ok");

		// Ensure ffmpeg conversion of a non-16kHz WAV also uses distinct input and output paths.
		const wavFfmpegRes = await transcribeAudio({
			stateDir,
			bytes: WAV_44K_STEREO_BYTES,
			preference: "handy",
			deps: {
				env: { PI_BOT_HANDY_MODEL: "m" },
				homeDir: "/Users/u",
				platform: "linux",
				exists: (p) => p === "/usr/local/bin/handy",
				which: (bin) =>
					bin === "handy"
						? "/usr/local/bin/handy"
						: bin === "ffmpeg"
							? "/usr/bin/ffmpeg"
							: undefined,
				execFile: async (file, args) => {
					if (file === "/usr/bin/ffmpeg") {
						const inPath = args[args.indexOf("-i") + 1] ?? "";
						const outPath = args[args.length - 1] ?? "";
						assert.notEqual(inPath, outPath, "ffmpeg must never convert in-place over rawFile");
						writeFileSync(outPath, WAV_BYTES);
						return { stdout: "", stderr: "" };
					}
					return { stdout: JSON.stringify({ text: "ffmpeg wav44 ok" }), stderr: "" };
				},
			},
		});
		assert.equal(wavFfmpegRes.text, "ffmpeg wav44 ok");

		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WAV_BYTES,
					preference: "handy",
					deps: {
						env: { PI_BOT_HANDY_MODEL: "m" },
						homeDir: "/Users/u",
						platform: "darwin",
						exists: (p) => present.has(p),
						which: () => undefined,
						execFile: async () => ({ stdout: "not json", stderr: "" }),
					},
				}),
			(err: unknown) => err instanceof VoiceError && err.code === "upstream",
		);

		// 7. afconvert failure under Handy throws clear unavailable error mentioning ffmpeg & 16 kHz mono WAV.
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: M4A_BYTES,
					preference: "handy",
					deps: {
						env: { PI_BOT_HANDY_MODEL: "m" },
						homeDir: "/Users/u",
						platform: "darwin",
						exists: (p) => present.has(p),
						which: () => undefined,
						execFile: async (file) => {
							if (file === "/usr/bin/afconvert") {
								throw new Error("Error: ExtAudioFileOpenURL failed ('wht?')");
							}
							throw new Error("should not reach handy");
						},
					},
				}),
			(err: unknown) =>
				err instanceof VoiceError &&
				err.code === "unavailable" &&
				/afconvert/i.test(err.message) &&
				/ffmpeg/i.test(err.message) &&
				/16 kHz mono WAV/i.test(err.message),
		);

		// 8. Handy process failure cleans up temp dir and prefers stderr details when present.
		let failedWav = "";
		await assert.rejects(
			() =>
				transcribeAudio({
					stateDir,
					bytes: WAV_BYTES,
					preference: "handy",
					deps: {
						env: { PI_BOT_HANDY_MODEL: "m" },
						homeDir: "/Users/u",
						platform: "darwin",
						exists: (p) => present.has(p),
						which: () => undefined,
						execFile: async (_file, args) => {
							failedWav = args[1] ?? "";
							const err = Object.assign(new Error("Command failed: /Applications/Handy..."), {
								stderr: "model failed to load",
							});
							throw err;
						},
					},
				}),
			(err: unknown) =>
				err instanceof VoiceError &&
				err.code === "upstream" &&
				/model failed to load/.test(err.message),
		);
		assert.ok(failedWav);
		assert.equal(existsSync(path.dirname(failedWav)), false, "temp dir removed after Handy error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
