// Lazy-only OpenAI Realtime WebRTC client for M8 Slice 4 Live Two-Way Voice.
// Exchanges the SDP offer via same-origin `POST /api/voice/live/openai/sdp` (so `HTML_CSP` stays `connect-src 'self'`
// and the OpenAI API key never leaves the server), then streams Opus audio over WebRTC UDP + handles `oai-events`.
import {
	LIVE_IDLE_TIMEOUT_MS,
	LIVE_MAX_DURATION_MS,
	type OpenAiLiveVoiceId,
} from "../../src/shared/voice-live.ts";
import { apiCall, UnauthorizedError } from "./api.ts";
import {
	computeRms,
	createSpeechActivityDetector,
	normalizeAudioLevel,
} from "./voice-live-audio.ts";

/** Active OpenAI Realtime WebRTC session handle. */
export type OpenAiWebRtcHandle = {
	setMuted(muted: boolean): void;
	readOutputLevel(): number;
	close(reason?: string): void;
};

type OpenAiSdpResponse = {
	sdp: string;
	model: string;
	voice: OpenAiLiveVoiceId;
};

type LiveBridgeResponse =
	{ ok: true; reply: string; pendingApproval?: string } | { ok: false; error: string };

type RealtimeServerEvent = {
	type?: string;
	transcript?: string;
	delta?: string;
	call_id?: string;
	name?: string;
	arguments?: string;
	error?: { message?: string };
};

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 800): Promise<void> {
	if (pc.iceGatheringState === "complete") return Promise.resolve();
	return new Promise((resolve) => {
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			window.clearTimeout(timer);
			pc.removeEventListener("icegatheringstatechange", onChange);
			resolve();
		};
		const onChange = () => {
			if (pc.iceGatheringState === "complete") finish();
		};
		const timer = window.setTimeout(finish, timeoutMs);
		pc.addEventListener("icegatheringstatechange", onChange);
	});
}

function createPassiveHearingMeter(
	stream: MediaStream,
	isMuted: () => boolean,
	onHearing: (active: boolean) => void,
	onLevel?: (level: number) => void,
): () => void {
	const AudioCtx =
		window.AudioContext ||
		(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (!AudioCtx) return () => {};
	let ctx: AudioContext | undefined;
	let timer: number | undefined;
	try {
		ctx = new AudioCtx();
		const source = ctx.createMediaStreamSource(stream);
		const analyser = ctx.createAnalyser();
		analyser.fftSize = 512;
		source.connect(analyser);
		const buf = new Float32Array(analyser.fftSize);
		const detector = createSpeechActivityDetector({ hangoverMs: 260 });
		let lastHearing = false;
		timer = window.setInterval(() => {
			if (isMuted()) {
				onLevel?.(0);
				if (lastHearing) {
					lastHearing = false;
					onHearing(false);
				}
				return;
			}
			analyser.getFloatTimeDomainData(buf);
			const rms = computeRms(buf);
			onLevel?.(normalizeAudioLevel(rms));
			const active = detector.observe(rms, 80);
			if (active !== lastHearing) {
				lastHearing = active;
				onHearing(active);
			}
		}, 80);
	} catch {
		if (ctx) void ctx.close().catch(() => {});
		return () => {};
	}
	return () => {
		if (timer !== undefined) window.clearInterval(timer);
		if (ctx) void ctx.close().catch(() => {});
	};
}

/** Start one OpenAI Realtime WebRTC two-way voice session against same-origin SDP/bridge/transcript routes. */
export async function startOpenAiWebRtcCall(options: {
	slug: string;
	botName: string;
	voice: OpenAiLiveVoiceId;
	lang: string;
	onState: (state: "listening" | "thinking" | "working" | "speaking" | "ending") => void;
	onHearing: (active: boolean) => void;
	onLevel?: (level: number) => void;
	onCaption: (text: string) => void;
	onError: (message: string) => void;
	onEnded: (reason?: string) => void;
	onUnauthorized: () => void;
	onPlaybackBlocked?: (resume: () => void) => void;
	streamPromise?: Promise<MediaStream>;
	audioCtx?: AudioContext;
}): Promise<OpenAiWebRtcHandle | undefined> {
	if (!navigator.mediaDevices?.getUserMedia && !options.streamPromise) {
		options.onError("Microphone access requires HTTPS or localhost.");
		return undefined;
	}
	if (typeof RTCPeerConnection === "undefined") {
		options.onError("This browser does not support WebRTC audio calls.");
		return undefined;
	}

	let stream: MediaStream;
	try {
		stream = await (options.streamPromise ??
			navigator.mediaDevices.getUserMedia({
				audio: {
					channelCount: 1,
					echoCancellation: true,
					noiseSuppression: true,
					autoGainControl: true,
				},
			}));
	} catch (error) {
		const name = error instanceof DOMException ? error.name : "";
		options.onError(
			name === "NotAllowedError" || name === "PermissionDeniedError"
				? "Microphone permission denied. Allow microphone access in your browser settings."
				: "Could not access microphone.",
		);
		return undefined;
	}

	let closed = false;
	const sessionId =
		typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: `oa-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	let muted = false;
	let pendingEnd = false;
	let audioPlaying = false;
	let activeModel = "gpt-realtime-mini";
	let userText = "";
	let assistantText = "";
	let idleTimer: number | undefined;
	let maxTimer: number | undefined;
	let endTimer: number | undefined;

	const stopMeter = createPassiveHearingMeter(
		stream,
		() => muted || closed,
		options.onHearing,
		options.onLevel,
	);
	const pc = new RTCPeerConnection();
	const audioEl = document.createElement("audio");
	audioEl.autoplay = true;
	audioEl.setAttribute("playsinline", "");
	let remoteCtx: AudioContext | undefined = options.audioCtx;
	let remoteAnalyser: AnalyserNode | undefined;
	const remoteBuf = new Float32Array(256);

	for (const track of stream.getAudioTracks()) {
		pc.addTrack(track, stream);
	}
	pc.ontrack = (event) => {
		const remoteStream = event.streams[0];
		if (remoteStream) {
			audioEl.srcObject = remoteStream;
			void audioEl.play().catch(() => {
				if (!closed) {
					options.onPlaybackBlocked?.(() => {
						void audioEl.play().catch(() => {});
						if (remoteCtx && remoteCtx.state === "suspended") {
							void remoteCtx.resume().catch(() => {});
						}
					});
				}
			});
			const AudioCtx =
				window.AudioContext ||
				(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
			if ((remoteCtx || AudioCtx) && !remoteAnalyser) {
				try {
					if (!remoteCtx && AudioCtx) remoteCtx = new AudioCtx();
					if (!remoteCtx) return;
					const src = remoteCtx.createMediaStreamSource(remoteStream);
					remoteAnalyser = remoteCtx.createAnalyser();
					remoteAnalyser.fftSize = 256;
					src.connect(remoteAnalyser);
				} catch {
					// Passive metering is optional.
				}
			}
		}
	};

	const dc = pc.createDataChannel("oai-events");

	const sendEvent = (payload: Record<string, unknown>) => {
		if (!closed && dc.readyState === "open") {
			dc.send(JSON.stringify(payload));
		}
	};

	const flushTranscript = () => {
		const u = userText.trim();
		const a = assistantText.trim();
		userText = "";
		assistantText = "";
		if (!u && !a) return;
		void apiCall("POST", "/api/voice/live/transcript", {
			bot: options.slug,
			userText: u,
			assistantText: a,
			model: activeModel,
			provider: "openai",
		}).catch(() => {
			// Best-effort transcript persistence; never interrupt active audio.
		});
	};

	const teardown = (reason?: string, notifyEnded = false) => {
		if (closed) return;
		closed = true;
		if (idleTimer !== undefined) window.clearTimeout(idleTimer);
		if (maxTimer !== undefined) window.clearTimeout(maxTimer);
		if (endTimer !== undefined) window.clearTimeout(endTimer);
		flushTranscript();
		stopMeter();
		if (remoteCtx) {
			void remoteCtx.close().catch(() => {});
			remoteCtx = undefined;
			remoteAnalyser = undefined;
		}
		options.onHearing(false);
		options.onLevel?.(0);
		for (const track of stream.getTracks()) track.stop();
		try {
			audioEl.pause();
			audioEl.srcObject = null;
		} catch {
			// Ignore media teardown errors.
		}
		try {
			if (dc.readyState === "open" || dc.readyState === "connecting") dc.close();
		} catch {
			// Ignore close races.
		}
		try {
			pc.close();
		} catch {
			// Ignore close races.
		}
		if (notifyEnded) options.onEnded(reason);
	};

	const resetIdleTimer = () => {
		if (idleTimer !== undefined) window.clearTimeout(idleTimer);
		if (closed) return;
		idleTimer = window.setTimeout(() => {
			if (closed) return;
			options.onError("Live voice ended after 3 minutes of inactivity.");
			teardown("idle timeout", true);
		}, LIVE_IDLE_TIMEOUT_MS);
	};

	maxTimer = window.setTimeout(() => {
		if (closed) return;
		options.onError("Live voice reached the 30-minute session limit.");
		teardown("max duration", true);
	}, LIVE_MAX_DURATION_MS);
	resetIdleTimer();

	const handleFunctionCall = async (event: RealtimeServerEvent) => {
		const callId = typeof event.call_id === "string" ? event.call_id : "";
		const name = typeof event.name === "string" ? event.name : "";
		if (!callId) return;
		let parsedArgs: Record<string, unknown> = {};
		if (typeof event.arguments === "string" && event.arguments.trim()) {
			try {
				parsedArgs = JSON.parse(event.arguments) as Record<string, unknown>;
			} catch {
				parsedArgs = {};
			}
		}

		if (name === "end_live_voice") {
			pendingEnd = true;
			muted = true;
			for (const track of stream.getAudioTracks()) track.enabled = false;
			options.onHearing(false);
			options.onState("ending");
			sendEvent({
				type: "conversation.item.create",
				item: {
					type: "function_call_output",
					call_id: callId,
					output: "Live voice call will end right after your brief goodbye.",
				},
			});
			sendEvent({ type: "response.create" });
			endTimer = window.setTimeout(() => teardown("ended by voice", true), 6000);
			return;
		}

		if (name !== "ask_bot_harness") {
			sendEvent({
				type: "conversation.item.create",
				item: {
					type: "function_call_output",
					call_id: callId,
					output: `Unsupported tool "${name}".`,
				},
			});
			sendEvent({ type: "response.create" });
			return;
		}

		const request = typeof parsedArgs.request === "string" ? parsedArgs.request.trim() : "";
		options.onState("working");
		options.onCaption(`Checking with ${options.botName}…`);
		let output = "Error: Empty request.";
		if (request) {
			try {
				const res = await apiCall<LiveBridgeResponse>("POST", "/api/voice/live/bridge", {
					bot: options.slug,
					request,
					sessionId,
					callId,
				});
				if (closed) return;
				if (res.ok) {
					options.onCaption(
						res.pendingApproval
							? `Approval card open for ${res.pendingApproval}`
							: `Updated by ${options.botName}`,
					);
					output = res.reply;
				} else {
					options.onCaption(res.error);
					output = `Error: ${res.error}`;
				}
			} catch (cause) {
				if (closed) return;
				if (cause instanceof UnauthorizedError) {
					options.onUnauthorized();
					teardown("unauthorized", true);
					return;
				}
				const message = cause instanceof Error ? cause.message : String(cause);
				options.onCaption(message);
				output = `Error: ${message}`;
			}
		}
		if (closed) return;
		sendEvent({
			type: "conversation.item.create",
			item: {
				type: "function_call_output",
				call_id: callId,
				output,
			},
		});
		sendEvent({ type: "response.create" });
	};

	dc.onopen = () => {
		if (!closed) options.onState("listening");
	};

	dc.onmessage = (event) => {
		if (closed || typeof event.data !== "string") return;
		let msg: RealtimeServerEvent;
		try {
			msg = JSON.parse(event.data) as RealtimeServerEvent;
		} catch {
			return;
		}
		const type = msg.type;
		if (type === "input_audio_buffer.speech_started") {
			resetIdleTimer();
			audioPlaying = false;
			if (!pendingEnd) options.onState("listening");
		} else if (type === "input_audio_buffer.speech_stopped") {
			resetIdleTimer();
			if (!pendingEnd) options.onState("thinking");
		} else if (type === "conversation.item.input_audio_transcription.completed") {
			resetIdleTimer();
			const text = typeof msg.transcript === "string" ? msg.transcript.trim() : "";
			if (text) {
				userText = userText ? `${userText} ${text}` : text;
				options.onCaption(userText);
			}
		} else if (
			type === "response.output_audio_transcript.delta" ||
			type === "response.audio_transcript.delta"
		) {
			resetIdleTimer();
			if (typeof msg.delta === "string" && msg.delta.length > 0) {
				assistantText = `${assistantText}${msg.delta}`;
				options.onCaption(assistantText.trim());
			}
		} else if (
			type === "response.output_audio_transcript.done" ||
			type === "response.audio_transcript.done"
		) {
			resetIdleTimer();
			if (typeof msg.transcript === "string" && msg.transcript.trim()) {
				assistantText = msg.transcript.trim();
				options.onCaption(assistantText);
			}
		} else if (
			type === "output_audio_buffer.started" ||
			type === "response.output_audio.delta" ||
			type === "response.audio.delta"
		) {
			resetIdleTimer();
			audioPlaying = true;
			if (!pendingEnd) options.onState("speaking");
		} else if (type === "output_audio_buffer.stopped") {
			audioPlaying = false;
			if (pendingEnd) {
				teardown("ended by voice", true);
			} else {
				options.onState("listening");
			}
		} else if (type === "response.done") {
			flushTranscript();
			if (pendingEnd && !audioPlaying) {
				if (endTimer !== undefined) window.clearTimeout(endTimer);
				endTimer = window.setTimeout(() => teardown("ended by voice", true), 600);
			} else if (!pendingEnd && !audioPlaying) {
				options.onState("listening");
			}
		} else if (type === "response.function_call_arguments.done") {
			resetIdleTimer();
			void handleFunctionCall(msg);
		} else if (type === "error") {
			const message = msg.error?.message || "OpenAI Realtime error.";
			options.onError(message);
			teardown("error", true);
		}
	};

	dc.onclose = () => {
		if (closed) return;
		options.onError("OpenAI Realtime connection closed. Try again.");
		teardown("channel closed", true);
	};

	pc.onconnectionstatechange = () => {
		if (closed) return;
		if (pc.connectionState === "failed" || pc.connectionState === "closed") {
			options.onError("OpenAI Realtime connection dropped. Check your network and try again.");
			teardown("connection failed", true);
		}
	};

	try {
		const offer = await pc.createOffer();
		await pc.setLocalDescription(offer);
		await waitForIceGathering(pc, 800);
		if (closed) return undefined;
		const localSdp = pc.localDescription?.sdp ?? "";
		const answer = await apiCall<OpenAiSdpResponse>("POST", "/api/voice/live/openai/sdp", {
			bot: options.slug,
			sdp: localSdp,
			voice: options.voice,
			lang: options.lang,
		});
		if (closed) return undefined;
		activeModel = answer.model || activeModel;
		await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
	} catch (cause) {
		teardown("setup failed", false);
		if (cause instanceof UnauthorizedError) {
			options.onUnauthorized();
			return undefined;
		}
		options.onError(
			cause instanceof Error ? cause.message : "Could not connect to OpenAI Realtime.",
		);
		return undefined;
	}

	return {
		setMuted(next: boolean) {
			muted = next;
			for (const track of stream.getAudioTracks()) track.enabled = !next;
			if (next) {
				options.onHearing(false);
				options.onLevel?.(0);
			}
		},
		readOutputLevel(): number {
			if (closed || !remoteAnalyser || !audioPlaying) return 0;
			try {
				remoteAnalyser.getFloatTimeDomainData(remoteBuf);
				return normalizeAudioLevel(computeRms(remoteBuf));
			} catch {
				return 0;
			}
		},
		close(reason = "ended by user") {
			teardown(reason, false);
		},
	};
}
