// Lazy-only Canvas 2D audio-reactive fluid plasma orb for M8 Slice 4 Live Voice (Antigravity-inspired).
// Reads resolved RGB from CSS `--orb-color` & `--sheet` tokens (zero hard-coded hex, zero inline styles),
// cross-fades colors smoothly across voice switches, and obeys `prefers-reduced-motion`.
import { useEffect, useRef } from "react";

export type VoiceOrbMode =
	| "idle"
	| "connecting"
	| "listening"
	| "thinking"
	| "working"
	| "speaking"
	| "ending";

export type Rgb = [number, number, number];

function clampByte(v: number): number {
	return Math.max(0, Math.min(255, Math.round(v)));
}

/** Derive 4 harmonious nebula shades (primary, warm highlight, cool companion, bright core) from a base RGB. */
export function deriveOrbPalette(rgb: readonly [number, number, number]): {
	primary: Rgb;
	warm: Rgb;
	cool: Rgb;
	core: Rgb;
} {
	const [r, g, b] = rgb;
	return {
		primary: [clampByte(r), clampByte(g), clampByte(b)],
		warm: [clampByte(r * 1.12 + 26), clampByte(g * 1.06 + 18), clampByte(b * 0.92 + 12)],
		cool: [clampByte(r * 0.88 + 16), clampByte(g * 1.04 + 22), clampByte(b * 1.15 + 32)],
		core: [clampByte(r * 0.35 + 166), clampByte(g * 0.35 + 166), clampByte(b * 0.35 + 166)],
	};
}

let probeCtx: CanvasRenderingContext2D | null | undefined;

function probeCssColor(cssColor: string, fallback: Rgb): Rgb {
	if (!cssColor) return fallback;
	if (probeCtx === undefined) {
		try {
			const c = document.createElement("canvas");
			c.width = 1;
			c.height = 1;
			probeCtx = c.getContext("2d", { willReadFrequently: true });
		} catch {
			probeCtx = null;
		}
	}
	if (!probeCtx) return fallback;
	try {
		probeCtx.clearRect(0, 0, 1, 1);
		probeCtx.fillStyle = cssColor;
		probeCtx.fillRect(0, 0, 1, 1);
		const d = probeCtx.getImageData(0, 0, 1, 1).data;
		if ((d[3] ?? 0) === 0) return fallback;
		return [d[0] ?? fallback[0], d[1] ?? fallback[1], d[2] ?? fallback[2]];
	} catch {
		return fallback;
	}
}

function rgba(rgb: readonly [number, number, number], alpha: number): string {
	return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha.toFixed(3)})`;
}

type LobeSpec = {
	orbitX: number;
	orbitY: number;
	speedX: number;
	speedY: number;
	phaseX: number;
	phaseY: number;
	radius: number;
	stretch: number;
	rotSpeed: number;
	shade: "primary" | "warm" | "cool";
	alpha: number;
};

const LOBES: readonly LobeSpec[] = [
	{
		orbitX: 0.28,
		orbitY: 0.24,
		speedX: 0.85,
		speedY: 1.18,
		phaseX: 0.2,
		phaseY: 1.4,
		radius: 0.72,
		stretch: 1.24,
		rotSpeed: 0.42,
		shade: "primary",
		alpha: 0.56,
	},
	{
		orbitX: 0.3,
		orbitY: 0.26,
		speedX: -1.07,
		speedY: 0.82,
		phaseX: 2.1,
		phaseY: 3.7,
		radius: 0.68,
		stretch: 1.2,
		rotSpeed: -0.48,
		shade: "cool",
		alpha: 0.52,
	},
	{
		orbitX: 0.25,
		orbitY: 0.3,
		speedX: 0.74,
		speedY: -1.02,
		phaseX: 4.3,
		phaseY: 0.8,
		radius: 0.66,
		stretch: 1.28,
		rotSpeed: 0.56,
		shade: "warm",
		alpha: 0.48,
	},
	{
		orbitX: 0.22,
		orbitY: 0.22,
		speedX: -0.82,
		speedY: -1.26,
		phaseX: 5.1,
		phaseY: 2.5,
		radius: 0.6,
		stretch: 1.18,
		rotSpeed: -0.36,
		shade: "primary",
		alpha: 0.46,
	},
	{
		orbitX: 0.2,
		orbitY: 0.24,
		speedX: 1.32,
		speedY: -0.9,
		phaseX: 1.7,
		phaseY: 4.9,
		radius: 0.54,
		stretch: 1.3,
		rotSpeed: 0.68,
		shade: "warm",
		alpha: 0.42,
	},
	{
		orbitX: 0.18,
		orbitY: 0.19,
		speedX: -1.22,
		speedY: 1.38,
		phaseX: 3.3,
		phaseY: 5.4,
		radius: 0.5,
		stretch: 1.22,
		rotSpeed: -0.62,
		shade: "cool",
		alpha: 0.42,
	},
];

function drawFluidFrame(
	ctx: CanvasRenderingContext2D,
	w: number,
	h: number,
	rgb: Rgb,
	darkTheme: boolean,
	time: number,
	energy: number,
	mode: VoiceOrbMode,
) {
	ctx.clearRect(0, 0, w, h);
	const cx = w * 0.5;
	const cy = h * 0.5;
	const half = Math.min(w, h) * 0.5;
	// Keep base radius compact so halo + orbiting lobes always stay well inside `half` with zero edge clipping.
	const base = Math.min(w, h) * 0.27;
	const palette = deriveOrbPalette(rgb);
	const endingScale = mode === "ending" ? 0.78 : 1;
	const breath = Math.sin(time * 1.35) * 0.04;
	const scale = (1 + breath + energy * 0.2) * endingScale;

	// 1. Soft wide ambient aura bloom (fades to 0 well before the canvas edge).
	const haloR = Math.min(half * 0.94, base * (1.42 + energy * 0.24) * endingScale);
	const halo = ctx.createRadialGradient(cx, cy, base * 0.08, cx, cy, haloR);
	halo.addColorStop(0, rgba(palette.primary, (darkTheme ? 0.32 : 0.26) + energy * 0.14));
	halo.addColorStop(0.55, rgba(palette.cool, (darkTheme ? 0.14 : 0.11) + energy * 0.08));
	halo.addColorStop(1, rgba(palette.primary, 0));
	ctx.globalCompositeOperation = "source-over";
	ctx.fillStyle = halo;
	ctx.beginPath();
	ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
	ctx.fill();

	// 2. Overlapping asymmetric smoky plasma lobes (`screen` on dark preserves rich color without white-clipping).
	ctx.globalCompositeOperation = darkTheme ? "screen" : "source-over";
	const swirlBoost = mode === "thinking" || mode === "working" || mode === "connecting" ? 1.35 : 1;

	for (const lobe of LOBES) {
		const spread = 1 + energy * 0.45;
		const ox =
			Math.sin(time * lobe.speedX * swirlBoost + lobe.phaseX) * base * lobe.orbitX * spread;
		const oy =
			Math.cos(time * lobe.speedY * swirlBoost + lobe.phaseY) * base * lobe.orbitY * spread;
		const lr = base * lobe.radius * scale * (0.93 + Math.sin(time * 1.65 + lobe.phaseX) * 0.07);
		const color = palette[lobe.shade];
		const alphaScale = darkTheme ? 1 : 0.84;
		const peakAlpha = Math.min(0.76, (lobe.alpha + energy * 0.16) * alphaScale);

		ctx.save();
		ctx.translate(cx + ox, cy + oy);
		ctx.rotate(time * lobe.rotSpeed * swirlBoost + lobe.phaseX);
		ctx.scale(lobe.stretch + energy * 0.1, 1 / (lobe.stretch - 0.1));

		const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, lr);
		grad.addColorStop(0, rgba(color, peakAlpha));
		grad.addColorStop(0.55, rgba(color, peakAlpha * 0.44));
		grad.addColorStop(1, rgba(color, 0));
		ctx.fillStyle = grad;
		ctx.beginPath();
		ctx.arc(0, 0, lr, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();
	}

	// 3. Soft translucent inner mist highlight (brightens gently on speech without turning into a harsh white dot).
	const coreDriftX = Math.sin(time * 1.6) * base * 0.06;
	const coreDriftY = Math.cos(time * 1.4) * base * 0.06;
	const coreR = base * (0.58 + energy * 0.22) * endingScale;
	const coreGrad = ctx.createRadialGradient(
		cx + coreDriftX,
		cy + coreDriftY,
		0,
		cx + coreDriftX,
		cy + coreDriftY,
		coreR,
	);
	coreGrad.addColorStop(0, rgba(palette.core, (darkTheme ? 0.38 : 0.46) + energy * 0.22));
	coreGrad.addColorStop(0.5, rgba(palette.warm, (darkTheme ? 0.22 : 0.2) + energy * 0.12));
	coreGrad.addColorStop(1, rgba(palette.primary, 0));
	ctx.fillStyle = coreGrad;
	ctx.beginPath();
	ctx.arc(cx + coreDriftX, cy + coreDriftY, coreR, 0, Math.PI * 2);
	ctx.fill();

	// 4. Radial edge feather mask guarantees mathematically zero alpha before the square canvas boundary.
	ctx.globalCompositeOperation = "destination-in";
	const mask = ctx.createRadialGradient(cx, cy, half * 0.72, cx, cy, half * 0.98);
	mask.addColorStop(0, "rgba(0, 0, 0, 1)");
	mask.addColorStop(1, "rgba(0, 0, 0, 0)");
	ctx.fillStyle = mask;
	ctx.fillRect(0, 0, w, h);
	ctx.globalCompositeOperation = "source-over";
}

/** Audio-reactive ethereal fluid orb rendered on a HiDPI Canvas 2D inside `.voice-orb`. */
export function VoiceOrb(props: {
	tone: string;
	mode: VoiceOrbMode;
	size: "picker" | "mini";
	readLevel?: () => number;
}) {
	const { tone, mode, size, readLevel } = props;
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const modeRef = useRef<VoiceOrbMode>(mode);
	const readLevelRef = useRef(readLevel);
	const targetRgbRef = useRef<Rgb>([120, 150, 240]);
	const currentRgbRef = useRef<Rgb | undefined>(undefined);
	const darkRef = useRef(true);

	modeRef.current = mode;
	readLevelRef.current = readLevel;

	// Sync target color & theme from CSS tokens whenever tone changes (smoothly lerped in RAF loop).
	useEffect(() => {
		const canvas = canvasRef.current;
		if (!tone || !canvas || typeof window === "undefined") return;
		const style = window.getComputedStyle(canvas);
		const orbRaw = style.getPropertyValue("--orb-color").trim();
		const sheetRaw = style.getPropertyValue("--sheet").trim();
		const nextRgb = probeCssColor(orbRaw, targetRgbRef.current);
		targetRgbRef.current = nextRgb;
		if (!currentRgbRef.current) currentRgbRef.current = [...nextRgb];
		const sheetRgb = probeCssColor(sheetRaw, [20, 20, 24]);
		const lum = 0.2126 * sheetRgb[0] + 0.7152 * sheetRgb[1] + 0.0722 * sheetRgb[2];
		darkRef.current = lum < 128;
	}, [tone]);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas || typeof window === "undefined") return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;

		const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
		const fallbackSize = size === "picker" ? 168 : 40;
		const syncSize = () => {
			const dpr = Math.min(2, window.devicePixelRatio || 1);
			const rect = canvas.getBoundingClientRect();
			const cssW = rect.width > 0 ? rect.width : fallbackSize;
			const cssH = rect.height > 0 ? rect.height : fallbackSize;
			const pxW = Math.max(1, Math.round(cssW * dpr));
			const pxH = Math.max(1, Math.round(cssH * dpr));
			if (canvas.width !== pxW || canvas.height !== pxH) {
				canvas.width = pxW;
				canvas.height = pxH;
			}
			return { pxW, pxH };
		};

		if (reducedMotion) {
			const { pxW, pxH } = syncSize();
			drawFluidFrame(
				ctx,
				pxW,
				pxH,
				targetRgbRef.current,
				darkRef.current,
				0.8,
				0.18,
				modeRef.current,
			);
			return;
		}

		let rafId = 0;
		let simTime = 0;
		let energy = 0.08;
		let lastTs = performance.now();

		const tick = (now: number) => {
			const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
			lastTs = now;
			const m = modeRef.current;
			const rawLevel = Math.max(0, Math.min(1, readLevelRef.current?.() ?? 0));

			let targetEnergy = rawLevel;
			if (m === "thinking" || m === "working" || m === "connecting") {
				targetEnergy = Math.max(rawLevel, 0.24 + 0.14 * Math.sin(simTime * 3.1));
			} else if (m === "speaking") {
				// Keep gentle floor while speaking even between syllables so it feels alive.
				targetEnergy = Math.max(rawLevel, 0.16 + 0.08 * Math.sin(simTime * 4.2));
			} else if (m === "ending") {
				targetEnergy = rawLevel * 0.6;
			}

			// Fast attack on speech bursts, silky release during pauses.
			const rate = targetEnergy > energy ? 14 : 4.5;
			energy += (targetEnergy - energy) * (1 - Math.exp(-dt * rate));

			const speed =
				m === "speaking"
					? 1.35 + energy * 1.9
					: m === "thinking" || m === "working" || m === "connecting"
						? 1.65
						: 0.72 + energy * 1.35;
			simTime += dt * speed;

			// Smooth color cross-fade (~300 ms) on voice switch.
			const cur = currentRgbRef.current ?? [...targetRgbRef.current];
			const tgt = targetRgbRef.current;
			const colorStep = 1 - Math.exp(-dt * 8.5);
			cur[0] += (tgt[0] - cur[0]) * colorStep;
			cur[1] += (tgt[1] - cur[1]) * colorStep;
			cur[2] += (tgt[2] - cur[2]) * colorStep;
			currentRgbRef.current = cur;

			const { pxW, pxH } = syncSize();
			drawFluidFrame(ctx, pxW, pxH, cur, darkRef.current, simTime, energy, m);
			rafId = window.requestAnimationFrame(tick);
		};

		rafId = window.requestAnimationFrame(tick);
		return () => window.cancelAnimationFrame(rafId);
	}, [size]);

	return <canvas ref={canvasRef} className="voice-orb-canvas" />;
}
