// Composer voice dictation controller hook (M8): single VoicePhase state machine, monotonic generation guards,
// selective Safari getUserMedia pre-acquire, short-tap cancel, and double-tap-guarded transcription abort.
import { useEffect, useRef, useState } from "react";
import { api, peekVoiceStatus, prefetchVoiceStatus } from "./api.ts";
import { tr } from "./i18n.ts";
import { isSafariUserAgent, selectVoiceMode } from "./voice.ts";
import type { MediaStreamLike, VoiceSessionHandle, VoiceSessionState } from "./voice-session.ts";

/** Minimum server memo duration (ms) before stop() submits to transcription; shorter taps cancel cleanly. */
export const MIN_SERVER_MEMO_MS = 250;

/** Guard window (ms) after Stop during which tapping the transcribing spinner is ignored as a double-tap. */
export const CANCEL_TRANSCRIBE_GUARD_MS = 350;

/** Composer UI phases for voice dictation (`VoiceSessionState` plus transient `starting` and `stopping`). */
export type VoicePhase = "idle" | "starting" | VoiceSessionState | "stopping";

/** Discrete action resolved when the user taps the mic button or presses `Ctrl+M`. */
export type VoiceToggleAction = "start" | "stop" | "cancel" | "ignore";

type DictationBrowserGlobals = {
	window?: {
		isSecureContext?: boolean;
		SpeechRecognition?: unknown;
		webkitSpeechRecognition?: unknown;
	};
	MediaRecorder?: unknown;
	navigator?: {
		mediaDevices?: {
			getUserMedia?: (constraints: { audio: boolean }) => Promise<MediaStreamLike>;
		};
	};
};

function dictationGlobals(): DictationBrowserGlobals {
	return globalThis as unknown as DictationBrowserGlobals;
}

function assertNever(value: never): never {
	throw new Error(`Unhandled voice phase: ${String(value)}`);
}

/** Resolve what a mic button tap should do given the current phase and ms elapsed since Stop was pressed. */
export function resolveVoiceToggleAction(
	phase: VoicePhase,
	elapsedSinceStopMs: number,
	guardMs = CANCEL_TRANSCRIBE_GUARD_MS,
): VoiceToggleAction {
	switch (phase) {
		case "idle":
			return "start";
		case "starting":
			return "cancel";
		case "recording":
			return "stop";
		case "stopping":
			return "ignore";
		case "transcribing":
			return elapsedSinceStopMs >= guardMs ? "cancel" : "ignore";
		default:
			return assertNever(phase);
	}
}

/** Manage composer voice dictation lifecycle, lazy module loading, and Safari gesture preservation. */
export function useVoiceDictation(options: {
	sending: boolean;
	text: string;
	caret: number;
	onText: (nextText: string, nextCaret: number) => void;
	onError: (msg: string | undefined) => void;
	onUnauthorized: () => void;
	onBeforeStart?: () => void;
	now?: () => number;
}): {
	voicePhase: VoicePhase;
	toggleVoice: () => void;
	cancelVoice: () => void;
	warmVoiceModule: () => void;
} {
	const [voicePhase, setVoicePhase] = useState<VoicePhase>("idle");
	const voicePhaseRef = useRef<VoicePhase>("idle");
	const voiceGenRef = useRef(0);
	const voiceAbortRef = useRef<AbortController | undefined>(undefined);
	const voiceSessionRef = useRef<VoiceSessionHandle | undefined>(undefined);
	const voiceStreamPromiseRef = useRef<Promise<MediaStreamLike> | undefined>(undefined);
	const voiceModRef = useRef<typeof import("./voice-session.ts") | undefined>(undefined);
	const stoppedAtRef = useRef(0);
	const latestTextRef = useRef(options.text);
	latestTextRef.current = options.text;
	const latestCaretRef = useRef(options.caret);
	latestCaretRef.current = options.caret;
	const callbacksRef = useRef(options);
	callbacksRef.current = options;

	const setPhase = (next: VoicePhase): void => {
		voicePhaseRef.current = next;
		setVoicePhase(next);
	};

	const releasePendingVoiceStream = (): void => {
		const pending = voiceStreamPromiseRef.current;
		voiceStreamPromiseRef.current = undefined;
		if (!pending) return;
		void pending.then(
			(stream) => {
				for (const track of stream.getTracks()) track.stop();
			},
			() => {},
		);
	};

	const teardownVoiceRefs = (): void => {
		voiceGenRef.current += 1;
		voiceAbortRef.current?.abort();
		voiceAbortRef.current = undefined;
		releasePendingVoiceStream();
		const activeSession = voiceSessionRef.current;
		voiceSessionRef.current = undefined;
		activeSession?.cancel();
	};

	const cancelVoice = (): void => {
		teardownVoiceRefs();
		if (voicePhaseRef.current !== "idle") setPhase("idle");
	};

	const warmVoiceModule = (): void => {
		if (voiceModRef.current) return;
		void import("./voice-session.ts")
			.then((mod) => {
				voiceModRef.current = mod;
			})
			.catch(() => {});
	};

	const teardownRef = useRef(teardownVoiceRefs);
	teardownRef.current = teardownVoiceRefs;
	useEffect(() => {
		prefetchVoiceStatus();
		return () => {
			teardownRef.current();
		};
	}, []);

	const toggleVoice = (): void => {
		const now = callbacksRef.current.now ?? Date.now;
		const action = resolveVoiceToggleAction(voicePhaseRef.current, now() - stoppedAtRef.current);
		if (action === "ignore") return;
		if (action === "cancel") {
			cancelVoice();
			return;
		}
		if (action === "stop") {
			if (!voiceSessionRef.current) {
				cancelVoice();
				return;
			}
			stoppedAtRef.current = now();
			try {
				voiceSessionRef.current.stop();
			} catch {
				cancelVoice();
				return;
			}
			// Only show the transient stopping spinner if stop() did not already transition synchronously (e.g. <250ms cancel).
			if (voicePhaseRef.current === "recording") setPhase("stopping");
			return;
		}
		if (callbacksRef.current.sending) return;
		callbacksRef.current.onBeforeStart?.();
		callbacksRef.current.onError(undefined);
		const g = dictationGlobals();
		if (g.window?.isSecureContext === false) {
			callbacksRef.current.onError(
				tr("Microphone access requires HTTPS (for example via Tailscale Serve)."),
			);
			return;
		}
		const gen = ++voiceGenRef.current;
		const controller = new AbortController();
		voiceAbortRef.current = controller;
		setPhase("starting");

		const peek = peekVoiceStatus();
		if (peek?.stale) void api.voiceStatus().catch(() => {});

		// On Safari/iOS, request microphone permission synchronously inside the click gesture ONLY when
		// server MediaRecorder mode is expected (avoids colliding with SpeechRecognition on Chrome/desktop).
		const safari = isSafariUserAgent();
		const getUserMedia = g.navigator?.mediaDevices?.getUserMedia;
		const hasMediaRecorder =
			typeof getUserMedia === "function" && typeof g.MediaRecorder !== "undefined";
		const hasSpeechRecognition = Boolean(
			g.window?.SpeechRecognition || g.window?.webkitSpeechRecognition,
		);
		const shouldPreAcquire =
			safari &&
			hasMediaRecorder &&
			(peek === undefined ||
				selectVoiceMode({
					status: peek.info,
					hasSpeechRecognition,
					hasMediaRecorder: true,
					isSafari: true,
				}) === "server");
		if (shouldPreAcquire && getUserMedia) {
			releasePendingVoiceStream();
			const preAcquired = getUserMedia.call(g.navigator?.mediaDevices, { audio: true });
			void preAcquired.catch(() => {});
			voiceStreamPromiseRef.current = preAcquired;
		}

		void (async () => {
			let mod: typeof import("./voice-session.ts");
			try {
				mod = voiceModRef.current ?? (await import("./voice-session.ts"));
				voiceModRef.current = mod;
			} catch {
				releasePendingVoiceStream();
				if (gen === voiceGenRef.current && !controller.signal.aborted) {
					voiceAbortRef.current = undefined;
					callbacksRef.current.onError(
						tr("Couldn't start voice input. Reload the page and try again."),
					);
					setPhase("idle");
				}
				return;
			}
			if (gen !== voiceGenRef.current || controller.signal.aborted) {
				releasePendingVoiceStream();
				return;
			}
			const streamPromise = voiceStreamPromiseRef.current;
			voiceStreamPromiseRef.current = undefined;
			let settled = false;
			try {
				const handle = await mod.startVoiceSession({
					draft: latestTextRef.current,
					caret: latestCaretRef.current,
					status: peek?.info,
					streamPromise,
					signal: controller.signal,
					minDurationMs: MIN_SERVER_MEMO_MS,
					now,
					onUpdate: (nextText, nextCaret) => {
						if (gen !== voiceGenRef.current || nextText === latestTextRef.current) return;
						callbacksRef.current.onText(nextText, nextCaret);
					},
					onState: (next) => {
						if (gen !== voiceGenRef.current) return;
						if (next === "idle") {
							settled = true;
							voiceSessionRef.current = undefined;
							voiceAbortRef.current = undefined;
						}
						setPhase(next);
					},
					onError: (msg) => {
						if (gen !== voiceGenRef.current) return;
						settled = true;
						voiceSessionRef.current = undefined;
						voiceAbortRef.current = undefined;
						callbacksRef.current.onError(msg);
						setPhase("idle");
					},
					onUnauthorized: () => {
						if (gen !== voiceGenRef.current) return;
						settled = true;
						voiceSessionRef.current = undefined;
						voiceAbortRef.current = undefined;
						setPhase("idle");
						callbacksRef.current.onUnauthorized();
					},
				});
				if (gen !== voiceGenRef.current || controller.signal.aborted) {
					handle.cancel();
					return;
				}
				if (!settled) voiceSessionRef.current = handle;
			} catch (cause) {
				void mod.releaseStreamPromise(streamPromise);
				if (gen === voiceGenRef.current && !controller.signal.aborted) {
					voiceSessionRef.current = undefined;
					voiceAbortRef.current = undefined;
					callbacksRef.current.onError(cause instanceof Error ? cause.message : String(cause));
					setPhase("idle");
				}
			}
		})();
	};

	return { voicePhase, toggleVoice, cancelVoice, warmVoiceModule };
}
