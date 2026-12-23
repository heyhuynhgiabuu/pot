// Lazy-loaded M8 Slice 4 Live Two-Way Voice UI (docs/m8-design.md §6):
// Antigravity-style "Choose Voice" orb modal + non-intrusive Live Dock over the composer with barge-in,
// Mute/End controls, live single-line caption/tool status, and zero inline styles.
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DEFAULT_LIVE_VOICE,
	DEFAULT_OPENAI_LIVE_VOICE,
	type LiveProviderId,
	liveVoiceInfoForProvider,
	liveVoicesForProvider,
	type OpenAiLiveVoiceId,
	type ServerLiveMessage,
} from "../../src/shared/voice-live.ts";
import { api, UnauthorizedError, type VoicePreviewResult, type VoiceStatusInfo } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { VoiceOrb, type VoiceOrbMode } from "./VoiceOrb.tsx";
import { formatVoiceDuration, loadVoiceLang, saveLiveReadyHint } from "./voice.ts";
import {
	createLiveAudioIO,
	createPreviewController,
	type LiveAudioIO,
	unlockPreviewAudio,
} from "./voice-live-audio.ts";
import { type OpenAiWebRtcHandle, startOpenAiWebRtcCall } from "./voice-live-openai.ts";

type LivePhase =
	| "loading"
	| "unavailable"
	| "picker"
	| "connecting"
	| "listening"
	| "thinking"
	| "working"
	| "speaking"
	| "ending";

/** Standalone Voice Picker modal (also directly renderable in SSR tests). */
export function VoicePickerModal(props: {
	botName: string;
	selected: string;
	provider?: LiveProviderId;
	availableProviders?: { openai: boolean; google: boolean };
	saving?: boolean;
	previewing?: boolean;
	readLevel?: () => number;
	error?: string;
	onSelect: (voice: string) => void;
	onChangeProvider?: (provider: LiveProviderId) => void;
	onPreview: (voice: string) => void;
	onConfirm: (voice: string) => void;
	onClose: () => void;
}) {
	const provider: LiveProviderId = props.provider ?? "google";
	const voices = liveVoicesForProvider(provider);
	const index = Math.max(
		0,
		voices.findIndex((item) => item.id === props.selected),
	);
	const current = liveVoiceInfoForProvider(provider, props.selected);
	const showProviderSwitch =
		props.onChangeProvider !== undefined &&
		props.availableProviders?.openai === true &&
		props.availableProviders?.google === true;

	const step = (delta: number) => {
		const next = voices[(index + delta + voices.length) % voices.length];
		if (next) {
			props.onSelect(next.id);
			props.onPreview(next.id);
		}
	};

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				props.onClose();
			} else if (event.key === "ArrowLeft") {
				event.preventDefault();
				step(-1);
			} else if (event.key === "ArrowRight") {
				event.preventDefault();
				step(1);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	return (
		<div className="voice-picker-backdrop">
			<button
				type="button"
				className="voice-picker-scrim"
				aria-label={tr("Close voice picker")}
				onClick={props.onClose}
			/>
			<dialog
				open
				className="voice-picker-modal"
				aria-modal="true"
				aria-labelledby="voice-picker-title"
			>
				<button
					type="button"
					className="ghost icon-btn voice-picker-close"
					aria-label={tr("Close")}
					onClick={props.onClose}
				>
					<Icon name="x" size={16} />
				</button>
				<h2 className="voice-picker-title" id="voice-picker-title">
					{tr("Choose {botName}'s Voice", { botName: props.botName })}
				</h2>
				<p className="voice-picker-sub">
					{provider === "openai"
						? tr("Powered by OpenAI Realtime (WebRTC) · You can change this in Settings later.")
						: tr("Powered by Gemini Live · You can change this in Settings later.")}
				</p>
				{showProviderSwitch ? (
					<fieldset className="voice-picker-providers" aria-label={tr("Live voice provider")}>
						<button
							type="button"
							className={
								provider === "openai" ? "voice-picker-provider active" : "voice-picker-provider"
							}
							onClick={() => props.onChangeProvider?.("openai")}
						>
							OpenAI Realtime
						</button>
						<button
							type="button"
							className={
								provider === "google" ? "voice-picker-provider active" : "voice-picker-provider"
							}
							onClick={() => props.onChangeProvider?.("google")}
						>
							Gemini Live
						</button>
					</fieldset>
				) : null}
				<div className="voice-picker-stage">
					<button
						type="button"
						className="round voice-picker-nav"
						aria-label={tr("Previous voice")}
						onClick={() => step(-1)}
					>
						<Icon name="arrow-left" size={16} />
					</button>
					<button
						type="button"
						className={`voice-orb tone-${current.tone}${props.previewing ? " speaking" : ""}`}
						aria-label={tr("Preview {label}", { label: current.label })}
						title={tr("Preview {label}", { label: current.label })}
						onClick={() => props.onPreview(current.id)}
					>
						<VoiceOrb
							tone={current.tone}
							mode={props.previewing ? "speaking" : "idle"}
							size="picker"
							readLevel={props.readLevel}
						/>
					</button>
					<button
						type="button"
						className="round voice-picker-nav"
						aria-label={tr("Next voice")}
						onClick={() => step(1)}
					>
						<Icon name="arrow-right" size={16} />
					</button>
				</div>
				<div className="voice-picker-name">{current.label}</div>
				<div className="voice-picker-trait">{tr(current.trait)}</div>
				<div className="voice-picker-dots" role="tablist" aria-label={tr("Voices")}>
					{voices.map((item) => (
						<button
							key={item.id}
							type="button"
							role="tab"
							aria-selected={item.id === current.id}
							aria-label={item.label}
							className={item.id === current.id ? "voice-picker-dot active" : "voice-picker-dot"}
							onClick={() => {
								props.onSelect(item.id);
								props.onPreview(item.id);
							}}
						/>
					))}
				</div>
				{props.error ? <p className="voice-picker-error">{props.error}</p> : null}
				<button
					type="button"
					className="voice-picker-cta"
					disabled={props.saving}
					onClick={() => props.onConfirm(current.id)}
				>
					{props.saving ? tr("Starting…") : tr("Use {label}", { label: current.label })}
				</button>
			</dialog>
		</div>
	);
}

const previewCache = new Map<string, Promise<VoicePreviewResult>>();

function fetchCachedPreview(
	target: string,
	targetProvider: LiveProviderId,
	signal?: AbortSignal,
): Promise<VoicePreviewResult> {
	const lang = loadVoiceLang();
	const key = `${targetProvider}:${target}:${lang}`;
	const hit = previewCache.get(key);
	if (hit) return hit;
	const pending = api.previewLiveVoice(target, lang, signal, targetProvider).catch((cause) => {
		previewCache.delete(key);
		throw cause;
	});
	previewCache.set(key, pending);
	return pending;
}

function prefetchNextPreview(target: string, targetProvider: LiveProviderId): void {
	const voices = liveVoicesForProvider(targetProvider);
	const idx = voices.findIndex((item) => item.id === target);
	if (idx < 0) return;
	const next = voices[(idx + 1) % voices.length];
	if (!next) return;
	const lang = loadVoiceLang();
	const key = `${targetProvider}:${next.id}:${lang}`;
	if (previewCache.has(key)) return;
	void fetchCachedPreview(next.id, targetProvider).catch(() => {
		// Prefetch is best-effort; never surface background errors.
	});
}

function releaseMediaPromise(promise: Promise<MediaStream> | undefined): void {
	if (!promise) return;
	void promise.then(
		(stream) => {
			for (const track of stream.getTracks()) track.stop();
		},
		() => {},
	);
}

function unlockLiveAudioContext(): AudioContext | undefined {
	if (typeof window === "undefined") return undefined;
	const AudioCtx =
		window.AudioContext ||
		(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return undefined;
	try {
		const ctx = new AudioCtx();
		if (ctx.state === "suspended") void ctx.resume().catch(() => {});
		return ctx;
	} catch {
		return undefined;
	}
}

/** Lazy Live Two-Way Voice controller (Voice Picker modal + active Live Dock). */
export function VoiceLive(props: {
	slug: string;
	botName: string;
	onClose: () => void;
	onUnauthorized: () => void;
	streamPromiseRef?: { current: Promise<MediaStream> | undefined };
	audioCtxRef?: { current: AudioContext | undefined };
}) {
	const { slug, botName, onClose, onUnauthorized } = props;
	const [phase, setPhase] = useState<LivePhase>("loading");
	const [provider, setProvider] = useState<LiveProviderId>("google");
	const [providers, setProviders] = useState<{ openai: boolean; google: boolean }>({
		openai: false,
		google: false,
	});
	const [savedVoices, setSavedVoices] = useState<{ openai: string; google: string }>({
		openai: DEFAULT_OPENAI_LIVE_VOICE,
		google: DEFAULT_LIVE_VOICE,
	});
	const [voice, setVoice] = useState<string>(DEFAULT_LIVE_VOICE);
	const [muted, setMuted] = useState(false);
	const [hearing, setHearing] = useState(false);
	const [elapsedSec, setElapsedSec] = useState(0);
	const [caption, setCaption] = useState<string>("");
	const [error, setError] = useState<string | undefined>();
	const [saving, setSaving] = useState(false);
	const [previewing, setPreviewing] = useState(false);
	const [resumePlayback, setResumePlayback] = useState<(() => void) | undefined>();

	const wsRef = useRef<WebSocket | undefined>(undefined);
	const audioRef = useRef<LiveAudioIO | undefined>(undefined);
	const openaiRef = useRef<OpenAiWebRtcHandle | undefined>(undefined);
	const previewRef = useRef<{ stop(): void; readLevel(): number } | undefined>(undefined);
	const pendingStreamRef = useRef<Promise<MediaStream> | undefined>(undefined);
	const pendingAudioCtxRef = useRef<AudioContext | undefined>(undefined);
	const propStreamRef = useRef(props.streamPromiseRef);
	const propAudioCtxRef = useRef(props.audioCtxRef);
	propStreamRef.current = props.streamPromiseRef;
	propAudioCtxRef.current = props.audioCtxRef;
	const inputLevelRef = useRef(0);
	const phaseRef = useRef<LivePhase>("loading");
	const mutedRef = useRef(false);
	const callGenRef = useRef(0);
	const onCloseRef = useRef(onClose);
	const onUnauthorizedRef = useRef(onUnauthorized);
	onCloseRef.current = onClose;
	onUnauthorizedRef.current = onUnauthorized;
	phaseRef.current = phase;
	mutedRef.current = muted;

	const readPreviewLevel = useCallback(() => previewRef.current?.readLevel() ?? 0, []);
	const readDockLevel = useCallback(() => {
		const p = phaseRef.current;
		if (p === "speaking" || p === "ending") {
			return openaiRef.current?.readOutputLevel() ?? audioRef.current?.readOutputLevel() ?? 0;
		}
		if (p === "listening" && !mutedRef.current) {
			return inputLevelRef.current;
		}
		return 0;
	}, []);

	const stopPreview = useCallback(() => {
		previewRef.current?.stop();
		previewRef.current = undefined;
		setPreviewing(false);
	}, []);

	const takePreAcquiredMedia = useCallback((): {
		streamPromise: Promise<MediaStream> | undefined;
		audioCtx: AudioContext | undefined;
	} => {
		const streamPromise = pendingStreamRef.current ?? propStreamRef.current?.current;
		pendingStreamRef.current = undefined;
		if (propStreamRef.current) propStreamRef.current.current = undefined;
		const audioCtx = pendingAudioCtxRef.current ?? propAudioCtxRef.current?.current;
		pendingAudioCtxRef.current = undefined;
		if (propAudioCtxRef.current) propAudioCtxRef.current.current = undefined;
		return { streamPromise, audioCtx };
	}, []);

	const releasePreAcquiredMedia = useCallback((): void => {
		const { streamPromise, audioCtx } = takePreAcquiredMedia();
		releaseMediaPromise(streamPromise);
		if (audioCtx) void audioCtx.close().catch(() => {});
	}, [takePreAcquiredMedia]);

	const stopCall = useCallback(() => {
		callGenRef.current += 1;
		inputLevelRef.current = 0;
		setResumePlayback(undefined);
		releasePreAcquiredMedia();
		stopPreview();
		openaiRef.current?.close("ended by user");
		openaiRef.current = undefined;
		audioRef.current?.close();
		audioRef.current = undefined;
		const ws = wsRef.current;
		wsRef.current = undefined;
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
			try {
				if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "end" }));
				ws.close(1000, "ended by user");
			} catch {
				// Ignore close race.
			}
		}
	}, [releasePreAcquiredMedia, stopPreview]);

	const startCall = useCallback(
		async (
			chosenVoice: string,
			activeProvider: LiveProviderId,
			preAcquired?: { streamPromise?: Promise<MediaStream>; audioCtx?: AudioContext },
		) => {
			const inherited = preAcquired ?? takePreAcquiredMedia();
			stopCall();
			const myCallGen = callGenRef.current;
			setProvider(activeProvider);
			setVoice(chosenVoice);
			setError(undefined);
			setCaption("");
			setElapsedSec(0);
			setMuted(false);
			setHearing(false);
			setPhase("connecting");

			const lang = loadVoiceLang();
			if (activeProvider === "openai") {
				const handle = await startOpenAiWebRtcCall({
					slug,
					botName,
					voice: liveVoiceInfoForProvider("openai", chosenVoice).id as OpenAiLiveVoiceId,
					lang,
					streamPromise: inherited.streamPromise,
					audioCtx: inherited.audioCtx,
					onPlaybackBlocked: (resume) => {
						if (myCallGen === callGenRef.current) setResumePlayback(() => resume);
					},
					onState: (next) => {
						if (myCallGen === callGenRef.current) setPhase(next);
					},
					onHearing: (active) => {
						if (myCallGen === callGenRef.current) setHearing(active);
					},
					onLevel: (level) => {
						if (myCallGen === callGenRef.current) inputLevelRef.current = level;
					},
					onCaption: (text) => {
						if (myCallGen === callGenRef.current) setCaption(text);
					},
					onError: (msg) => {
						if (myCallGen === callGenRef.current) {
							setError(msg);
							setPhase("unavailable");
						}
					},
					onEnded: (reason) => {
						if (myCallGen !== callGenRef.current) return;
						openaiRef.current = undefined;
						setResumePlayback(undefined);
						if (reason && reason !== "ended by user" && reason !== "ended by voice") {
							setPhase("unavailable");
						} else {
							onCloseRef.current();
						}
					},
					onUnauthorized: () => {
						onUnauthorizedRef.current();
						onCloseRef.current();
					},
				});
				if (!handle) {
					releaseMediaPromise(inherited.streamPromise);
					if (inherited.audioCtx) void inherited.audioCtx.close().catch(() => {});
					return;
				}
				if (myCallGen !== callGenRef.current) {
					handle.close("superseded");
					return;
				}
				openaiRef.current = handle;
				return;
			}

			const audio = await createLiveAudioIO({
				streamPromise: inherited.streamPromise,
				playbackCtx: inherited.audioCtx,
				onPlaybackBlocked: (resume) => {
					if (myCallGen === callGenRef.current) setResumePlayback(() => resume);
				},
				onPcmChunk: (data) => {
					const ws = wsRef.current;
					if (ws && ws.readyState === WebSocket.OPEN) {
						ws.send(JSON.stringify({ type: "audio", data }));
					}
				},
				onSpeechActivity: (active) => {
					if (myCallGen === callGenRef.current) setHearing(active);
				},
				onInputLevel: (level) => {
					if (myCallGen === callGenRef.current) inputLevelRef.current = level;
				},
				onError: (msg) => {
					if (myCallGen === callGenRef.current) {
						setError(msg);
						setPhase("unavailable");
					}
				},
			});
			if (!audio) {
				releaseMediaPromise(inherited.streamPromise);
				if (inherited.audioCtx) void inherited.audioCtx.close().catch(() => {});
				return;
			}
			if (myCallGen !== callGenRef.current) {
				audio.close();
				return;
			}
			audioRef.current = audio;

			const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
			const wsUrl = `${proto}//${window.location.host}/api/voice/live/ws?bot=${encodeURIComponent(slug)}&voice=${encodeURIComponent(chosenVoice)}&lang=${encodeURIComponent(lang)}`;
			const ws = new WebSocket(wsUrl);
			wsRef.current = ws;

			ws.onmessage = (event) => {
				if (myCallGen !== callGenRef.current || wsRef.current !== ws) return;
				if (typeof event.data !== "string") return;
				let msg: ServerLiveMessage;
				try {
					msg = JSON.parse(event.data) as ServerLiveMessage;
				} catch {
					return;
				}
				if (msg.type === "ready") {
					setPhase("listening");
				} else if (msg.type === "state") {
					setPhase(msg.state);
				} else if (msg.type === "audio") {
					audioRef.current?.playPcm24k(msg.data);
				} else if (msg.type === "interrupted") {
					audioRef.current?.interrupt();
					setPhase("listening");
				} else if (msg.type === "transcript") {
					setCaption(msg.text);
				} else if (msg.type === "tool") {
					setCaption(msg.label);
				} else if (msg.type === "error") {
					setError(msg.message);
				} else if (msg.type === "ending") {
					setPhase("ending");
					audioRef.current?.setMuted(true);
					void (audioRef.current?.waitForPlaybackDrain() ?? Promise.resolve()).then(() => {
						if (myCallGen === callGenRef.current) {
							stopCall();
							onCloseRef.current();
						}
					});
				} else if (msg.type === "closed") {
					stopCall();
					if (msg.reason && msg.reason !== "ended by user" && msg.reason !== "ended by voice") {
						setError((prev) => prev ?? msg.reason);
						setPhase("unavailable");
					} else {
						onCloseRef.current();
					}
				}
			};

			ws.onerror = () => {
				if (myCallGen !== callGenRef.current || wsRef.current !== ws) return;
				setError("Live voice connection failed. Check your Google Gemini API key and network.");
				stopCall();
				setPhase("unavailable");
			};

			ws.onclose = (event) => {
				if (myCallGen !== callGenRef.current || wsRef.current !== ws) return;
				stopCall();
				setError((prev) => prev ?? (event.reason || tr("Live voice connection closed.")));
				setPhase("unavailable");
			};
		},
		[botName, slug, stopCall, takePreAcquiredMedia],
	);

	const previewVoice = useCallback(
		(target: string, targetProvider: LiveProviderId) => {
			// Unlock/resume shared AudioContext synchronously inside the click gesture before any await.
			unlockPreviewAudio();
			stopPreview();
			setError(undefined);
			const ctrl = createPreviewController({
				fetchPreview: (signal) => fetchCachedPreview(target, targetProvider, signal),
				onActive: setPreviewing,
				onStarted: () => prefetchNextPreview(target, targetProvider),
				onError: (cause) => {
					if (cause instanceof UnauthorizedError) onUnauthorizedRef.current();
					else setError(cause instanceof Error ? cause.message : String(cause));
				},
			});
			previewRef.current = ctrl;
			void ctrl.start();
		},
		[stopPreview],
	);

	useEffect(() => {
		let cancelled = false;
		void api
			.voiceStatus()
			.then((info: VoiceStatusInfo) => {
				if (cancelled) return;
				const live = info.live;
				if (!live?.available) {
					saveLiveReadyHint(false);
					releasePreAcquiredMedia();
					setError(
						"Connect an OpenAI or Google Gemini API key in Settings › AI accounts to use Live voice.",
					);
					setPhase("unavailable");
					return;
				}
				const avail = live.providers ?? { openai: false, google: live.available };
				setProviders(avail);
				const googleVoice = liveVoiceInfoForProvider(
					"google",
					live.voicesByBot[slug] ?? live.voice,
				).id;
				const openaiVoice = liveVoiceInfoForProvider(
					"openai",
					live.openaiVoicesByBot?.[slug] ?? live.openaiVoice,
				).id;
				setSavedVoices({ openai: openaiVoice, google: googleVoice });
				const resolved: LiveProviderId | null =
					live.activeProvider !== undefined
						? live.activeProvider
						: live.provider === "openai"
							? avail.openai
								? "openai"
								: null
							: avail.google
								? "google"
								: null;
				if (!resolved) {
					saveLiveReadyHint(false);
					releasePreAcquiredMedia();
					setError(
						live.provider === "openai"
							? "OpenAI Realtime is selected, but no OpenAI API key is connected. Add one in Settings › AI accounts or switch Live voice provider."
							: "Google Gemini Live is selected, but no Google Gemini API key is connected. Add one in Settings › AI accounts or switch Live voice provider.",
					);
					setPhase("unavailable");
					return;
				}
				setProvider(resolved);
				const initial = resolved === "openai" ? openaiVoice : googleVoice;
				const chosen = resolved === "openai" ? live.openaiChosen === true : live.chosen;
				saveLiveReadyHint(chosen);
				setVoice(initial);
				if (!chosen) {
					releasePreAcquiredMedia();
					setPhase("picker");
					previewVoice(initial, resolved);
				} else {
					void startCall(initial, resolved);
				}
			})
			.catch((cause) => {
				if (cancelled) return;
				if (cause instanceof UnauthorizedError) {
					onUnauthorizedRef.current();
					onCloseRef.current();
				} else {
					setError(cause instanceof Error ? cause.message : String(cause));
					setPhase("unavailable");
				}
			});
		return () => {
			cancelled = true;
			stopCall();
		};
	}, [previewVoice, releasePreAcquiredMedia, slug, startCall, stopCall]);

	useEffect(() => {
		if (
			phase !== "listening" &&
			phase !== "thinking" &&
			phase !== "working" &&
			phase !== "speaking"
		) {
			return;
		}
		const id = window.setInterval(() => setElapsedSec((prev) => prev + 1), 1000);
		return () => window.clearInterval(id);
	}, [phase]);

	if (phase === "loading") return null;

	if (phase === "unavailable") {
		return (
			<div className="voice-live-dock unavailable" role="status">
				<span className="voice-live-status">{error ?? tr("Live voice is not available.")}</span>
				<button
					type="button"
					className="ghost icon-btn"
					aria-label={tr("Dismiss live voice notice")}
					onClick={() => {
						stopCall();
						onClose();
					}}
				>
					<Icon name="x" size={14} />
				</button>
			</div>
		);
	}

	if (phase === "picker") {
		return (
			<VoicePickerModal
				botName={botName}
				selected={voice}
				provider={provider}
				availableProviders={providers}
				saving={saving}
				previewing={previewing}
				readLevel={readPreviewLevel}
				error={error}
				onSelect={setVoice}
				onChangeProvider={(nextProvider) => {
					if (nextProvider === provider) return;
					stopPreview();
					setError(undefined);
					setProvider(nextProvider);
					const nextVoice = savedVoices[nextProvider];
					setVoice(nextVoice);
					previewVoice(nextVoice, nextProvider);
					void api.setLiveProvider(nextProvider).catch((cause) => {
						if (cause instanceof UnauthorizedError) onUnauthorized();
					});
				}}
				onPreview={(next) => void previewVoice(next, provider)}
				onConfirm={(next) => {
					unlockPreviewAudio();
					stopPreview();
					setSaving(true);
					setError(undefined);
					setSavedVoices((prev) => ({ ...prev, [provider]: next }));
					// Acquire mic + unlock AudioContext synchronously inside the Confirm tap so Safari keeps activation across setLiveVoice.
					releasePreAcquiredMedia();
					const audioCtx = unlockLiveAudioContext();
					pendingAudioCtxRef.current = audioCtx;
					let streamPromise: Promise<MediaStream> | undefined;
					if (
						typeof navigator !== "undefined" &&
						typeof navigator.mediaDevices?.getUserMedia === "function"
					) {
						streamPromise = navigator.mediaDevices.getUserMedia({
							audio: {
								channelCount: 1,
								echoCancellation: true,
								noiseSuppression: true,
								autoGainControl: true,
							},
						});
						void streamPromise.catch(() => {});
						pendingStreamRef.current = streamPromise;
					}
					void api
						.setLiveVoice(next, slug, provider)
						.then(() => {
							saveLiveReadyHint(true);
							setSaving(false);
							const media = takePreAcquiredMedia();
							void startCall(next, provider, media);
						})
						.catch((cause) => {
							releasePreAcquiredMedia();
							setSaving(false);
							if (cause instanceof UnauthorizedError) onUnauthorized();
							else setError(cause instanceof Error ? cause.message : String(cause));
						});
				}}
				onClose={() => {
					stopCall();
					onClose();
				}}
			/>
		);
	}

	const info = liveVoiceInfoForProvider(provider, voice);
	const statusLabel =
		phase === "connecting"
			? tr("Connecting…")
			: phase === "ending"
				? tr("Ending…")
				: phase === "thinking"
					? tr("Thinking…")
					: phase === "working"
						? tr("Working…")
						: phase === "speaking"
							? tr("Speaking")
							: muted
								? tr("Muted")
								: tr("Listening");

	const orbClass = `voice-orb mini tone-${info.tone} ${phase}${phase === "listening" && hearing && !muted ? " hearing" : ""}`;
	const dockOrbMode: VoiceOrbMode =
		phase === "listening" && muted
			? "idle"
			: phase === "connecting" ||
					phase === "listening" ||
					phase === "thinking" ||
					phase === "working" ||
					phase === "speaking" ||
					phase === "ending"
				? phase
				: "idle";

	return (
		<section className="voice-live-dock" aria-label={tr("Live voice call")}>
			<span className={orbClass} aria-hidden="true">
				<VoiceOrb tone={info.tone} mode={dockOrbMode} size="mini" readLevel={readDockLevel} />
			</span>
			<div className="voice-live-meta">
				<div className="voice-live-head">
					<span className="voice-live-status">{statusLabel}</span>
					<span className="voice-live-timer">{formatVoiceDuration(elapsedSec)}</span>
				</div>
				{caption ? <p className="voice-live-caption">{caption}</p> : null}
				{error ? <p className="voice-live-error">{error}</p> : null}
			</div>
			<div className="voice-live-actions">
				{resumePlayback ? (
					<button
						type="button"
						className="ghost voice-live-chip voice-live-resume"
						onClick={() => {
							resumePlayback();
							setResumePlayback(undefined);
						}}
					>
						{tr("Tap to enable audio")}
					</button>
				) : null}
				<span className="voice-live-secondary">
					<button
						type="button"
						className="ghost voice-live-chip"
						title={tr("Change voice")}
						onClick={() => {
							unlockPreviewAudio();
							stopCall();
							setPhase("picker");
							previewVoice(voice, provider);
						}}
					>
						{info.label}
					</button>
					<button
						type="button"
						className={muted ? "round voice-live-mute muted" : "ghost icon-btn voice-live-mute"}
						aria-label={muted ? tr("Unmute microphone") : tr("Mute microphone")}
						aria-pressed={muted}
						title={muted ? tr("Unmute") : tr("Mute")}
						onClick={() => {
							const next = !muted;
							setMuted(next);
							if (openaiRef.current) {
								openaiRef.current.setMuted(next);
								if (next) setHearing(false);
							} else {
								audioRef.current?.setMuted(next);
								if (next) {
									setHearing(false);
									const ws = wsRef.current;
									if (ws && ws.readyState === WebSocket.OPEN) {
										ws.send(JSON.stringify({ type: "audioEnd" }));
									}
								}
							}
						}}
					>
						<Icon name={muted ? "mic-off" : "mic"} size={16} />
					</button>
				</span>
				<button
					type="button"
					className="round voice-live-end"
					aria-label={tr("End live voice")}
					title={tr("End live voice")}
					onClick={() => {
						stopCall();
						onClose();
					}}
				>
					<Icon name="x" size={16} />
				</button>
			</div>
		</section>
	);
}
