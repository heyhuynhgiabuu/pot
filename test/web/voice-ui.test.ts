// Unit & SSR tests for M8 Voice UI (web/src/voice.ts, web/src/voice-session.ts, web/src/Composer.tsx):
// Antigravity-style one-click inline live dictation straight into the composer textarea (zero extra bar).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	formatVoiceDuration,
	insertTranscript,
	isSafariUserAgent,
	loadVoiceLang,
	saveVoiceLang,
	speechRecognitionLang,
	VOICE_LANG_KEY,
} from "../../web/src/voice.ts";
import {
	base64ToInt16,
	bytesToBase64,
	computeRms,
	createLiveAudioIO,
	createPreviewController,
	createSpeechActivityDetector,
	downsampleToPcm16,
	normalizeAudioLevel,
} from "../../web/src/voice-live-audio.ts";
import {
	convertBlobToWav16kMono,
	encodePcm16Wav,
	selectVoiceMode,
	startVoiceSession,
	type VoiceSessionState,
} from "../../web/src/voice-session.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("insertTranscript inserts spoken text at cursor with smart spacing and never wipes existing draft", () => {
	assert.deepEqual(insertTranscript("", 0, "Xin chào"), { text: "Xin chào", caret: 8 });
	assert.deepEqual(insertTranscript("Hello", 5, "world"), { text: "Hello world", caret: 11 });
	assert.deepEqual(insertTranscript("Hello ", 6, "world"), { text: "Hello world", caret: 11 });
	assert.deepEqual(insertTranscript("Hello world", 6, "beautiful"), {
		text: "Hello beautiful world",
		caret: 15,
	});
	assert.deepEqual(insertTranscript("Draft", 5, "   "), { text: "Draft", caret: 5 });
});

test("speechRecognitionLang, formatVoiceDuration, and localStorage voice lang persistence", () => {
	assert.equal(speechRecognitionLang("vi", "en-US"), "vi-VN");
	assert.equal(speechRecognitionLang("en", "vi-VN"), "en-US");
	assert.equal(speechRecognitionLang("auto", "vi-VN"), "vi-VN");
	assert.equal(speechRecognitionLang("auto", "en-GB"), "en-US");

	assert.equal(formatVoiceDuration(0), "0:00");
	assert.equal(formatVoiceDuration(8), "0:08");
	assert.equal(formatVoiceDuration(75), "1:15");

	const mem = new Map<string, string>();
	const storage = {
		getItem: (k: string) => mem.get(k) ?? null,
		setItem: (k: string, v: string) => {
			mem.set(k, v);
		},
	};
	assert.equal(loadVoiceLang(storage), "auto");
	saveVoiceLang("vi", storage);
	assert.equal(mem.get(VOICE_LANG_KEY), "vi");
	assert.equal(loadVoiceLang(storage), "vi");
});

test("startVoiceSession streams interim and final dictation live straight into draft without duplicating", async () => {
	type FakeRec = {
		lang: string;
		continuous: boolean;
		interimResults: boolean;
		onresult: ((e: unknown) => void) | null;
		onerror: ((e: unknown) => void) | null;
		onend: (() => void) | null;
		start: () => void;
		stop: () => void;
		abort: () => void;
	};
	let instance: FakeRec | undefined;
	class FakeSpeechRecognition {
		lang = "";
		continuous = false;
		interimResults = false;
		onresult: ((e: unknown) => void) | null = null;
		onerror: ((e: unknown) => void) | null = null;
		onend: (() => void) | null = null;
		constructor() {
			instance = this;
		}
		start() {}
		stop() {
			this.onend?.();
		}
		abort() {
			this.onend?.();
		}
	}
	const prevWindow = (globalThis as { window?: unknown }).window;
	(globalThis as { window?: unknown }).window = { SpeechRecognition: FakeSpeechRecognition };
	try {
		const states: VoiceSessionState[] = [];
		const updates: { text: string; caret: number }[] = [];
		const errors: string[] = [];
		const handle = await startVoiceSession({
			draft: "Nhắn cho Scout:",
			caret: 15,
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: (text, caret) => updates.push({ text, caret }),
			onState: (state) => states.push(state),
			onError: (msg) => errors.push(msg),
			onUnauthorized: () => {},
		});
		assert.deepEqual(states, ["recording"]);
		assert.ok(instance);

		// Interim speech appears live inside the draft.
		instance.onresult?.({
			resultIndex: 0,
			results: Object.assign([{ isFinal: false, 0: { transcript: "kiểm tra" } }], { length: 1 }),
		});
		assert.deepEqual(updates.at(-1), { text: "Nhắn cho Scout: kiểm tra", caret: 24 });

		// Finalized phrase + new interim updates cleanly without duplicating "kiểm tra".
		instance.onresult?.({
			resultIndex: 0,
			results: Object.assign(
				[
					{ isFinal: true, 0: { transcript: "kiểm tra Gmail" } },
					{ isFinal: false, 0: { transcript: "giúp tao" } },
				],
				{ length: 2 },
			),
		});
		assert.deepEqual(updates.at(-1), {
			text: "Nhắn cho Scout: kiểm tra Gmail giúp tao",
			caret: 39,
		});

		handle.stop();
		assert.deepEqual(states, ["recording", "idle"]);
		assert.deepEqual(errors, []);
	} finally {
		if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
		else (globalThis as { window?: unknown }).window = prevWindow;
	}
});

test("Composer SSR: renders one-click Start recording mic button with ^M tooltip, zero extra voice bar, zero inline styles", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-voice-ssr-"));
	try {
		const entry = path.join(dir, "entry.tsx");
		const out = path.join(dir, "bundle.cjs");
		writeFileSync(
			entry,
			`
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from ${JSON.stringify(path.join(root, "web/src/Composer.tsx"))};

export function renderComposer() {
	return renderToStaticMarkup(
		<Composer
			slug="pi"
			botName="Pi"
			busy={false}
			text=""
			onText={() => {}}
			inputRef={createRef()}
			onUnauthorized={() => {}}
			onOpenSites={() => {}}
			onQuote={() => {}}
		/>,
	);
}
`,
		);
		await build({
			entryPoints: [entry],
			outfile: out,
			bundle: true,
			format: "cjs",
			platform: "node",
			jsx: "automatic",
			nodePaths: [path.join(root, "node_modules")],
			logLevel: "error",
		});
		const mod = (await import(pathToFileURL(out).href)) as {
			renderComposer: () => string;
		};
		const composerHtml = mod.renderComposer();
		assert.match(composerHtml, /aria-label="Start recording"/);
		assert.match(composerHtml, /title="Start recording \(\^M\)"/);
		assert.match(composerHtml, /aria-label="Start live voice"/);
		assert.doesNotMatch(composerHtml, /voice-bar|Browser dictation/);
		assert.doesNotMatch(composerHtml, /\sstyle=/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("downsampleToPcm16, computeRms, createSpeechActivityDetector, and base64ToInt16 handle speech and silence cleanly", () => {
	const input = new Float32Array([0, 0.5, 1, -0.5, -1, 0]);
	const pcm = downsampleToPcm16(input, 48000, 16000);
	assert.equal(pcm.length, 2);
	const encoded = bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
	const decoded = base64ToInt16(encoded);
	assert.deepEqual([...decoded], [...pcm]);

	assert.equal(computeRms(new Float32Array([0, 0, 0, 0])), 0);
	assert.ok(computeRms(new Float32Array([0.5, -0.5])) > 0.49);
	assert.equal(normalizeAudioLevel(0.001), 0);
	assert.ok(normalizeAudioLevel(0.08) > 0.4 && normalizeAudioLevel(0.08) < 0.7);
	assert.equal(normalizeAudioLevel(0.5), 1);

	const detector = createSpeechActivityDetector({ minRms: 0.01, ratio: 2.2, hangoverMs: 100 });
	assert.equal(detector.observe(0.002, 40), false);
	assert.equal(detector.observe(0.05, 40), true);
	assert.equal(detector.observe(0.002, 40), true);
	assert.equal(detector.observe(0.002, 40), true);
	assert.equal(detector.observe(0.002, 40), false);
});

test("createPreviewController aborts in-flight preview and never plays audio after stop()", async () => {
	let resolveFetch: ((value: { audioBase64: string; mimeType: string }) => void) | undefined;
	let aborted = false;
	let played = 0;
	const ctrl = createPreviewController({
		fetchPreview: (signal) =>
			new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				resolveFetch = resolve;
			}),
		play: async () => {
			played += 1;
			return { stop() {} };
		},
	});
	const pending = ctrl.start();
	// User clicks "Use Puck" before the preview HTTP request returns.
	ctrl.stop();
	assert.equal(aborted, true);
	// Even if the stale fetch promise still resolves, playback must never start.
	resolveFetch?.({ audioBase64: "AQID", mimeType: "audio/pcm;rate=24000" });
	await pending;
	assert.equal(played, 0);
});

test("VoicePickerModal SSR renders Antigravity-style Choose Voice dialog with orb, 8 voices, and zero inline styles", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-voice-picker-ssr-"));
	try {
		const entry = path.join(dir, "entry.tsx");
		writeFileSync(
			entry,
			`
import { renderToStaticMarkup } from "react-dom/server";
import { VoicePickerModal } from ${JSON.stringify(path.join(root, "web/src/VoiceLive.tsx"))};
import { deriveOrbPalette } from ${JSON.stringify(path.join(root, "web/src/VoiceOrb.tsx"))};
export { deriveOrbPalette };
export function render() {
	return renderToStaticMarkup(
		<VoicePickerModal
			botName="Pi Bot"
			selected="Zephyr"
			onSelect={() => {}}
			onPreview={() => {}}
			onConfirm={() => {}}
			onClose={() => {}}
		/>,
	);
}
`,
		);
		const outFile = path.join(dir, "bundle.cjs");
		await build({
			entryPoints: [entry],
			bundle: true,
			platform: "node",
			format: "cjs",
			nodePaths: [path.join(root, "node_modules")],
			outfile: outFile,
			jsx: "automatic",
			logLevel: "error",
		});
		const mod = (await import(pathToFileURL(outFile).href)) as {
			render?: () => string;
			deriveOrbPalette?: (rgb: readonly [number, number, number]) => {
				primary: number[];
				core: number[];
			};
			default?: {
				render?: () => string;
				deriveOrbPalette?: (rgb: readonly [number, number, number]) => {
					primary: number[];
					core: number[];
				};
			};
		};
		const render = mod.render ?? mod.default?.render;
		const deriveOrbPalette = mod.deriveOrbPalette ?? mod.default?.deriveOrbPalette;
		assert.ok(render);
		assert.ok(deriveOrbPalette);
		const pal = deriveOrbPalette([100, 140, 230]);
		assert.deepEqual(pal.primary, [100, 140, 230]);
		assert.ok(pal.core[0] > 180 && pal.core[1] > 200 && pal.core[2] > 230);
		const html = render();
		assert.match(html, /Choose Pi Bot&#x27;s Voice/);
		assert.match(html, /Powered by Gemini Live/);
		assert.match(html, /voice-orb tone-warm/);
		assert.match(html, /<canvas class="voice-orb-canvas"/);
		assert.match(html, /Use Zephyr/);
		assert.match(html, /Bright and clear/);
		assert.doesNotMatch(html, /\sstyle=/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("VoicePickerModal SSR supports OpenAI Realtime provider with Marin voice and switcher", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-voice-picker-oai-ssr-"));
	try {
		const entry = path.join(dir, "entry.tsx");
		writeFileSync(
			entry,
			`
import { renderToStaticMarkup } from "react-dom/server";
import { VoicePickerModal } from ${JSON.stringify(path.join(root, "web/src/VoiceLive.tsx"))};
import { deriveOrbPalette } from ${JSON.stringify(path.join(root, "web/src/VoiceOrb.tsx"))};
export { deriveOrbPalette };
export function render() {
	return renderToStaticMarkup(
		<VoicePickerModal
			botName="Pi Bot"
			selected="marin"
			provider="openai"
			availableProviders={{ openai: true, google: true }}
			onSelect={() => {}}
			onChangeProvider={() => {}}
			onPreview={() => {}}
			onConfirm={() => {}}
			onClose={() => {}}
		/>,
	);
}
`,
		);
		const outFile = path.join(dir, "bundle.cjs");
		await build({
			entryPoints: [entry],
			bundle: true,
			platform: "node",
			format: "cjs",
			nodePaths: [path.join(root, "node_modules")],
			outfile: outFile,
			jsx: "automatic",
			logLevel: "error",
		});
		const mod = (await import(pathToFileURL(outFile).href)) as {
			render?: () => string;
			deriveOrbPalette?: (rgb: readonly [number, number, number]) => {
				primary: number[];
				core: number[];
			};
			default?: {
				render?: () => string;
				deriveOrbPalette?: (rgb: readonly [number, number, number]) => {
					primary: number[];
					core: number[];
				};
			};
		};
		const render = mod.render ?? mod.default?.render;
		const deriveOrbPalette = mod.deriveOrbPalette ?? mod.default?.deriveOrbPalette;
		assert.ok(render);
		assert.ok(deriveOrbPalette);
		const pal = deriveOrbPalette([100, 140, 230]);
		assert.deepEqual(pal.primary, [100, 140, 230]);
		assert.ok(pal.core[0] > 180 && pal.core[1] > 200 && pal.core[2] > 230);
		const html = render();
		assert.match(html, /Powered by OpenAI Realtime \(WebRTC\)/);
		assert.match(html, /Use Marin/);
		assert.match(html, /Clear and natural/);
		assert.match(html, /OpenAI Realtime/);
		assert.match(html, /Gemini Live/);
		assert.doesNotMatch(html, /\sstyle=/i);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isSafariUserAgent and selectVoiceMode prefer server STT on Safari under auto", () => {
	const macSafari =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
	const iosSafari =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
	const iosPwa =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
	const macChrome =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
	const iosChrome =
		"Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1";
	const firefox =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0";

	assert.equal(isSafariUserAgent(macSafari), true);
	assert.equal(isSafariUserAgent(iosSafari), true);
	assert.equal(isSafariUserAgent(iosPwa), true);
	assert.equal(isSafariUserAgent(macChrome), false);
	assert.equal(isSafariUserAgent(iosChrome), false);
	assert.equal(isSafariUserAgent(firefox), false);

	const withServer = {
		engine: "auto" as const,
		available: [
			{
				id: "openai" as const,
				label: "OpenAI",
				kind: "cloud" as const,
				model: "gpt-4o-mini-transcribe",
			},
		],
		recommended: "openai" as const,
		maxBytes: 1024,
	};
	const noServer = {
		engine: "auto" as const,
		available: [],
		recommended: "browser" as const,
		maxBytes: 1024,
	};

	assert.equal(
		selectVoiceMode({
			status: withServer,
			hasSpeechRecognition: true,
			hasMediaRecorder: true,
			isSafari: true,
		}),
		"server",
	);
	assert.equal(
		selectVoiceMode({
			status: withServer,
			hasSpeechRecognition: true,
			hasMediaRecorder: true,
			isSafari: false,
		}),
		"browser",
	);
	assert.equal(
		selectVoiceMode({
			status: noServer,
			hasSpeechRecognition: true,
			hasMediaRecorder: true,
			isSafari: true,
		}),
		"browser",
	);
	assert.equal(
		selectVoiceMode({
			status: { ...withServer, engine: "browser" },
			hasSpeechRecognition: true,
			hasMediaRecorder: true,
			isSafari: true,
		}),
		"browser",
	);
});

test("startVoiceSession reuses pre-acquired streamPromise on Safari, releases tracks on abort/browser mode, and reports HTTPS or empty audio clearly", async () => {
	const g = globalThis as { window?: unknown; MediaRecorder?: unknown; navigator?: unknown };
	const prevWindow = g.window;
	const prevRecorder = g.MediaRecorder;
	const prevNav = g.navigator;

	try {
		// 1. Non-secure context reports HTTPS error and releases stream.
		let stoppedNonSecure = 0;
		const errors1: string[] = [];
		g.window = { isSecureContext: false };
		await startVoiceSession({
			draft: "",
			caret: 0,
			streamPromise: Promise.resolve({
				getTracks: () => [
					{
						stop: () => {
							stoppedNonSecure += 1;
						},
					},
				],
			}),
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: () => {},
			onError: (msg) => errors1.push(msg),
			onUnauthorized: () => {},
		});
		await Promise.resolve();
		assert.equal(stoppedNonSecure, 1);
		assert.match(errors1[0] ?? "", /requires HTTPS/i);

		// 2. Safari + server STT reuses streamPromise without calling getUserMedia again and reports empty capture.
		let getUserMediaCalls = 0;
		let tracksStopped = 0;
		let startedMime: string | undefined;
		class FakeRecorder {
			static isTypeSupported = (mime: string) => mime === "audio/mp4";
			state = "inactive";
			mimeType: string;
			ondataavailable: ((e: { data?: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			constructor(_stream: unknown, opts?: { mimeType?: string }) {
				this.mimeType = opts?.mimeType ?? "";
				startedMime = this.mimeType;
			}
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.onstop?.();
			}
		}
		g.window = { isSecureContext: true, webkitSpeechRecognition: class {} };
		g.MediaRecorder = FakeRecorder;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				language: "en-US",
				mediaDevices: {
					getUserMedia: async () => {
						getUserMediaCalls += 1;
						return { getTracks: () => [] };
					},
				},
			},
		});

		const states2: VoiceSessionState[] = [];
		const errors2: string[] = [];
		const handle = await startVoiceSession({
			draft: "",
			caret: 0,
			isSafari: true,
			streamPromise: Promise.resolve({
				getTracks: () => [
					{
						stop: () => {
							tracksStopped += 1;
						},
					},
				],
			}),
			status: {
				engine: "auto",
				available: [
					{ id: "openai", label: "OpenAI", kind: "cloud", model: "gpt-4o-mini-transcribe" },
				],
				recommended: "openai",
				maxBytes: 1024,
			},
			onUpdate: () => {},
			onState: (s) => states2.push(s),
			onError: (msg) => errors2.push(msg),
			onUnauthorized: () => {},
		});
		assert.equal(getUserMediaCalls, 0, "must reuse pre-acquired streamPromise");
		assert.equal(startedMime, "audio/mp4");
		assert.deepEqual(states2, ["recording"]);
		handle.stop();
		assert.equal(tracksStopped, 1);
		assert.match(errors2[0] ?? "", /No audio was captured/i);

		// 3. Safari browser dictation sets continuous = false, releases unused streamPromise, and reports silent onend.
		let safariRec: { continuous: boolean; onend: (() => void) | null } | undefined;
		class FakeSafariSpeech {
			lang = "";
			continuous = true;
			interimResults = false;
			onresult = null;
			onerror = null;
			onend: (() => void) | null = null;
			constructor() {
				safariRec = this;
			}
			start() {}
			stop() {}
			abort() {}
		}
		let unusedStopped = 0;
		const errors3: string[] = [];
		g.window = { isSecureContext: true, webkitSpeechRecognition: FakeSafariSpeech };
		await startVoiceSession({
			draft: "",
			caret: 0,
			isSafari: true,
			streamPromise: Promise.resolve({
				getTracks: () => [
					{
						stop: () => {
							unusedStopped += 1;
						},
					},
				],
			}),
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: () => {},
			onError: (msg) => errors3.push(msg),
			onUnauthorized: () => {},
		});
		await Promise.resolve();
		assert.equal(
			unusedStopped,
			1,
			"unused streamPromise must be stopped in browser dictation mode",
		);
		assert.equal(safariRec?.continuous, false, "Safari Web Speech must set continuous = false");
		safariRec?.onend?.();
		assert.match(errors3[0] ?? "", /Safari speech recognition stopped without hearing audio/i);
	} finally {
		if (prevWindow === undefined) delete g.window;
		else g.window = prevWindow;
		if (prevRecorder === undefined) delete g.MediaRecorder;
		else g.MediaRecorder = prevRecorder;
		if (prevNav !== undefined) {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
	}
});

test("startVoiceSession cancel aborts in-flight transcribeVoice and suppresses stale updates; resumeWithTimeout never hangs", async () => {
	const { resumeWithTimeout } = await import("../../web/src/voice-live-audio.ts");
	// 1. resumeWithTimeout resolves promptly even when AudioContext.resume() never settles (Safari off-gesture).
	const started = Date.now();
	await resumeWithTimeout(
		{
			state: "suspended",
			resume: () => new Promise<void>(() => {}),
		},
		25,
	);
	assert.ok(Date.now() - started < 500, "resumeWithTimeout must not hang forever");

	// 2. Cancelling a server memo session during transcription aborts the fetch signal and suppresses onUpdate/onError.
	const g = globalThis as unknown as {
		window?: Record<string, unknown>;
		MediaRecorder?: unknown;
		navigator?: unknown;
		fetch?: typeof globalThis.fetch;
	};
	const prevWindow = g.window;
	const prevRecorder = g.MediaRecorder;
	const prevNav = g.navigator;
	const prevFetch = g.fetch;
	try {
		let capturedSignal: AbortSignal | undefined;
		let resolveFetch!: (res: Response) => void;
		g.fetch = ((_url: unknown, init?: RequestInit) => {
			capturedSignal = init?.signal ?? undefined;
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			});
		}) as typeof globalThis.fetch;

		class FakeRecorder {
			state = "inactive";
			mimeType = "audio/webm";
			ondataavailable: ((e: { data?: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({
					data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
				});
				this.onstop?.();
			}
		}

		g.window = { isSecureContext: true };
		g.MediaRecorder = FakeRecorder;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
				},
			},
		});

		const updates: string[] = [];
		const errors: string[] = [];
		const handle = await startVoiceSession({
			draft: "hello",
			caret: 5,
			status: {
				engine: "groq",
				available: [{ id: "groq", label: "Groq", kind: "cloud", model: "whisper-large-v3-turbo" }],
				recommended: "groq",
				maxBytes: 1024,
			},
			onUpdate: (next) => updates.push(next),
			onState: () => {},
			onError: (msg) => errors.push(msg),
			onUnauthorized: () => {},
		});
		handle.stop();
		assert.ok(capturedSignal, "transcribeVoice must receive an AbortSignal");
		assert.equal(capturedSignal?.aborted, false);
		handle.cancel();
		assert.equal(capturedSignal?.aborted, true, "cancel() must abort in-flight transcribeVoice");

		resolveFetch(
			new Response(JSON.stringify({ text: "late transcript", engine: "groq" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(updates, [], "cancelled transcription must never overwrite composer draft");
		assert.deepEqual(errors, []);
	} finally {
		if (prevWindow === undefined) delete g.window;
		else g.window = prevWindow;
		if (prevRecorder === undefined) delete g.MediaRecorder;
		else g.MediaRecorder = prevRecorder;
		if (prevNav !== undefined) {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
		if (prevFetch === undefined) delete g.fetch;
		else g.fetch = prevFetch;
	}
});

test("startVoiceSession awaits releaseStreamPromise before SpeechRecognition.start and recovers cleanly across restart cycles and watchdogs", async () => {
	const g = globalThis as unknown as {
		window?: Record<string, unknown>;
		MediaRecorder?: unknown;
		navigator?: unknown;
		fetch?: typeof globalThis.fetch;
	};
	const prevWindow = g.window;
	const prevRecorder = g.MediaRecorder;
	const prevNav = g.navigator;
	const prevFetch = g.fetch;

	try {
		// 1. Browser dictation awaits streamPromise track cleanup BEFORE calling rec.start(), and supports repeated Start -> Stop -> Start cycles.
		const events: string[] = [];
		let activeRec:
			| {
					onend: (() => void) | null;
					onerror: ((e: { error?: string }) => void) | null;
					aborted: boolean;
					stopBehavior: "normal" | "hang";
					syncEndOnStart: boolean;
			  }
			| undefined;
		let nextSyncEnd = false;
		let nextStopBehavior: "normal" | "hang" = "normal";

		class FakeSpeech {
			lang = "";
			continuous = false;
			interimResults = false;
			onresult = null;
			onerror: ((e: { error?: string }) => void) | null = null;
			onend: (() => void) | null = null;
			aborted = false;
			stopBehavior = nextStopBehavior;
			syncEndOnStart = nextSyncEnd;
			constructor() {
				activeRec = this;
			}
			start() {
				events.push("rec.start");
				if (this.syncEndOnStart) this.onend?.();
			}
			stop() {
				events.push("rec.stop");
				if (this.stopBehavior === "normal") this.onend?.();
			}
			abort() {
				this.aborted = true;
				events.push("rec.abort");
			}
		}

		g.window = { isSecureContext: true, SpeechRecognition: FakeSpeech };
		delete g.MediaRecorder;

		const statesA: VoiceSessionState[] = [];
		const errorsA: string[] = [];
		const handle1 = await startVoiceSession({
			draft: "",
			caret: 0,
			isSafari: false,
			streamPromise: Promise.resolve({
				getTracks: () => [{ stop: () => events.push("track.stop") }],
			}),
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: (s) => statesA.push(s),
			onError: (msg) => errorsA.push(msg),
			onUnauthorized: () => {},
		});
		assert.deepEqual(
			events.slice(0, 2),
			["track.stop", "rec.start"],
			"pre-acquired getUserMedia track must stop before SpeechRecognition.start()",
		);
		assert.deepEqual(statesA, ["recording"]);
		handle1.stop();
		assert.deepEqual(statesA, ["recording", "idle"]);

		// Second cycle starts cleanly after stop.
		const statesB: VoiceSessionState[] = [];
		const handle2 = await startVoiceSession({
			draft: "first",
			caret: 5,
			isSafari: false,
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: (s) => statesB.push(s),
			onError: (msg) => errorsA.push(msg),
			onUnauthorized: () => {},
		});
		assert.deepEqual(statesB, ["recording"]);
		// Unexpected aborted error when !stoppedByUser surfaces a clear error instead of failing silently.
		activeRec?.onerror?.({ error: "aborted" });
		assert.deepEqual(statesB, ["recording", "idle"]);
		assert.match(errorsA[0] ?? "", /Voice input was interrupted/i);
		handle2.stop();

		// 2. Synchronous onend inside rec.start() never overwrites "idle" with "recording".
		nextSyncEnd = true;
		const statesSync: VoiceSessionState[] = [];
		await startVoiceSession({
			draft: "",
			caret: 0,
			isSafari: false,
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: (s) => statesSync.push(s),
			onError: () => {},
			onUnauthorized: () => {},
		});
		nextSyncEnd = false;
		assert.deepEqual(statesSync, ["idle"]);

		// 3. Stuck rec.stop() recovers via stopTimeoutMs watchdog.
		nextStopBehavior = "hang";
		const statesWatchdog: VoiceSessionState[] = [];
		const handleHang = await startVoiceSession({
			draft: "",
			caret: 0,
			isSafari: false,
			stopTimeoutMs: 25,
			status: { engine: "auto", available: [], recommended: "browser", maxBytes: 1024 },
			onUpdate: () => {},
			onState: (s) => statesWatchdog.push(s),
			onError: () => {},
			onUnauthorized: () => {},
		});
		nextStopBehavior = "normal";
		handleHang.stop();
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(activeRec?.aborted, true, "watchdog must abort hung SpeechRecognition");
		assert.deepEqual(statesWatchdog, ["recording", "idle"]);

		// 4. Server memo session: repeated cycles, stop() throw/inactive/watchdog recovery, ended-track guard, and aborted cancel().
		let recorderMode: "normal" | "throwStop" | "alreadyInactive" | "hangStop" = "normal";
		let stoppedTracks = 0;
		class FakeMemoRecorder {
			state = "inactive";
			mimeType = "audio/mp4";
			ondataavailable: ((e: { data?: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			start() {
				this.state = recorderMode === "alreadyInactive" ? "inactive" : "recording";
			}
			stop() {
				if (recorderMode === "throwStop") throw new Error("InvalidStateError");
				this.state = "inactive";
				if (recorderMode === "hangStop") return;
				this.ondataavailable?.({
					data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mp4" }),
				});
				this.onstop?.();
			}
		}

		let transcribeCount = 0;
		g.fetch = (async () => {
			transcribeCount += 1;
			return new Response(JSON.stringify({ text: `clip ${transcribeCount}`, engine: "groq" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof globalThis.fetch;
		g.window = { isSecureContext: true };
		g.MediaRecorder = FakeMemoRecorder;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => ({
						getTracks: () => [
							{
								stop: () => {
									stoppedTracks += 1;
								},
							},
						],
					}),
				},
			},
		});

		const serverStatus = {
			engine: "groq" as const,
			available: [{ id: "groq" as const, label: "Groq", kind: "cloud" as const, model: "whisper" }],
			recommended: "groq" as const,
			maxBytes: 1024,
		};

		// Cycle 1 & Cycle 2 both transcribe cleanly.
		const transcripts: string[] = [];
		for (let i = 0; i < 2; i += 1) {
			const sStates: VoiceSessionState[] = [];
			const h = await startVoiceSession({
				draft: "",
				caret: 0,
				status: serverStatus,
				onUpdate: (next) => transcripts.push(next),
				onState: (s) => sStates.push(s),
				onError: (msg) => assert.fail(`unexpected error on cycle ${i + 1}: ${msg}`),
				onUnauthorized: () => {},
			});
			h.stop();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sStates, ["recording", "transcribing", "idle"]);
		}
		assert.deepEqual(transcripts, ["clip 1", "clip 2"]);
		assert.equal(stoppedTracks, 2);

		// Recovery on stop() throw, already-inactive recorder, and missing onstop watchdog.
		for (const mode of ["throwStop", "alreadyInactive", "hangStop"] as const) {
			recorderMode = mode;
			const sStates: VoiceSessionState[] = [];
			const sErrors: string[] = [];
			const h = await startVoiceSession({
				draft: "",
				caret: 0,
				stopTimeoutMs: 25,
				status: serverStatus,
				onUpdate: () => {},
				onState: (s) => sStates.push(s),
				onError: (msg) => sErrors.push(msg),
				onUnauthorized: () => {},
			});
			h.stop();
			await new Promise((r) => setTimeout(r, 60));
			assert.deepEqual(sStates, ["recording", "idle"], `mode=${mode} must return to idle`);
			assert.match(sErrors[0] ?? "", /No audio was captured/i);
		}
		recorderMode = "normal";

		// Ended-tracks stream fails fast with a clear error.
		const endedErrors: string[] = [];
		const endedStates: VoiceSessionState[] = [];
		await startVoiceSession({
			draft: "",
			caret: 0,
			status: serverStatus,
			streamPromise: Promise.resolve({
				getTracks: () => [{ readyState: "ended", stop() {} }],
			}),
			onUpdate: () => {},
			onState: (s) => endedStates.push(s),
			onError: (msg) => endedErrors.push(msg),
			onUnauthorized: () => {},
		});
		assert.deepEqual(endedStates, ["idle"]);
		assert.match(endedErrors[0] ?? "", /Microphone became unavailable/i);

		// Aborted cancel() must not emit a late "idle" callback into a newer session.
		const abortCtrl = new AbortController();
		const lateStates: VoiceSessionState[] = [];
		const hAborted = await startVoiceSession({
			draft: "",
			caret: 0,
			signal: abortCtrl.signal,
			status: serverStatus,
			onUpdate: () => {},
			onState: (s) => lateStates.push(s),
			onError: () => {},
			onUnauthorized: () => {},
		});
		abortCtrl.abort();
		hAborted.cancel();
		assert.deepEqual(lateStates, ["recording"], "aborted cancel must suppress late idle state");

		// 5. VoiceStatusInfo cache in api.ts reports fresh/stale and clears cleanly.
		const { api, clearVoiceStatusCache, peekVoiceStatus } = await import("../../web/src/api.ts");
		clearVoiceStatusCache();
		assert.equal(peekVoiceStatus(), undefined);
		g.fetch = (async () =>
			new Response(JSON.stringify(serverStatus), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			})) as typeof globalThis.fetch;
		await api.voiceStatus();
		const fresh = peekVoiceStatus(Date.now());
		assert.equal(fresh?.stale, false);
		assert.equal(fresh?.info.engine, "groq");
		const stale = peekVoiceStatus(Date.now() + 31_000);
		assert.equal(stale?.stale, true);
		clearVoiceStatusCache();
		assert.equal(peekVoiceStatus(), undefined);
	} finally {
		if (prevWindow === undefined) delete g.window;
		else g.window = prevWindow;
		if (prevRecorder === undefined) delete g.MediaRecorder;
		else g.MediaRecorder = prevRecorder;
		if (prevNav !== undefined) {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
		if (prevFetch === undefined) delete g.fetch;
		else g.fetch = prevFetch;
	}
});

test("resolveVoiceToggleAction, minDurationMs short-tap cancel, and api voiceStatusEpoch invalidation", async () => {
	// 1. Pure state-machine toggle actions (including 350ms transcribing double-tap guard).
	const { CANCEL_TRANSCRIBE_GUARD_MS, MIN_SERVER_MEMO_MS, resolveVoiceToggleAction } = await import(
		"../../web/src/useVoiceDictation.ts"
	);
	assert.equal(MIN_SERVER_MEMO_MS, 250);
	assert.equal(CANCEL_TRANSCRIBE_GUARD_MS, 350);
	assert.equal(resolveVoiceToggleAction("idle", 0), "start");
	assert.equal(resolveVoiceToggleAction("starting", 0), "cancel");
	assert.equal(resolveVoiceToggleAction("recording", 0), "stop");
	assert.equal(resolveVoiceToggleAction("stopping", 500), "ignore");
	assert.equal(resolveVoiceToggleAction("transcribing", 0), "ignore");
	assert.equal(resolveVoiceToggleAction("transcribing", 349), "ignore");
	assert.equal(resolveVoiceToggleAction("transcribing", 350), "cancel");
	assert.equal(resolveVoiceToggleAction("transcribing", 900), "cancel");

	const g = globalThis as unknown as {
		window?: Record<string, unknown>;
		MediaRecorder?: unknown;
		navigator?: unknown;
		fetch?: typeof globalThis.fetch;
	};
	const prevWindow = g.window;
	const prevRecorder = g.MediaRecorder;
	const prevNav = g.navigator;
	const prevFetch = g.fetch;

	try {
		// 2. Short server memo (< 250ms) cancels synchronously with 0 upload, 0 errors, and no watchdog wait even if onstop hangs.
		let hangOnStop = true;
		let stoppedTracks = 0;
		let transcribeCalls = 0;
		class FakeRecorder {
			state = "inactive";
			mimeType = "audio/mp4";
			ondataavailable: ((e: { data?: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				if (hangOnStop) return;
				this.ondataavailable?.({
					data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mp4" }),
				});
				this.onstop?.();
			}
		}

		g.window = { isSecureContext: true };
		g.MediaRecorder = FakeRecorder;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => ({
						getTracks: () => [
							{
								stop: () => {
									stoppedTracks += 1;
								},
							},
						],
					}),
				},
			},
		});
		g.fetch = (async () => {
			transcribeCalls += 1;
			return new Response(JSON.stringify({ text: "ok", engine: "groq" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof globalThis.fetch;

		const serverStatus = {
			engine: "groq" as const,
			available: [{ id: "groq" as const, label: "Groq", kind: "cloud" as const, model: "whisper" }],
			recommended: "groq" as const,
			maxBytes: 1024,
		};

		let clock = 1_000;
		const shortStates: VoiceSessionState[] = [];
		const shortErrors: string[] = [];
		const hShort = await startVoiceSession({
			draft: "",
			caret: 0,
			minDurationMs: MIN_SERVER_MEMO_MS,
			now: () => clock,
			stopTimeoutMs: 5_000,
			status: serverStatus,
			onUpdate: () => {},
			onState: (s) => shortStates.push(s),
			onError: (msg) => shortErrors.push(msg),
			onUnauthorized: () => {},
		});
		clock += 120;
		hShort.stop();
		assert.deepEqual(shortStates, ["recording", "idle"]);
		assert.deepEqual(shortErrors, []);
		assert.equal(transcribeCalls, 0);
		assert.equal(stoppedTracks, 1);

		// >= 250ms proceeds normally to transcription.
		hangOnStop = false;
		const longStates: VoiceSessionState[] = [];
		const longTexts: string[] = [];
		const hLong = await startVoiceSession({
			draft: "",
			caret: 0,
			minDurationMs: MIN_SERVER_MEMO_MS,
			now: () => clock,
			status: serverStatus,
			onUpdate: (next) => longTexts.push(next),
			onState: (s) => longStates.push(s),
			onError: (msg) => assert.fail(`unexpected error: ${msg}`),
			onUnauthorized: () => {},
		});
		clock += 300;
		hLong.stop();
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(longStates, ["recording", "transcribing", "idle"]);
		assert.deepEqual(longTexts, ["ok"]);
		assert.equal(transcribeCalls, 1);

		// 3. voiceStatusEpoch prevents in-flight GET /api/voice from repopulating cache after clearVoiceStatusCache,
		// and provider mutations invalidate cached voiceStatus.
		const { api, clearVoiceStatusCache, peekVoiceStatus } = await import("../../web/src/api.ts");
		clearVoiceStatusCache();
		let resolveStatus!: (res: Response) => void;
		g.fetch = (() =>
			new Promise<Response>((resolve) => {
				resolveStatus = resolve;
			})) as typeof globalThis.fetch;
		const inflight = api.voiceStatus();
		clearVoiceStatusCache();
		resolveStatus(
			new Response(JSON.stringify(serverStatus), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		await inflight;
		assert.equal(
			peekVoiceStatus(),
			undefined,
			"stale in-flight voiceStatus must not repopulate cache after clear",
		);

		g.fetch = (async (input: unknown) => {
			const url = String(input);
			if (url.includes("/api/voice")) {
				return new Response(JSON.stringify(serverStatus), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ ok: true, imported: [], skipped: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof globalThis.fetch;

		await api.voiceStatus();
		assert.ok(peekVoiceStatus(), "cache populated");
		await api.saveProviderKey("groq", "sk-test");
		assert.equal(peekVoiceStatus(), undefined, "saveProviderKey must clear voiceStatus cache");

		await api.voiceStatus();
		assert.ok(peekVoiceStatus());
		await api.signOutProvider("groq");
		assert.equal(peekVoiceStatus(), undefined, "signOutProvider must clear voiceStatus cache");

		await api.voiceStatus();
		assert.ok(peekVoiceStatus());
		await api.importPiAuth(["groq"]);
		assert.equal(peekVoiceStatus(), undefined, "importPiAuth must clear voiceStatus cache");
	} finally {
		if (prevWindow === undefined) delete g.window;
		else g.window = prevWindow;
		if (prevRecorder === undefined) delete g.MediaRecorder;
		else g.MediaRecorder = prevRecorder;
		if (prevNav !== undefined) {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
		if (prevFetch === undefined) delete g.fetch;
		else g.fetch = prevFetch;
	}
});

test("encodePcm16Wav produces valid 16 kHz mono 16-bit PCM RIFF/WAVE bytes", async () => {
	// 4800 samples at 48 kHz (0.1s) -> 1600 samples at 16 kHz (3200 data bytes + 44 header bytes).
	const samples = new Float32Array(4_800);
	for (let i = 0; i < samples.length; i += 1) {
		samples[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
	}
	const wav = encodePcm16Wav(samples, 48_000);
	assert.equal(wav.type, "audio/wav");
	const buf = await wav.arrayBuffer();
	assert.equal(buf.byteLength, 44 + 1_600 * 2);
	const view = new DataView(buf);
	const ascii = (offset: number, len: number) => Buffer.from(buf, offset, len).toString("latin1");
	assert.equal(ascii(0, 4), "RIFF");
	assert.equal(view.getUint32(4, true), 36 + 3_200);
	assert.equal(ascii(8, 4), "WAVE");
	assert.equal(ascii(12, 4), "fmt ");
	assert.equal(view.getUint32(16, true), 16);
	assert.equal(view.getUint16(20, true), 1); // PCM
	assert.equal(view.getUint16(22, true), 1); // Mono
	assert.equal(view.getUint32(24, true), 16_000);
	assert.equal(view.getUint16(34, true), 16); // 16-bit
	assert.equal(ascii(36, 4), "data");
	assert.equal(view.getUint32(40, true), 3_200);

	const emptyWav = encodePcm16Wav(new Float32Array(0), 48_000);
	assert.equal(emptyWav.size, 44);
});

test("startVoiceSession encodes 16 kHz mono WAV client-side when Handy is active, cancels cleanly during decode, and falls back if decode fails", async () => {
	const g = globalThis as Record<string, unknown>;
	const prevWindow = g.window;
	const prevRecorder = g.MediaRecorder;
	const prevNav = g.navigator;
	const prevFetch = g.fetch;
	const prevAudioCtx = g.AudioContext;
	try {
		let startedMime: string | undefined;
		let uploadedType = "";
		let uploadedPrefix = "";
		let uploadedByteLen = 0;
		let audioCtxClosed = 0;
		class DualMimeRecorder {
			static isTypeSupported = (mime: string) =>
				mime === "audio/webm;codecs=opus" || mime === "audio/mp4";
			state = "inactive";
			mimeType = "";
			ondataavailable: ((e: { data?: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			constructor(_stream: unknown, opts?: { mimeType?: string }) {
				startedMime = opts?.mimeType;
				this.mimeType = opts?.mimeType ?? "";
			}
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({
					data: new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])], { type: "audio/webm" }),
				});
				this.onstop?.();
			}
		}

		class FakeAudioContext {
			async decodeAudioData() {
				const ch0 = new Float32Array(4_800).fill(0.25);
				const ch1 = new Float32Array(4_800).fill(-0.25);
				return {
					sampleRate: 48_000,
					length: 4_800,
					numberOfChannels: 2,
					getChannelData: (ch: number) => (ch === 0 ? ch0 : ch1),
				};
			}
			async close() {
				audioCtxClosed += 1;
			}
		}

		let fetchCalls = 0;
		g.fetch = (async (_url: unknown, init?: RequestInit) => {
			fetchCalls += 1;
			const blob = init?.body as Blob;
			uploadedType = blob.type;
			const bytes = new Uint8Array(await blob.arrayBuffer());
			uploadedByteLen = bytes.byteLength;
			uploadedPrefix = Buffer.from(bytes.slice(0, 4)).toString("latin1");
			return new Response(JSON.stringify({ text: "Xin chào WAV", engine: "handy" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as typeof globalThis.fetch;

		g.window = { isSecureContext: true };
		g.MediaRecorder = DualMimeRecorder;
		g.AudioContext = FakeAudioContext;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
				},
			},
		});

		// 1. Auto with Handy first keeps native WebM recording on Chrome and uploads converted WAV.
		const updates: string[] = [];
		const doneStates: VoiceSessionState[] = [];
		const autoHandle = await startVoiceSession({
			draft: "",
			caret: 0,
			status: {
				engine: "auto",
				available: [
					{
						id: "handy",
						label: "Handy local (cohere-transcribe-2.0)",
						kind: "local",
						model: "cohere-transcribe-2.0",
					},
				],
				recommended: "handy",
				maxBytes: 1024,
			},
			onUpdate: (text) => updates.push(text),
			onState: (s) => doneStates.push(s),
			onError: (msg) => assert.fail(`unexpected error: ${msg}`),
			onUnauthorized: () => {},
		});
		assert.equal(startedMime, "audio/webm;codecs=opus");
		autoHandle.stop();
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(fetchCalls, 1);
		assert.equal(uploadedType, "audio/wav");
		assert.equal(uploadedPrefix, "RIFF");
		assert.equal(uploadedByteLen, 44 + 1_600 * 2);
		assert.equal(audioCtxClosed, 1);
		assert.deepEqual(updates, ["Xin chào WAV"]);
		assert.deepEqual(doneStates, ["recording", "transcribing", "idle"]);

		// 2. Abort while AudioContext.decodeAudioData is pending skips fetch cleanly.
		let resolveDecode!: (buf: unknown) => void;
		g.AudioContext = class PendingAudioContext {
			decodeAudioData() {
				return new Promise((resolve) => {
					resolveDecode = resolve;
				});
			}
			async close() {
				audioCtxClosed += 1;
			}
		};
		fetchCalls = 0;
		const cancelHandle = await startVoiceSession({
			draft: "keep",
			caret: 4,
			status: {
				engine: "handy",
				available: [
					{
						id: "handy",
						label: "Handy local (cohere-transcribe-2.0)",
						kind: "local",
						model: "cohere-transcribe-2.0",
					},
				],
				recommended: "handy",
				maxBytes: 1024,
			},
			onUpdate: () => assert.fail("cancelled decode must not update composer"),
			onState: () => {},
			onError: (msg) => assert.fail(`cancelled decode must not error: ${msg}`),
			onUnauthorized: () => {},
		});
		cancelHandle.stop();
		for (let i = 0; i < 20 && !resolveDecode; i += 1) {
			await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(resolveDecode, "decodeAudioData should start before cancel");
		cancelHandle.cancel();
		resolveDecode({
			sampleRate: 16_000,
			length: 100,
			numberOfChannels: 1,
			getChannelData: () => new Float32Array(100),
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(fetchCalls, 0, "cancelled decode must never upload audio");

		// 3. convertBlobToWav16kMono returns undefined when decode fails or AudioContext is missing.
		g.AudioContext = class FailingAudioContext {
			async decodeAudioData() {
				throw new Error("corrupt audio");
			}
			async close() {}
		};
		assert.equal(
			await convertBlobToWav16kMono(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" })),
			undefined,
		);
		delete g.AudioContext;
		assert.equal(
			await convertBlobToWav16kMono(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" })),
			undefined,
		);
	} finally {
		if (prevWindow === undefined) delete g.window;
		else g.window = prevWindow;
		if (prevRecorder === undefined) delete g.MediaRecorder;
		else g.MediaRecorder = prevRecorder;
		if (prevNav !== undefined) {
			Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
		if (prevFetch === undefined) delete g.fetch;
		else g.fetch = prevFetch;
		if (prevAudioCtx === undefined) delete g.AudioContext;
		else g.AudioContext = prevAudioCtx;
	}
});

test("createLiveAudioIO uses a single AudioContext with AudioWorklet when available and recovers from interrupted state", async () => {
	const g = globalThis as Record<string, unknown>;
	const prevCtx = g.AudioContext;
	const prevWorklet = g.AudioWorkletNode;
	const prevNav = g.navigator;

	let ctxCount = 0;
	let resumeCount = 0;
	let loadedModule = "";
	let closedCtx = false;
	let stoppedTrack = false;
	let disconnectedNodes = 0;
	let stateListener: (() => void) | undefined;
	let workletNode:
		| { port: { onmessage: ((e: { data: Float32Array }) => void) | null; closed: boolean } }
		| undefined;

	class FakeAudioContext {
		sampleRate = 48000;
		state = "running";
		currentTime = 0;
		destination = {};
		audioWorklet = {
			addModule: async (url: string) => {
				loadedModule = url;
			},
		};
		constructor() {
			ctxCount += 1;
		}
		addEventListener(type: string, fn: () => void) {
			if (type === "statechange") stateListener = fn;
		}
		removeEventListener(type: string, fn: () => void) {
			if (type === "statechange" && stateListener === fn) stateListener = undefined;
		}
		async resume() {
			resumeCount += 1;
			this.state = "running";
		}
		async close() {
			closedCtx = true;
		}
		createMediaStreamSource() {
			return {
				connect() {},
				disconnect() {
					disconnectedNodes += 1;
				},
			};
		}
		createScriptProcessor() {
			throw new Error("should prefer AudioWorklet");
		}
		createGain() {
			return {
				gain: { value: 1 },
				connect() {},
				disconnect() {
					disconnectedNodes += 1;
				},
			};
		}
		createBuffer() {
			return { duration: 0.1, copyToChannel() {} };
		}
		createBufferSource() {
			return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
		}
		async decodeAudioData() {
			return { duration: 0.1, copyToChannel() {} };
		}
	}

	class FakeWorkletNode {
		port = {
			onmessage: null as ((e: { data: Float32Array }) => void) | null,
			closed: false,
			close() {
				this.closed = true;
			},
		};
		constructor(_ctx: unknown, name: string) {
			assert.equal(name, "pot-pcm-capture");
			workletNode = this;
		}
		connect() {}
		disconnect() {
			disconnectedNodes += 1;
		}
	}

	let latestCtx: FakeAudioContext | undefined;
	g.AudioContext = class extends FakeAudioContext {
		constructor() {
			super();
			latestCtx = this;
		}
	};
	g.AudioWorkletNode = FakeWorkletNode;
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			mediaDevices: {
				getUserMedia: async () => ({
					getTracks: () => [
						{
							stop() {
								stoppedTrack = true;
							},
						},
					],
				}),
			},
		},
	});
	try {
		const chunks: string[] = [];
		const io = await createLiveAudioIO({
			onPcmChunk: (b64) => chunks.push(b64),
			onError: (msg) => {
				throw new Error(`unexpected error: ${msg}`);
			},
		});
		assert.ok(io);
		assert.equal(ctxCount, 1, "single AudioContext for capture and playback");
		assert.equal(loadedModule, "/voice-worklet.js");
		assert.ok(workletNode);
		const samples = new Float32Array(2048).fill(0.25);
		workletNode.port.onmessage?.({ data: samples });
		assert.equal(chunks.length, 1);

		assert.ok(latestCtx);
		latestCtx.state = "interrupted";
		stateListener?.();
		await Promise.resolve();
		assert.equal(resumeCount, 1, "auto-resumes interrupted iOS audio context");

		io.close();
		assert.equal(stateListener, undefined);
		assert.equal(workletNode.port.closed, true);
		assert.equal(workletNode.port.onmessage, null);
		assert.equal(stoppedTrack, true);
		assert.equal(closedCtx, true);
		assert.equal(disconnectedNodes, 3);
	} finally {
		g.AudioContext = prevCtx;
		g.AudioWorkletNode = prevWorklet;
		if (prevNav === undefined) delete g.navigator;
		else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
	}
});

test("createLiveAudioIO falls back to ScriptProcessor on the single context when AudioWorklet fails", async () => {
	const g = globalThis as Record<string, unknown>;
	const prevCtx = g.AudioContext;
	const prevWorklet = g.AudioWorkletNode;
	const prevNav = g.navigator;

	let ctxCount = 0;
	let scriptUsed = false;
	let processor:
		| {
				onaudioprocess:
					| ((e: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void)
					| null;
		  }
		| undefined;

	class FakeAudioContext {
		sampleRate = 16000;
		state = "running";
		currentTime = 0;
		destination = {};
		audioWorklet = {
			addModule: async () => {
				throw new Error("worklet unsupported");
			},
		};
		constructor() {
			ctxCount += 1;
		}
		async resume() {}
		async close() {}
		createMediaStreamSource() {
			return { connect() {}, disconnect() {} };
		}
		createScriptProcessor() {
			scriptUsed = true;
			processor = { onaudioprocess: null };
			return Object.assign(processor, { connect() {}, disconnect() {} });
		}
		createGain() {
			return { gain: { value: 1 }, connect() {}, disconnect() {} };
		}
		createBuffer() {
			return { duration: 0.1, copyToChannel() {} };
		}
		createBufferSource() {
			return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
		}
		async decodeAudioData() {
			return { duration: 0.1, copyToChannel() {} };
		}
	}

	g.AudioContext = FakeAudioContext;
	g.AudioWorkletNode = class {};
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			mediaDevices: {
				getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
			},
		},
	});
	try {
		const chunks: string[] = [];
		const io = await createLiveAudioIO({
			onPcmChunk: (b64) => chunks.push(b64),
			onError: (msg) => {
				throw new Error(`unexpected error: ${msg}`);
			},
		});
		assert.ok(io);
		assert.equal(ctxCount, 1);
		assert.equal(scriptUsed, true);
		processor?.onaudioprocess?.({
			inputBuffer: { getChannelData: () => new Float32Array(512).fill(0.1) },
		});
		assert.equal(chunks.length, 1);
		io.close();
	} finally {
		g.AudioContext = prevCtx;
		g.AudioWorkletNode = prevWorklet;
		if (prevNav === undefined) delete g.navigator;
		else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
	}
});
