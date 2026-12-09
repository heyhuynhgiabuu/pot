// Headless lazy-loaded voice recording controller (M8, docs/m8-design.md):
// one-click Antigravity-style inline voice input — streams live dictation straight into the composer textarea
// (or records a voice memo to POST /api/voice/transcribe when a server STT engine is chosen / Web Speech is absent).
import { api, UnauthorizedError, type VoiceStatusInfo } from "./api.ts";
import { insertTranscript, loadVoiceLang, speechRecognitionLang } from "./voice.ts";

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

type MediaStreamLike = {
	getTracks(): { stop(): void }[];
};

type MediaRecorderLike = {
	readonly state: string;
	readonly mimeType: string;
	ondataavailable: ((event: { data?: Blob }) => void) | null;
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
}): Promise<VoiceSessionHandle> {
	const lang = loadVoiceLang();
	let status = options.status;
	if (!status) {
		try {
			status = await api.voiceStatus();
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				options.onUnauthorized();
				options.onState("idle");
				return { stop() {}, cancel() {} };
			}
			// Fall back to browser dictation if server status check fails.
		}
	}

	const SpeechCtor = getSpeechRecognition();
	const RecorderCtor = getMediaRecorder();
	const explicitServerEngine =
		status !== undefined &&
		status.engine !== "auto" &&
		status.engine !== "browser" &&
		status.available.some((item) => item.id === status.engine);
	const fallbackServerEngine =
		!SpeechCtor &&
		status !== undefined &&
		status.engine !== "browser" &&
		status.available.length > 0;
	const useServerMemo =
		RecorderCtor !== undefined && (explicitServerEngine || fallbackServerEngine);

	if (useServerMemo && RecorderCtor) {
		return startServerMemoSession({ ...options, RecorderCtor, lang });
	}
	if (SpeechCtor) {
		return startLiveDictationSession({ ...options, Ctor: SpeechCtor, lang });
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
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
}): VoiceSessionHandle {
	const baseDraft = options.draft;
	const baseCaret = options.caret;
	const rec = new options.Ctor();
	rec.lang = speechRecognitionLang(options.lang);
	rec.continuous = true;
	rec.interimResults = true;

	let finalized = "";
	let ended = false;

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
			const next = insertTranscript(baseDraft, baseCaret, combined);
			options.onUpdate(next.text, next.caret);
		}
	};

	rec.onerror = (event) => {
		const code = event.error ?? "error";
		if (code === "not-allowed" || code === "service-not-allowed") {
			options.onError("Microphone access was denied. Allow microphone permission in your browser.");
		} else if (code !== "aborted" && code !== "no-speech") {
			options.onError(`Voice input stopped (${code}).`);
		}
		finish();
	};

	rec.onend = () => {
		finish();
	};

	try {
		rec.start();
		options.onState("recording");
	} catch (cause) {
		options.onError(cause instanceof Error ? cause.message : "Could not start voice input.");
		finish();
		return { stop() {}, cancel() {} };
	}

	return {
		stop() {
			if (ended) return;
			try {
				rec.stop();
			} catch {
				finish();
			}
		},
		cancel() {
			if (ended) return;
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
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
}): Promise<VoiceSessionHandle> {
	const getUserMedia = browserGlobals().navigator?.mediaDevices?.getUserMedia;
	if (!getUserMedia) {
		options.onError("Could not access the microphone.");
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}
	let stream: MediaStreamLike;
	try {
		stream = await getUserMedia.call(browserGlobals().navigator?.mediaDevices, { audio: true });
	} catch (cause) {
		options.onError(
			cause instanceof Error && cause.name === "NotAllowedError"
				? "Microphone access was denied. Allow microphone permission in your browser."
				: "Could not access the microphone.",
		);
		options.onState("idle");
		return { stop() {}, cancel() {} };
	}

	const chunks: Blob[] = [];
	const mimeType = pickRecorderMime(options.RecorderCtor);
	const recorder = mimeType
		? new options.RecorderCtor(stream, { mimeType })
		: new options.RecorderCtor(stream);
	let cancelled = false;

	const releaseStream = () => {
		for (const track of stream.getTracks()) track.stop();
	};

	recorder.ondataavailable = (event) => {
		if (event.data && event.data.size > 0) chunks.push(event.data);
	};

	recorder.onstop = () => {
		releaseStream();
		if (cancelled || chunks.length === 0) {
			options.onState("idle");
			return;
		}
		const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
		options.onState("transcribing");
		void api
			.transcribeVoice(blob, { lang: options.lang })
			.then((res) => {
				if (res.text) {
					const next = insertTranscript(options.draft, options.caret, res.text);
					options.onUpdate(next.text, next.caret);
				}
			})
			.catch((cause) => {
				if (cause instanceof UnauthorizedError) options.onUnauthorized();
				else options.onError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				options.onState("idle");
			});
	};

	recorder.start();
	options.onState("recording");

	return {
		stop() {
			if (recorder.state !== "inactive") recorder.stop();
		},
		cancel() {
			cancelled = true;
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
