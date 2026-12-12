// Headless lazy-loaded voice recording controller (M8, docs/m8-design.md):
// one-click Antigravity-style inline voice input — streams live dictation straight into the composer textarea
// (or records a voice memo to POST /api/voice/transcribe when a server STT engine is chosen / Web Speech is absent).
import { api, UnauthorizedError, type VoiceStatusInfo } from "./api.ts";
import {
	insertTranscript,
	isSafariUserAgent,
	loadVoiceLang,
	selectVoiceMode,
	speechRecognitionLang,
} from "./voice.ts";

export { selectVoiceMode };

export type VoiceSessionState = "idle" | "recording" | "transcribing";

export type VoiceSessionHandle = {
	stop(): void;
	cancel(): void;
};

type SpeechRecognitionEventLike = {
	resultIndex: number;
	results: {
		length: number;
		[index: number]: {
			isFinal: boolean;
			0: { transcript: string };
		};
	};
};

type SpeechRecognitionLike = {
	lang: string;
	continuous: boolean;
	interimResults: boolean;
	onresult: ((event: SpeechRecognitionEventLike) => void) | null;
	onerror: ((event: { error?: string }) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
	abort(): void;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/** Minimal MediaStream surface needed by voice memo recording and track cleanup. */
export type MediaStreamLike = {
	getTracks(): { stop(): void; readonly readyState?: string }[];
};

type MediaRecorderLike = {
	readonly state: string;
	readonly mimeType: string;
	ondataavailable: ((event: { data?: Blob }) => void) | null;
	onerror?: (() => void) | null;
	onstop: (() => void) | null;
	start(): void;
	stop(): void;
};

type MediaRecorderCtor = {
	new (stream: MediaStreamLike, options?: { mimeType?: string }): MediaRecorderLike;
	isTypeSupported?: (mime: string) => boolean;
};

type AudioBufferLike = {
	readonly sampleRate: number;
	readonly length: number;
	readonly numberOfChannels: number;
	getChannelData(channel: number): Float32Array;
};

type AudioContextLike = {
	decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
	close(): Promise<void>;
};

type AudioContextCtor = new () => AudioContextLike;

type BrowserVoiceGlobals = {
	window?: {
		isSecureContext?: boolean;
		SpeechRecognition?: SpeechRecognitionCtor;
		webkitSpeechRecognition?: SpeechRecognitionCtor;
		AudioContext?: AudioContextCtor;
		webkitAudioContext?: AudioContextCtor;
	};
	AudioContext?: AudioContextCtor;
	webkitAudioContext?: AudioContextCtor;
	MediaRecorder?: MediaRecorderCtor;
	navigator?: {
		mediaDevices?: {
			getUserMedia?: (constraints: { audio: boolean }) => Promise<MediaStreamLike>;
		};
	};
};

function browserGlobals(): BrowserVoiceGlobals {
	return globalThis as unknown as BrowserVoiceGlobals;
}

function getSpeechRecognition(): SpeechRecognitionCtor | undefined {
	const win = browserGlobals().window;
	return win?.SpeechRecognition ?? win?.webkitSpeechRecognition;
}

function getMediaRecorder(): MediaRecorderCtor | undefined {
	const g = browserGlobals();
	if (!g.window || !g.MediaRecorder) return undefined;
	if (typeof g.navigator?.mediaDevices?.getUserMedia !== "function") return undefined;
	return g.MediaRecorder;
}

function pickRecorderMime(Ctor: MediaRecorderCtor): string | undefined {
	if (typeof Ctor.isTypeSupported !== "function") return undefined;
	for (const candidate of [
		"audio/webm;codecs=opus",
		"audio/webm",
		"audio/mp4",
		"audio/ogg;codecs=opus",
	]) {
		if (Ctor.isTypeSupported(candidate)) return candidate;
	}
	return undefined;
}

function writeAscii(view: DataView, offset: number, text: string): void {
	for (let i = 0; i < text.length; i += 1) {
		view.setUint8(offset + i, text.charCodeAt(i));
	}
}

function downsampleToMonoFloat32(
	samples: Float32Array,
	inputRate: number,
	targetRate: number,
): Float32Array {
	if (samples.length === 0 || inputRate <= 0 || targetRate <= 0) return new Float32Array(0);
	if (inputRate === targetRate) return samples;
	const ratio = inputRate / targetRate;
	const outLen = Math.max(1, Math.floor(samples.length / ratio));
	const cutoff = Math.min(0.45 * targetRate, 0.45 * inputRate);
	const rc = 1 / (2 * Math.PI * cutoff);
	const dt = 1 / inputRate;
	const alpha = dt / (rc + dt);
	const filtered = new Float32Array(samples.length);
	let prev = samples[0] ?? 0;
	filtered[0] = prev;
	for (let i = 1; i < samples.length; i += 1) {
		prev += alpha * ((samples[i] ?? 0) - prev);
		filtered[i] = prev;
	}
	const out = new Float32Array(outLen);
	for (let i = 0; i < outLen; i += 1) {
		const pos = i * ratio;
		const idx = Math.floor(pos);
		const frac = pos - idx;
		const a = filtered[idx] ?? 0;
		const b = filtered[Math.min(idx + 1, filtered.length - 1)] ?? a;
		out[i] = a + frac * (b - a);
	}
	return out;
}

/** Encode mono Float32 PCM samples (resampled to `targetRate`, default 16 kHz) as a 16-bit PCM WAV Blob. */
export function encodePcm16Wav(
	samples: Float32Array,
	inputRate: number,
	targetRate = 16_000,
): Blob {
	const resampled = downsampleToMonoFloat32(samples, inputRate, targetRate);
	const dataSize = resampled.length * 2;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);
	writeAscii(view, 0, "RIFF");
	view.setUint32(4, 36 + dataSize, true);
	writeAscii(view, 8, "WAVE");
	writeAscii(view, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, targetRate, true);
	view.setUint32(28, targetRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	writeAscii(view, 36, "data");
	view.setUint32(40, dataSize, true);
	for (let i = 0; i < resampled.length; i += 1) {
		const clamped = Math.max(-1, Math.min(1, resampled[i] ?? 0));
		const pcm = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
		view.setInt16(44 + i * 2, pcm, true);
	}
	return new Blob([buffer], { type: "audio/wav" });
}

function mixAudioBufferToMono(audioBuffer: AudioBufferLike): Float32Array {
	const channels = audioBuffer.numberOfChannels;
	const length = audioBuffer.length;
	if (channels <= 0 || length <= 0) return new Float32Array(0);
	if (channels === 1) return audioBuffer.getChannelData(0);
	const mono = new Float32Array(length);
	for (let ch = 0; ch < channels; ch += 1) {
		const data = audioBuffer.getChannelData(ch);
		for (let i = 0; i < length; i += 1) {
			mono[i] = (mono[i] ?? 0) + (data[i] ?? 0) / channels;
		}
	}
	return mono;
}

/** Decode a recorded browser audio Blob and re-encode it to 16 kHz mono PCM WAV (returns `undefined` on fallback). */
export async function convertBlobToWav16kMono(blob: Blob): Promise<Blob | undefined> {
	const g = browserGlobals();
	const Ctor =
		g.AudioContext ??
		g.webkitAudioContext ??
		g.window?.AudioContext ??
		g.window?.webkitAudioContext;
	if (!Ctor) return undefined;
	let audioCtx: AudioContextLike | undefined;
	try {
		audioCtx = new Ctor();
		const encoded = await blob.arrayBuffer();
		const decoded = await audioCtx.decodeAudioData(encoded);
		const mono = mixAudioBufferToMono(decoded);
		if (mono.length === 0 || decoded.sampleRate <= 0) return undefined;
		return encodePcm16Wav(mono, decoded.sampleRate, 16_000);
	} catch {
		return undefined;
	} finally {
		await audioCtx?.close().catch(() => {});
	}
}

const DEFAULT_STOP_TIMEOUT_MS = 1_500;

/** Safely stop every track on a pre-acquired microphone stream promise so mic indicators never leak. */
export function releaseStreamPromise(promise: Promise<MediaStreamLike> | undefined): Promise<void> {
	if (!promise) return Promise.resolve();
	return promise.then(
		(stream) => {
			for (const track of stream.getTracks()) track.stop();
		},
		() => {},
	);
}

function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			signal.removeEventListener("abort", done);
			resolve();
		};
		signal.addEventListener("abort", done, { once: true });
		void promise.finally(done);
	});
}

/**
 * Start a one-click voice session. Streams live speech directly into the composer via `onUpdate`
 * (when Web Speech API is used) or records audio for server transcription via `POST /api/voice/transcribe`.
 */
export async function startVoiceSession(options: {
	draft: string;
	caret: number;
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
	/** Optional override for tests so they don't hit network. */
	status?: VoiceStatusInfo;
	/** Optional microphone stream acquired synchronously inside the click handler (preserves Safari user gesture). */
	streamPromise?: Promise<MediaStreamLike>;
	/** Optional abort signal to cancel cleanly while awaiting status or mic permission. */
	signal?: AbortSignal;
	/** Optional override for Safari detection (tests). */
	isSafari?: boolean;
	/** Optional override for stop watchdog timeout in ms (tests). */
	stopTimeoutMs?: number;
	/** Minimum server memo duration (ms) before stop() submits to transcription; shorter taps cancel cleanly. */
	minDurationMs?: number;
	/** Injectable clock (ms) for deterministic duration checks in tests. */
	now?: () => number;
}): Promise<VoiceSessionHandle> {
	if (browserGlobals().window?.isSecureContext === false) {
		void releaseStreamPromise(options.streamPromise);
		options.onError("Microphone access requires HTTPS (for example via Tailscale Serve).");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}

	const lang = loadVoiceLang();
	let status = options.status;
	if (!status) {
		try {
			status = await api.voiceStatus();
		} catch (cause) {
			if (options.signal?.aborted) {
				void releaseStreamPromise(options.streamPromise);
				return { stop() {}, cancel() {} };
			}
			if (cause instanceof UnauthorizedError) {
				void releaseStreamPromise(options.streamPromise);
				options.onUnauthorized();
				options.onState("idle");
				return { stop() {}, cancel() {} };
			}
			// Fall back to browser dictation if server status check fails.
		}
	}

	if (options.signal?.aborted) {
		void releaseStreamPromise(options.streamPromise);
		return { stop() {}, cancel() {} };
	}

	const SpeechCtor = getSpeechRecognition();
	const RecorderCtor = getMediaRecorder();
	const safari = options.isSafari ?? isSafariUserAgent();
	const mode = selectVoiceMode({
		status,
		hasSpeechRecognition: SpeechCtor !== undefined,
		hasMediaRecorder: RecorderCtor !== undefined,
		isSafari: safari,
	});

	const activeEngine = status?.engine === "auto" ? status.available[0]?.id : status?.engine;
	const preferWav = activeEngine === "handy" || activeEngine === "whisper-cli";
	if (mode === "server" && RecorderCtor) {
		return startServerMemoSession({
			...options,
			RecorderCtor,
			lang,
			preferWav,
		});
	}
	// Wait for any pre-acquired getUserMedia tracks to stop before starting SpeechRecognition so OS mic capture never collides.
	if (options.streamPromise) {
		await awaitWithAbort(releaseStreamPromise(options.streamPromise), options.signal);
		if (options.signal?.aborted) return { stop() {}, cancel() {} };
	}
	if (mode === "browser" && SpeechCtor) {
		return startLiveDictationSession({ ...options, Ctor: SpeechCtor, lang, isSafari: safari });
	}
	options.onError(
		"Voice input is not supported in this browser. Connect Groq, OpenAI, or Gemini in Settings › AI accounts to record voice memos.",
	);
	options.onState("idle");
	return { stop() {}, cancel() {} };
}

function startLiveDictationSession(options: {
	Ctor: SpeechRecognitionCtor;
	draft: string;
	caret: number;
	lang: ReturnType<typeof loadVoiceLang>;
	isSafari: boolean;
	signal?: AbortSignal;
	stopTimeoutMs?: number;
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
}): VoiceSessionHandle {
	const baseDraft = options.draft;
	const baseCaret = options.caret;
	const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
	const rec = new options.Ctor();
	rec.lang = speechRecognitionLang(options.lang);
	rec.continuous = !options.isSafari;
	rec.interimResults = true;

	let finalized = "";
	let ended = false;
	let stopping = false;
	let gotTranscript = false;
	let stoppedByUser = false;
	let reportedError = false;
	let stopTimer: ReturnType<typeof setTimeout> | undefined;

	const clearStopTimer = () => {
		if (stopTimer !== undefined) {
			clearTimeout(stopTimer);
			stopTimer = undefined;
		}
	};

	const onSignalAbort = () => {
		if (ended) return;
		stoppedByUser = true;
		try {
			rec.abort();
		} catch {
			// Ignore already-stopped recognition.
		}
		finish();
	};

	const finish = () => {
		if (ended) return;
		ended = true;
		clearStopTimer();
		options.signal?.removeEventListener("abort", onSignalAbort);
		rec.onresult = null;
		rec.onerror = null;
		rec.onend = null;
		if (!options.signal?.aborted) options.onState("idle");
	};

	options.signal?.addEventListener("abort", onSignalAbort, { once: true });

	rec.onresult = (event) => {
		let interim = "";
		for (let i = event.resultIndex; i < event.results.length; i += 1) {
			const item = event.results[i];
			const chunk = item?.[0]?.transcript ?? "";
			if (item?.isFinal) {
				finalized = `${finalized} ${chunk}`.trim();
			} else {
				interim = `${interim} ${chunk}`.trim();
			}
		}
		const combined = `${finalized} ${interim}`.trim();
		if (combined) {
			gotTranscript = true;
			const next = insertTranscript(baseDraft, baseCaret, combined);
			options.onUpdate(next.text, next.caret);
		}
	};

	rec.onerror = (event) => {
		const code = event.error ?? "error";
		if (code === "not-allowed" || code === "service-not-allowed") {
			reportedError = true;
			options.onError("Microphone access was denied. Allow microphone permission in your browser.");
		} else if (code === "audio-capture") {
			reportedError = true;
			options.onError("No microphone was detected. Check microphone permission and input device.");
		} else if (code === "aborted") {
			if (!stoppedByUser && !reportedError && !options.signal?.aborted) {
				reportedError = true;
				options.onError("Voice input was interrupted. Try again or check microphone permission.");
			}
		} else if (code !== "no-speech") {
			reportedError = true;
			options.onError(`Voice input stopped (${code}).`);
		}
		finish();
	};

	rec.onend = () => {
		if (options.isSafari && !stoppedByUser && !reportedError && !gotTranscript) {
			options.onError(
				"Safari speech recognition stopped without hearing audio. Enable Dictation in system settings, or connect Groq, OpenAI, or Gemini for voice memos.",
			);
		}
		finish();
	};

	try {
		rec.start();
		if (!ended && !options.signal?.aborted) options.onState("recording");
	} catch (cause) {
		reportedError = true;
		options.onError(cause instanceof Error ? cause.message : "Could not start voice input.");
		finish();
		return { stop() {}, cancel() {} };
	}

	return {
		stop() {
			if (ended || stopping) return;
			stopping = true;
			stoppedByUser = true;
			stopTimer = setTimeout(() => {
				try {
					rec.abort();
				} catch {
					// Ignore already-stopped recognition.
				}
				finish();
			}, stopTimeoutMs);
			try {
				rec.stop();
			} catch {
				finish();
			}
		},
		cancel() {
			if (ended) return;
			stoppedByUser = true;
			try {
				rec.abort();
			} catch {
				// Ignore already-stopped recognition.
			}
			finish();
		},
	};
}

async function startServerMemoSession(options: {
	RecorderCtor: MediaRecorderCtor;
	draft: string;
	caret: number;
	lang: ReturnType<typeof loadVoiceLang>;
	preferWav?: boolean;
	streamPromise?: Promise<MediaStreamLike>;
	signal?: AbortSignal;
	stopTimeoutMs?: number;
	minDurationMs?: number;
	now?: () => number;
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
}): Promise<VoiceSessionHandle> {
	const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
	const now = options.now ?? Date.now;
	const minDurationMs = Math.max(0, options.minDurationMs ?? 0);
	const getUserMedia = browserGlobals().navigator?.mediaDevices?.getUserMedia;
	const pendingStream =
		options.streamPromise ??
		getUserMedia?.call(browserGlobals().navigator?.mediaDevices, { audio: true });
	if (!pendingStream) {
		options.onError("Could not access the microphone.");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}
	let stream: MediaStreamLike;
	try {
		stream = await pendingStream;
	} catch (cause) {
		if (options.signal?.aborted) return { stop() {}, cancel() {} };
		options.onError(
			cause instanceof Error &&
				(cause.name === "NotAllowedError" || cause.name === "PermissionDeniedError")
				? "Microphone access was denied. Allow microphone permission in your browser."
				: "Could not access the microphone.",
		);
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}

	const releaseStream = () => {
		for (const track of stream.getTracks()) track.stop();
	};

	if (options.signal?.aborted) {
		releaseStream();
		return { stop() {}, cancel() {} };
	}

	const tracks = stream.getTracks();
	if (tracks.length === 0 || tracks.every((track) => track.readyState === "ended")) {
		releaseStream();
		options.onError("Microphone became unavailable. Try recording again.");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}

	const chunks: Blob[] = [];
	const mimeType = pickRecorderMime(options.RecorderCtor);
	let recorder: MediaRecorderLike;
	try {
		recorder = mimeType
			? new options.RecorderCtor(stream, { mimeType })
			: new options.RecorderCtor(stream);
	} catch {
		try {
			recorder = new options.RecorderCtor(stream);
		} catch (cause) {
			releaseStream();
			options.onError(cause instanceof Error ? cause.message : "Could not record audio.");
			options.onState("idle");
			return { stop() {}, cancel() {} };
		}
	}
	let cancelled = false;
	let stopping = false;
	let finalized = false;
	let stopTimer: ReturnType<typeof setTimeout> | undefined;
	const transcribeAbort = new AbortController();

	const clearStopTimer = () => {
		if (stopTimer !== undefined) {
			clearTimeout(stopTimer);
			stopTimer = undefined;
		}
	};

	const clearRecorderHandlers = () => {
		recorder.ondataavailable = null;
		recorder.onerror = null;
		recorder.onstop = null;
	};

	const cleanupSignal = () => {
		options.signal?.removeEventListener("abort", onSignalAbort);
	};

	const cancelSession = () => {
		if (cancelled) return;
		cancelled = true;
		finalized = true;
		clearStopTimer();
		transcribeAbort.abort();
		cleanupSignal();
		clearRecorderHandlers();
		if (recorder.state !== "inactive") {
			try {
				recorder.stop();
			} catch {
				// Ignore already-stopped recorder.
			}
		}
		releaseStream();
		if (!options.signal?.aborted) options.onState("idle");
	};

	const onSignalAbort = () => {
		cancelSession();
	};
	options.signal?.addEventListener("abort", onSignalAbort, { once: true });

	const finalizeRecording = () => {
		if (finalized) return;
		finalized = true;
		clearStopTimer();
		clearRecorderHandlers();
		releaseStream();
		if (cancelled || options.signal?.aborted) {
			cleanupSignal();
			if (!options.signal?.aborted) options.onState("idle");
			return;
		}
		if (chunks.length === 0) {
			cleanupSignal();
			options.onError("No audio was captured. Check microphone permission and try again.");
			options.onState("idle");
			return;
		}
		const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
		options.onState("transcribing");
		void (async () => {
			try {
				let uploadBlob = blob;
				if (options.preferWav) {
					const wav = await convertBlobToWav16kMono(blob);
					if (cancelled || options.signal?.aborted) return;
					if (wav) uploadBlob = wav;
				}
				const res = await api.transcribeVoice(uploadBlob, {
					lang: options.lang,
					signal: transcribeAbort.signal,
				});
				if (cancelled || options.signal?.aborted) return;
				const spoken = res.text.trim();
				if (spoken) {
					const next = insertTranscript(options.draft, options.caret, spoken);
					options.onUpdate(next.text, next.caret);
				}
			} catch (cause) {
				if (cancelled || options.signal?.aborted) return;
				if (cause instanceof UnauthorizedError) options.onUnauthorized();
				else options.onError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				cleanupSignal();
				if (!cancelled && !options.signal?.aborted) options.onState("idle");
			}
		})();
	};

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) chunks.push(event.data);
	};

	recorder.onerror = () => {
		if (finalized) return;
		cancelled = true;
		finalized = true;
		clearStopTimer();
		cleanupSignal();
		clearRecorderHandlers();
		releaseStream();
		if (!options.signal?.aborted) {
			options.onError("Could not record audio. Check microphone permission and try again.");
			options.onState("idle");
		}
	};

	recorder.onstop = () => {
		finalizeRecording();
	};

	try {
		// No timeslice: Safari audio/mp4 emits a single self-contained ftyp+moov+mdat blob on stop().
		recorder.start();
	} catch (cause) {
		finalized = true;
		cleanupSignal();
		clearRecorderHandlers();
		releaseStream();
		options.onError(cause instanceof Error ? cause.message : "Could not record audio.");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}
	const startedAt = now();
	if (!finalized && !options.signal?.aborted) options.onState("recording");

	return {
		stop() {
			if (cancelled || finalized || stopping) return;
			// Cancel ultra-short bounce/test taps synchronously before calling recorder.stop() so iOS WebKit never
			// stalls on onstop (1500ms watchdog) or uploads a pointless empty header blob.
			if (minDurationMs > 0 && now() - startedAt < minDurationMs) {
				cancelSession();
				return;
			}
			stopping = true;
			if (recorder.state === "inactive") {
				finalizeRecording();
				return;
			}
			stopTimer = setTimeout(() => {
				finalizeRecording();
			}, stopTimeoutMs);
			try {
				recorder.stop();
			} catch {
				finalizeRecording();
			}
		},
		cancel() {
			cancelSession();
		},
	};
}
