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
	loadVoiceLang,
	saveVoiceLang,
	speechRecognitionLang,
	VOICE_LANG_KEY,
} from "../../web/src/voice.ts";
import {
	base64ToInt16,
	bytesToBase64,
	computeRms,
	createPreviewController,
	createSpeechActivityDetector,
	downsampleToPcm16,
	normalizeAudioLevel,
} from "../../web/src/voice-live-audio.ts";
import { startVoiceSession, type VoiceSessionState } from "../../web/src/voice-session.ts";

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
