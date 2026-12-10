// Headless lazy-loaded voice recording controller (M8, docs/m8-design.md):
// one-click Antigravity-style inline voice input — streams live dictation straight into the composer textarea
// (or records a voice memo to POST /api/voice/transcribe when a server STT engine is chosen / Web Speech is absent).
import { api, UnauthorizedError, type VoiceStatusInfo } from "./api.ts";
import {
	insertTranscript,
	isSafariUserAgent,
	loadVoiceLang,
	speechRecognitionLang,
} from "./voice.ts";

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
	getTracks(): { stop(): void }[];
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

type BrowserVoiceGlobals = {
	window?: {
		isSecureContext?: boolean;
		SpeechRecognition?: SpeechRecognitionCtor;
		webkitSpeechRecognition?: SpeechRecognitionCtor;
	};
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

/** Decide whether to record a server voice memo, use browser Web Speech, or report unsupported. */
export function selectVoiceMode(options: {
	status?: VoiceStatusInfo;
	hasSpeechRecognition: boolean;
	hasMediaRecorder: boolean;
	isSafari: boolean;
}): "server" | "browser" | "unsupported" {
	const { status, hasSpeechRecognition, hasMediaRecorder, isSafari } = options;
	const explicitServerEngine =
		status !== undefined &&
		status.engine !== "auto" &&
		status.engine !== "browser" &&
		status.available.some((item) => item.id === status.engine);
	// Safari's webkitSpeechRecognition often stalls or drops audio (especially in iOS PWA / over Tailscale),
	// so prefer MediaRecorder + server STT whenever any backend is configured under `auto`.
	const safariAutoServerEngine =
		isSafari && status !== undefined && status.engine === "auto" && status.available.length > 0;
	const fallbackServerEngine =
		!hasSpeechRecognition &&
		status !== undefined &&
		status.engine !== "browser" &&
		status.available.length > 0;
	if (
		hasMediaRecorder &&
		(explicitServerEngine || safariAutoServerEngine || fallbackServerEngine)
	) {
		return "server";
	}
	if (hasSpeechRecognition) return "browser";
	return "unsupported";
}

/** Safely stop every track on a pre-acquired microphone stream promise so mic indicators never leak. */
export function releaseStreamPromise(promise: Promise<MediaStreamLike> | undefined): void {
	if (!promise) return;
	void promise.then(
		(stream) => {
			for (const track of stream.getTracks()) track.stop();
		},
		() => {},
	);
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
}): Promise<VoiceSessionHandle> {
	if (browserGlobals().window?.isSecureContext === false) {
		releaseStreamPromise(options.streamPromise);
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
				releaseStreamPromise(options.streamPromise);
				return { stop() {}, cancel() {} };
			}
			if (cause instanceof UnauthorizedError) {
				releaseStreamPromise(options.streamPromise);
				options.onUnauthorized();
				options.onState("idle");
				return { stop() {}, cancel() {} };
			}
			// Fall back to browser dictation if server status check fails.
		}
	}

	if (options.signal?.aborted) {
		releaseStreamPromise(options.streamPromise);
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

	if (mode === "server" && RecorderCtor) {
		return startServerMemoSession({
			...options,
			RecorderCtor,
			lang,
		});
	}
	releaseStreamPromise(options.streamPromise);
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
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
}): VoiceSessionHandle {
	const baseDraft = options.draft;
	const baseCaret = options.caret;
	const rec = new options.Ctor();
	rec.lang = speechRecognitionLang(options.lang);
	rec.continuous = !options.isSafari;
	rec.interimResults = true;

	let finalized = "";
	let ended = false;
	let gotTranscript = false;
	let stoppedByUser = false;
	let reportedError = false;

	const finish = () => {
		if (ended) return;
		ended = true;
		rec.onresult = null;
		rec.onerror = null;
		rec.onend = null;
		options.onState("idle");
	};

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
		} else if (code !== "aborted" && code !== "no-speech") {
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
		options.onState("recording");
	} catch (cause) {
		reportedError = true;
		options.onError(cause instanceof Error ? cause.message : "Could not start voice input.");
		finish();
		return { stop() {}, cancel() {} };
	}

	return {
		stop() {
			if (ended) return;
			stoppedByUser = true;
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
	streamPromise?: Promise<MediaStreamLike>;
	signal?: AbortSignal;
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
}): Promise<VoiceSessionHandle> {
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

	const chunks: Blob[] = [];
	const mimeType = pickRecorderMime(options.RecorderCtor);
	let recorder: MediaRecorderLike;
	try {
		recorder = mimeType
			? new options.RecorderCtor(stream, { mimeType })
			: new options.RecorderCtor(stream);
	} catch {
		recorder = new options.RecorderCtor(stream);
	}
	let cancelled = false;
	const transcribeAbort = new AbortController();
	const onSignalAbort = () => {
		cancelled = true;
		transcribeAbort.abort();
	};
	options.signal?.addEventListener("abort", onSignalAbort, { once: true });
	const cleanupSignal = () => {
		options.signal?.removeEventListener("abort", onSignalAbort);
	};

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) chunks.push(event.data);
	};

	recorder.onerror = () => {
		cancelled = true;
		cleanupSignal();
		releaseStream();
		if (!options.signal?.aborted) {
			options.onError("Could not record audio. Check microphone permission and try again.");
			options.onState("idle");
		}
	};

	recorder.onstop = () => {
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
		void api
			.transcribeVoice(blob, { lang: options.lang, signal: transcribeAbort.signal })
			.then((res) => {
				if (cancelled || options.signal?.aborted) return;
				if (res.text) {
					const next = insertTranscript(options.draft, options.caret, res.text);
					options.onUpdate(next.text, next.caret);
				}
			})
			.catch((cause) => {
				if (cancelled || options.signal?.aborted) return;
				if (cause instanceof UnauthorizedError) options.onUnauthorized();
				else options.onError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				cleanupSignal();
				if (!cancelled && !options.signal?.aborted) options.onState("idle");
			});
	};

	try {
		recorder.start();
	} catch (cause) {
		cleanupSignal();
		releaseStream();
		options.onError(cause instanceof Error ? cause.message : "Could not record audio.");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}
	options.onState("recording");

	return {
		stop() {
			if (recorder.state !== "inactive") recorder.stop();
		},
		cancel() {
			cancelled = true;
			transcribeAbort.abort();
			cleanupSignal();
			if (recorder.state !== "inactive") {
				try {
					recorder.stop();
				} catch {
					releaseStream();
				}
			} else {
				releaseStream();
			}
			options.onState("idle");
		},
	};
}
