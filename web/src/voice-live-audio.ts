// Browser Web Audio PCM16 capture (16 kHz mono) and playback (24 kHz mono) for M8 Slice 4 Live Voice.
// Imported ONLY inside the lazy VoiceLive chunk; prefers same-origin `/voice-worklet.js` (CSP `script-src 'self'`).

type AudioTrackLike = { stop(): void };
type MediaStreamLike = { getTracks(): AudioTrackLike[] };
type AudioNodeLike = { connect(dest: unknown): void; disconnect(): void };
type AudioBufferLike = {
	readonly duration: number;
	copyToChannel(source: Float32Array, channel: number): void;
};
type AudioBufferSourceLike = AudioNodeLike & {
	buffer: AudioBufferLike | null;
	onended: (() => void) | null;
	start(when?: number): void;
	stop(): void;
};
type ScriptProcessorLike = AudioNodeLike & {
	onaudioprocess:
		| ((event: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void)
		| null;
};
type GainNodeLike = AudioNodeLike & { gain: { value: number } };
type AnalyserNodeLike = AudioNodeLike & {
	fftSize: number;
	getFloatTimeDomainData(array: Float32Array): void;
};
type WorkletPortLike = {
	onmessage: ((event: { data: Float32Array }) => void) | null;
	close?: () => void;
};
type WorkletNodeLike = AudioNodeLike & { readonly port: WorkletPortLike };
type WorkletNodeCtor = new (context: AudioContextLike, name: string) => WorkletNodeLike;
type AudioContextLike = {
	readonly sampleRate: number;
	readonly state: string;
	readonly currentTime: number;
	readonly destination: unknown;
	readonly audioWorklet?: { addModule(url: string): Promise<void> };
	addEventListener?: (type: string, listener: () => void) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
	resume(): Promise<void>;
	close(): Promise<void>;
	createMediaStreamSource(stream: MediaStreamLike): AudioNodeLike;
	createScriptProcessor(size: number, inCh: number, outCh: number): ScriptProcessorLike;
	createGain(): GainNodeLike;
	createAnalyser?: () => AnalyserNodeLike;
	createBuffer(channels: number, length: number, sampleRate: number): AudioBufferLike;
	createBufferSource(): AudioBufferSourceLike;
	decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
};
type AudioContextCtor = new (options?: { sampleRate?: number }) => AudioContextLike;

type BrowserAudioGlobals = {
	AudioContext?: AudioContextCtor;
	webkitAudioContext?: AudioContextCtor;
	AudioWorkletNode?: WorkletNodeCtor;
	navigator?: {
		mediaDevices?: {
			getUserMedia?: (constraints: {
				audio: {
					channelCount?: number;
					sampleRate?: { ideal: number };
					echoCancellation: boolean;
					noiseSuppression: boolean;
					autoGainControl: boolean;
				};
			}) => Promise<MediaStreamLike>;
		};
	};
};

function audioGlobals(): BrowserAudioGlobals {
	return globalThis as unknown as BrowserAudioGlobals;
}

/** Compute root-mean-square energy of a mono Float32 audio frame (0..1). */
export function computeRms(input: Float32Array): number {
	if (input.length === 0) return 0;
	let sum = 0;
	for (let i = 0; i < input.length; i += 1) {
		const s = input[i] ?? 0;
		sum += s * s;
	}
	return Math.sqrt(sum / input.length);
}

/** Map raw speech RMS into an expressive 0..1 visual energy curve for the fluid voice orb. */
export function normalizeAudioLevel(rms: number): number {
	const linear = Math.min(1, Math.max(0, (rms - 0.004) * 5.5));
	return linear <= 0 ? 0 : linear ** 0.78;
}

function readAnalyserLevel(analyser: AnalyserNodeLike | undefined, buf: Float32Array): number {
	if (!analyser) return 0;
	try {
		analyser.getFloatTimeDomainData(buf);
		return normalizeAudioLevel(computeRms(buf));
	} catch {
		return 0;
	}
}

/**
 * Passive adaptive speech-activity detector for UI orb reactivity only (0 ms local feedback).
 * Never mutates or zeroes audio sent to Gemini Live so soft consonants ("Ge-", "-ve") are preserved
 * 100% intact for Gemini's own neural VAD.
 */
export function createSpeechActivityDetector(
	options: { minRms?: number; ratio?: number; hangoverMs?: number } = {},
): {
	observe(rms: number, chunkMs: number): boolean;
} {
	const minRms = options.minRms ?? 0.008;
	const ratio = options.ratio ?? 2.2;
	const hangoverMs = options.hangoverMs ?? 280;
	let noiseFloor = 0.004;
	let active = false;
	let quietMs = hangoverMs;
	return {
		observe(rms: number, chunkMs: number): boolean {
			const threshold = Math.max(minRms, noiseFloor * ratio);
			if (rms >= threshold) {
				active = true;
				quietMs = 0;
			} else {
				// Track ambient floor smoothly while quiet.
				noiseFloor = noiseFloor * 0.92 + rms * 0.08;
				if (active) {
					quietMs += chunkMs;
					if (quietMs >= hangoverMs) active = false;
				}
			}
			return active;
		},
	};
}

/**
 * Downsample Float32 mono audio from `inputRate` to 16-bit signed little-endian PCM at `targetRate` (16 kHz).
 * Used as fallback when a browser ignores `new AudioContext({ sampleRate: 16000 })` (e.g. iOS Safari);
 * applies a lightweight 1-pole low-pass pre-filter + linear interpolation to reduce consonant aliasing.
 */
export function downsampleToPcm16(
	input: Float32Array,
	inputRate: number,
	targetRate = 16000,
): Int16Array {
	if (input.length === 0 || inputRate <= 0 || targetRate <= 0) return new Int16Array(0);
	if (inputRate === targetRate) {
		const out = new Int16Array(input.length);
		for (let i = 0; i < input.length; i += 1) {
			const s = Math.max(-1, Math.min(1, input[i] ?? 0));
			out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
		}
		return out;
	}
	const ratio = inputRate / targetRate;
	const outLen = Math.max(1, Math.floor(input.length / ratio));
	// Simple 1-pole low-pass at ~0.45 * targetRate (Nyquist guard) before linear interpolation.
	const cutoff = Math.min(0.45 * targetRate, 0.45 * inputRate);
	const rc = 1 / (2 * Math.PI * cutoff);
	const dt = 1 / inputRate;
	const alpha = dt / (rc + dt);
	const filtered = new Float32Array(input.length);
	let prev = input[0] ?? 0;
	filtered[0] = prev;
	for (let i = 1; i < input.length; i += 1) {
		prev += alpha * ((input[i] ?? 0) - prev);
		filtered[i] = prev;
	}
	const out = new Int16Array(outLen);
	for (let i = 0; i < outLen; i += 1) {
		const pos = i * ratio;
		const idx = Math.floor(pos);
		const frac = pos - idx;
		const s0 = filtered[idx] ?? 0;
		const s1 = filtered[Math.min(filtered.length - 1, idx + 1)] ?? s0;
		const clamped = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
		out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
	}
	return out;
}

/** Encode raw bytes as base64 (works in both browser and Node unit tests). */
export function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		const slice = bytes.subarray(i, i + chunk);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
}

/** Decode base64 little-endian 16-bit signed PCM into an `Int16Array`. */
export function base64ToInt16(base64: string): Int16Array {
	const binary = atob(base64);
	const byteLen = binary.length - (binary.length % 2);
	const bytes = new Uint8Array(byteLen);
	for (let i = 0; i < byteLen; i += 1) bytes[i] = binary.charCodeAt(i);
	return new Int16Array(bytes.buffer, bytes.byteOffset, byteLen / 2);
}

/** Active Web Audio microphone capture + 24 kHz PCM playback handle for one Live Voice session. */
export type LiveAudioIO = {
	playPcm24k(base64: string): void;
	readOutputLevel(): number;
	interrupt(): void;
	setMuted(muted: boolean): void;
	waitForPlaybackDrain(): Promise<void>;
	close(): void;
};

/** Resume a suspended AudioContext with a short cap so Safari never hangs indefinitely off-gesture. */
export async function resumeWithTimeout(
	ctx: Pick<AudioContextLike, "state" | "resume">,
	timeoutMs = 250,
): Promise<void> {
	if (ctx.state !== "suspended" && ctx.state !== "interrupted") return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			ctx.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Start full-duplex browser audio I/O for Live Voice:
 * - Captures mic at 16 kHz PCM16 with echo cancellation and emits base64 chunks via `onPcmChunk`.
 * - Plays incoming 24 kHz PCM16 audio seamlessly and flushes immediately on `interrupt()` (barge-in).
 */
export async function createLiveAudioIO(options: {
	onPcmChunk: (base64: string) => void;
	onError: (message: string) => void;
	onSpeechActivity?: (active: boolean) => void;
	onInputLevel?: (level: number) => void;
	onPlaybackBlocked?: (resume: () => void) => void;
	streamPromise?: Promise<MediaStreamLike>;
	playbackCtx?: unknown;
}): Promise<LiveAudioIO | undefined> {
	const g = audioGlobals();
	const AudioCtx = g.AudioContext ?? g.webkitAudioContext;
	const getUserMedia = g.navigator?.mediaDevices?.getUserMedia;
	const streamPromise =
		options.streamPromise ??
		getUserMedia?.call(g.navigator?.mediaDevices, {
			audio: {
				channelCount: 1,
				sampleRate: { ideal: 16000 },
				echoCancellation: true,
				noiseSuppression: true,
				autoGainControl: true,
			},
		});
	if (!streamPromise || (!AudioCtx && !options.playbackCtx)) {
		options.onError("Live voice audio is not supported in this browser.");
		return undefined;
	}
	let stream: MediaStreamLike;
	try {
		// Official Gemini Live mic constraints: keep autoGainControl ON so Bluetooth headsets stay loud & clear.
		stream = await streamPromise;
	} catch (cause) {
		options.onError(
			cause instanceof Error && cause.name === "NotAllowedError"
				? "Microphone access was denied. Allow microphone permission in your browser."
				: "Could not access the microphone.",
		);
		return undefined;
	}

	// Single AudioContext at native hardware rate avoids iOS Safari speaker/AirPods routing conflicts between contexts.
	const audioCtx: AudioContextLike | undefined =
		(options.playbackCtx as AudioContextLike | undefined) ??
		(AudioCtx ? new AudioCtx() : undefined);
	if (!audioCtx) {
		for (const track of stream.getTracks()) track.stop();
		options.onError("Live voice audio is not supported in this browser.");
		return undefined;
	}
	await resumeWithTimeout(audioCtx);
	if (audioCtx.state === "suspended" || audioCtx.state === "interrupted") {
		options.onPlaybackBlocked?.(() => {
			void audioCtx.resume().catch(() => {});
		});
	}

	const source = audioCtx.createMediaStreamSource(stream);
	// 512 samples @ <=24 kHz = 21–32 ms chunks; 2048 @ 48 kHz ≈ 42.6 ms fallback.
	const bufferSize = audioCtx.sampleRate <= 24000 ? 512 : 2048;
	const silentGain = audioCtx.createGain();
	silentGain.gain.value = 0;

	const playbackAnalyser = audioCtx.createAnalyser?.();
	if (playbackAnalyser) {
		playbackAnalyser.fftSize = 256;
		playbackAnalyser.connect(audioCtx.destination);
	}
	const playbackBuf = new Float32Array(256);

	let muted = false;
	let closed = false;
	let nextPlayTime = 0;
	let lastActive = false;
	const detector = createSpeechActivityDetector();
	const activeSources = new Set<AudioBufferSourceLike>();

	const handleStateChange = () => {
		if (!closed && (audioCtx.state === "interrupted" || audioCtx.state === "suspended")) {
			void audioCtx.resume().catch(() => {});
		}
	};
	audioCtx.addEventListener?.("statechange", handleStateChange);

	const handleFrame = (input: Float32Array) => {
		if (closed || muted) return;
		const pcm = downsampleToPcm16(input, audioCtx.sampleRate, 16000);
		if (pcm.length > 0) {
			const rms = computeRms(input);
			options.onInputLevel?.(normalizeAudioLevel(rms));
			const chunkMs = (input.length / audioCtx.sampleRate) * 1000;
			const active = detector.observe(rms, chunkMs);
			if (active !== lastActive) {
				lastActive = active;
				options.onSpeechActivity?.(active);
			}
			// Stream 100% intact PCM16 frames to Gemini Live's neural VAD (zero destructive gating).
			options.onPcmChunk(bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
		}
	};

	let captureNode: AudioNodeLike;
	let workletPort: WorkletPortLike | undefined;
	const WorkletNode = g.AudioWorkletNode;
	if (audioCtx.audioWorklet && WorkletNode) {
		try {
			await audioCtx.audioWorklet.addModule("/voice-worklet.js");
			const worklet = new WorkletNode(audioCtx, "pot-pcm-capture");
			workletPort = worklet.port;
			worklet.port.onmessage = (event) => {
				if (event.data instanceof Float32Array) handleFrame(event.data);
			};
			captureNode = worklet;
		} catch {
			const processor = audioCtx.createScriptProcessor(bufferSize, 1, 1);
			processor.onaudioprocess = (event) => handleFrame(event.inputBuffer.getChannelData(0));
			captureNode = processor;
		}
	} else {
		const processor = audioCtx.createScriptProcessor(bufferSize, 1, 1);
		processor.onaudioprocess = (event) => handleFrame(event.inputBuffer.getChannelData(0));
		captureNode = processor;
	}

	source.connect(captureNode);
	captureNode.connect(silentGain);
	silentGain.connect(audioCtx.destination);

	const interrupt = () => {
		for (const node of activeSources) {
			try {
				node.stop();
				node.disconnect();
			} catch {
				// Ignore already-stopped nodes.
			}
		}
		activeSources.clear();
		nextPlayTime = 0;
	};

	return {
		playPcm24k(base64: string) {
			if (closed) return;
			if (audioCtx.state === "suspended" || audioCtx.state === "interrupted") {
				void audioCtx.resume().catch(() => {});
			}
			const pcm = base64ToInt16(base64);
			if (pcm.length === 0) return;
			const float32 = new Float32Array(pcm.length);
			for (let i = 0; i < pcm.length; i += 1) {
				float32[i] = (pcm[i] ?? 0) / 0x8000;
			}
			const buffer = audioCtx.createBuffer(1, float32.length, 24000);
			buffer.copyToChannel(float32, 0);
			const node = audioCtx.createBufferSource();
			node.buffer = buffer;
			node.connect(playbackAnalyser ?? audioCtx.destination);
			const now = audioCtx.currentTime;
			const startAt = Math.max(now + 0.004, nextPlayTime);
			nextPlayTime = startAt + buffer.duration;
			activeSources.add(node);
			node.onended = () => {
				activeSources.delete(node);
			};
			node.start(startAt);
		},
		readOutputLevel(): number {
			if (closed || activeSources.size === 0) return 0;
			return readAnalyserLevel(playbackAnalyser, playbackBuf);
		},
		interrupt,
		setMuted(value: boolean) {
			muted = value;
			if (value) options.onInputLevel?.(0);
		},
		waitForPlaybackDrain(): Promise<void> {
			if (closed) return Promise.resolve();
			const remainingSec = nextPlayTime - audioCtx.currentTime;
			if (!Number.isFinite(remainingSec) || remainingSec <= 0) return Promise.resolve();
			const waitMs = Math.min(5000, Math.ceil(remainingSec * 1000) + 120);
			return new Promise((resolve) => setTimeout(resolve, waitMs));
		},
		close() {
			if (closed) return;
			closed = true;
			interrupt();
			audioCtx.removeEventListener?.("statechange", handleStateChange);
			if (workletPort) {
				workletPort.onmessage = null;
				workletPort.close?.();
			}
			try {
				captureNode.disconnect();
				source.disconnect();
				silentGain.disconnect();
			} catch {
				// Ignore disconnect errors on teardown.
			}
			for (const track of stream.getTracks()) track.stop();
			void audioCtx.close().catch(() => {});
		},
	};
}

let sharedPreviewCtx: AudioContextLike | undefined;

function getOrCreatePreviewContext(): AudioContextLike | undefined {
	if (sharedPreviewCtx && sharedPreviewCtx.state !== "closed") {
		return sharedPreviewCtx;
	}
	const g = audioGlobals();
	const AudioCtx = g.AudioContext ?? g.webkitAudioContext;
	if (!AudioCtx) return undefined;
	try {
		sharedPreviewCtx = new AudioCtx({ sampleRate: 24000 });
	} catch {
		sharedPreviewCtx = new AudioCtx();
	}
	return sharedPreviewCtx;
}

/**
 * Unlock/resume the shared preview `AudioContext` synchronously inside a user click handler
 * so Chrome and Safari never block playback after an async preview fetch resolves.
 */
export function unlockPreviewAudio(): void {
	const ctx = getOrCreatePreviewContext();
	if (ctx && (ctx.state === "suspended" || ctx.state === "interrupted")) {
		void ctx.resume().catch(() => {});
	}
}

/** Play a short voice sample returned by `POST /api/voice/live/preview` (supports 24 kHz PCM or standard audio). */
export async function playPreviewAudio(
	audioBase64: string,
	mimeType: string,
	options?: { onEnded?: () => void },
): Promise<{ stop(): void; readLevel(): number }> {
	const ctx = getOrCreatePreviewContext();
	if (!ctx) {
		options?.onEnded?.();
		return { stop() {}, readLevel: () => 0 };
	}
	if (ctx.state === "suspended" || ctx.state === "interrupted") await resumeWithTimeout(ctx);

	let source: AudioBufferSourceLike | undefined;
	if (mimeType.toLowerCase().includes("pcm") || mimeType.toLowerCase().includes("l16")) {
		const pcm = base64ToInt16(audioBase64);
		const float32 = new Float32Array(pcm.length);
		for (let i = 0; i < pcm.length; i += 1) float32[i] = (pcm[i] ?? 0) / 0x8000;
		const buffer = ctx.createBuffer(1, float32.length, 24000);
		buffer.copyToChannel(float32, 0);
		source = ctx.createBufferSource();
		source.buffer = buffer;
	} else {
		const binary = atob(audioBase64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
		const buffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
		source = ctx.createBufferSource();
		source.buffer = buffer;
	}
	const analyser = ctx.createAnalyser?.();
	if (analyser) {
		analyser.fftSize = 256;
		source.connect(analyser);
		analyser.connect(ctx.destination);
	} else {
		source.connect(ctx.destination);
	}
	const buf = new Float32Array(256);
	let ended = false;
	const cleanup = () => {
		try {
			source?.disconnect();
			analyser?.disconnect();
		} catch {
			// Ignore disconnect races.
		}
	};
	source.onended = () => {
		if (ended) return;
		ended = true;
		cleanup();
		options?.onEnded?.();
	};
	source.start();
	return {
		readLevel(): number {
			if (ended) return 0;
			return readAnalyserLevel(analyser, buf);
		},
		stop() {
			if (ended) return;
			ended = true;
			try {
				source?.stop();
			} catch {
				// Ignore already-stopped preview.
			}
			cleanup();
		},
	};
}

/**
 * Race-safe controller for asynchronous voice preview fetches + audio playback.
 * Calling `stop()` or starting a new preview aborts any in-flight fetch and invalidates its generation
 * so a late-resolving preview can never play on top of an active live voice call.
 */
export function createPreviewController(options: {
	fetchPreview: (signal: AbortSignal) => Promise<{ audioBase64: string; mimeType: string }>;
	play?: (
		audioBase64: string,
		mimeType: string,
		playOpts?: { onEnded?: () => void },
	) => Promise<{ stop(): void; readLevel?: () => number }>;
	onActive?: (active: boolean) => void;
	onStarted?: () => void;
	onError?: (cause: unknown) => void;
}): {
	start(): Promise<void>;
	stop(): void;
	readLevel(): number;
} {
	const playFn = options.play ?? playPreviewAudio;
	let gen = 0;
	let abort: AbortController | undefined;
	let activeStop: (() => void) | undefined;
	let activeReadLevel: (() => number) | undefined;

	const stop = () => {
		gen += 1;
		abort?.abort();
		abort = undefined;
		activeStop?.();
		activeStop = undefined;
		activeReadLevel = undefined;
		options.onActive?.(false);
	};

	const start = async () => {
		stop();
		const myGen = gen;
		const controller = new AbortController();
		abort = controller;
		try {
			const res = await options.fetchPreview(controller.signal);
			if (myGen !== gen) return;
			const handle = await playFn(res.audioBase64, res.mimeType, {
				onEnded: () => {
					if (myGen !== gen) return;
					activeStop = undefined;
					activeReadLevel = undefined;
					options.onActive?.(false);
				},
			});
			if (myGen !== gen) {
				handle.stop();
				return;
			}
			activeStop = handle.stop;
			activeReadLevel = handle.readLevel;
			options.onActive?.(true);
			options.onStarted?.();
			// Custom test plays that don't wire onEnded still keep activeStop until stop() is called.
			if (options.play !== undefined) {
				options.onActive?.(false);
			}
		} catch (cause) {
			if (myGen === gen) {
				const aborted =
					(cause instanceof DOMException && cause.name === "AbortError") ||
					(cause instanceof Error && cause.name === "AbortError");
				if (!aborted) options.onError?.(cause);
				options.onActive?.(false);
			}
		} finally {
			if (myGen === gen) {
				abort = undefined;
			}
		}
	};

	return {
		start,
		stop,
		readLevel: () => activeReadLevel?.() ?? 0,
	};
}
