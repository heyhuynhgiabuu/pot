// Role glyphs (docs/design.md §11): one hand-drawn line icon per role, drawn as the initial is — white on the avatar
// colour, 16×16 viewBox, stroke currentColor, stroke-width 1.75, aria-hidden (the name beside it is the label).
// Which glyph (or none: the initial) is `avatarGlyph` in avatar.ts. Kept to 1–3 paths each, same weight, no fills.
import { type RefObject, useEffect, useRef, useState } from "react";
import {
	AVATAR_PALETTE,
	AVATAR_SHAPES,
	type AvatarShape,
	BLOB_EYES,
	blobEyes,
	blobPath,
	blobPoints,
	type GlyphId,
	MORPH_MS,
	morphPoints,
	PI_WALKER_EYES,
	PI_WALKER_PATH,
	PRIMARY_AVATAR,
	type StoredAvatar,
} from "./avatar.ts";

const GLYPHS: Record<GlyphId, readonly string[]> = {
	// A paper plane, nose up-right, the lower wing folded back: the researcher that goes and comes back.
	iris: ["M14 2.5L2 8l4.5 1.5L14 2.5z", "M6.5 9.5l1 4 4-5.5"],
	// A compass: the draftsman's circle and a needle pointing north-east.
	daedalus: ["M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13z", "M10.5 5.5L9 9l-3.5 1.5L7 7z"],
	// A quill: two edges of the feather and the nib.
	kalliope: ["M13 2.5C9 3 5.5 6.5 4.5 11.5", "M13 2.5c.5 4-3 7.5-7 8", "M4.5 11.5L2.5 13.5"],
	// Balanced scales: a post on a foot, a beam, two pans hanging from its ends.
	themis: [
		"M8 2v11 M5 13h6",
		"M2.5 5.5h11",
		"M2.5 5.5l-1 3.5a2 2 0 004 0z M13.5 5.5l1 3.5a2 2 0 01-4 0z",
	],
	// An eye: the almond and the pupil.
	argus: [
		"M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z",
		"M8 6.5a1.5 1.5 0 100 3 1.5 1.5 0 000-3z",
	],
	// A telescope on its stand: the tapered tube pointing up-right, the lens rim, two legs.
	odysseus: [
		"M3.4 11.4L10.2 3.2 12.8 5.8 4.6 12.6z",
		"M10.6 3.6l2.6 2.6",
		"M7.6 9.6l-1.8 4.9 M7.6 9.6l2.2 4.4",
	],
	// A scroll: the sheet, its rolled top, two lines of writing.
	mnemo: ["M3.5 4h9v8h-9z", "M3.5 4c0-1.2.8-2 2-2h7c-1.2 0-2 .8-2 2", "M6 7h4 M6 9.5h4"],
	// A clock: the face, the hands, the crown.
	kairos: ["M8 2a6 6 0 100 12 6 6 0 000-12z", "M8 5v3.5l2.5 1.5", "M6.5 1.5h3"],
	// A spark: eight points on two crossed lines (Athena and Pi Bot — an owl would be fussy).
	spark: ["M8 1.5v13 M1.5 8h13", "M4.5 4.5l7 7 M11.5 4.5l-7 7"],
};

/** A glyph at `size` px (14 / 16 / 20), centred on the avatar disc; `aria-hidden` like every icon. */
export function Glyph({ id, size = 16 }: { id: GlyphId; size?: 14 | 16 | 20 }) {
	return (
		<svg
			className="glyph"
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			{GLYPHS[id].map((d) => (
				<path key={d} d={d} />
			))}
		</svg>
	);
}

// ───────── blob avatars (docs/design.md §11, §12): the shapes of the New bot dialog, drawn on a 48×48 box ─────────
// Every shape is ONE filled path (`body`, in the avatar's colour) plus two eye dots (`blob-eye` circles in `BLOB_EYES`).
// The geometry (the same Bézier structure for every shape, so one can morph into another) is in avatar.ts.

/** Each shape's final body path and eyes, drawn once. */
export const BLOBS = Object.fromEntries(
	AVATAR_SHAPES.map((shape) => {
		const points = blobPoints(shape);
		return [shape, { body: blobPath(points), eyes: blobEyes(points) }];
	}),
) as Record<AvatarShape, { body: string; eyes: ReturnType<typeof blobEyes> }>;

const colourOf = (avatar: StoredAvatar): string =>
	AVATAR_PALETTE[avatar.color]?.hex ?? AVATAR_PALETTE[0].hex;

/** The elements a morph moves: the body path and the two eyes. */
type BlobRefs = {
	body: RefObject<SVGPathElement | null>;
	eyes: readonly [RefObject<SVGCircleElement | null>, RefObject<SVGCircleElement | null>];
};

function BlobFrame(props: {
	body: string;
	eyes: readonly (readonly [number, number, number])[];
	colour: string;
	size: number;
	className?: string;
	refs?: BlobRefs;
	/** Degrees the shape rests turned (the preview's slight lean); the body and the eyes turn together, about the centre. */
	tilt?: number;
}) {
	const { body, eyes, colour, size, className, refs, tilt } = props;
	const parts = (
		<>
			<path ref={refs?.body} className="blob-body" d={body} fill={colour} />
			{eyes.map(([cx, cy, r], index) => (
				<circle
					// biome-ignore lint/suspicious/noArrayIndexKey: two eyes, always in this order
					key={index}
					ref={refs?.eyes[index]}
					className="blob-eye"
					cx={cx}
					cy={cy}
					r={r}
					fill={BLOB_EYES}
				/>
			))}
		</>
	);
	return (
		<svg
			className={className ? `blob ${className}` : "blob"}
			viewBox="0 0 48 48"
			width={size}
			height={size}
			aria-hidden="true"
		>
			{tilt ? <g transform={`rotate(${tilt} 24 24)`}>{parts}</g> : parts}
		</svg>
	);
}

function BlobSvg(props: {
	shape: AvatarShape;
	colour: string;
	size: number;
	className?: string;
	refs?: BlobRefs;
	tilt?: number;
}) {
	const { shape, ...rest } = props;
	const { body, eyes } = BLOBS[shape];
	return <BlobFrame body={body} eyes={eyes} {...rest} />;
}

/**
 * The primary bot's Playful π Walker silhouette (Pot UI v5 §2): uses the bot's stored palette colour when set, else the
 * default primary colour, with BLOB_EYES (≥ 4.5:1 contrast in light and dark).
 */
export function PiWalker(props: { avatar?: StoredAvatar; size: number; className?: string }) {
	const { avatar, size, className } = props;
	return (
		<BlobFrame
			body={PI_WALKER_PATH}
			eyes={PI_WALKER_EYES}
			colour={colourOf(avatar ?? PRIMARY_AVATAR)}
			size={size}
			className={className}
		/>
	);
}

/**
 * A blob avatar, still: the shape in the palette colour, dark eyes. `aria-hidden` (the name beside it, or the button's
 * `aria-label`, is the label). The edge is a faint line (`.blob-body`) so the white one shows on the sheet.
 */
export function Blob(props: { avatar: StoredAvatar; size: number; className?: string }) {
	const { avatar, size, className } = props;
	return (
		<BlobSvg shape={avatar.shape} colour={colourOf(avatar)} size={size} className={className} />
	);
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/**
 * The morph of the New bot preview. The elements are drawn once, at the shape the hook first saw (so the server render
 * and the first paint show the final path with no script); when `shape` changes the hook moves the path and the eyes
 * itself — requestAnimationFrame, MORPH_MS, easeOutBack — writing attributes through the refs, never state. The loop
 * starts from the points on screen now (a click in the middle of a morph turns round from there), is the only one
 * (the effect's cleanup cancels it) and runs only while morphing. With reduced motion the new shape is drawn at once.
 */
export function useBlobMorph(shape: AvatarShape): BlobRefs {
	const body = useRef<SVGPathElement>(null);
	const left = useRef<SVGCircleElement>(null);
	const right = useRef<SVGCircleElement>(null);
	const shown = useRef<readonly number[]>(blobPoints(shape));

	useEffect(() => {
		const target = blobPoints(shape);
		if (shown.current === target) return;
		const from = shown.current;
		const draw = (points: readonly number[]): void => {
			shown.current = points;
			body.current?.setAttribute("d", blobPath(points));
			blobEyes(points).forEach(([cx, cy, r], index) => {
				const eye = (index === 0 ? left : right).current;
				eye?.setAttribute("cx", String(cx));
				eye?.setAttribute("cy", String(cy));
				eye?.setAttribute("r", String(r));
			});
		};
		if (window.matchMedia?.(REDUCED_MOTION).matches) {
			draw(target);
			return;
		}
		let frame = 0;
		let began: number | undefined;
		const tick = (now: number): void => {
			began ??= now;
			const t = Math.min(1, (now - began) / MORPH_MS);
			draw(t >= 1 ? target : morphPoints(from, target, t));
			frame = t < 1 ? requestAnimationFrame(tick) : 0;
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [shape]);

	return { body, eyes: [left, right] };
}

/** How far the preview rests turned, in degrees (Grok's panel avatars lean the same way). */
export const BLOB_TILT = -8;

/**
 * The big blob of the New bot dialog: `Blob`, with the morph (`useBlobMorph`), the resting tilt (a static `rotate` on the
 * inner group), and — in CSS — the breathing bob, the eye glances and blinks, the body's gaze-follow turn (`.blob-yaw`, its
 * own div between the stage and the svg so the gaze turn stays alone on the stage). The pick-flip is gone (user
 * 2026-11-19): picking a shape only morphs.
 */
export function BlobPreview(props: { avatar: StoredAvatar; size: number }) {
	const { avatar, size } = props;
	// The shape drawn into the markup never changes, so React never writes over what the morph has put in the DOM.
	const [first] = useState(avatar.shape);
	const refs = useBlobMorph(avatar.shape);
	return (
		<div className="blob-stage">
			<div className="blob-yaw">
				<BlobSvg shape={first} colour={colourOf(avatar)} size={size} refs={refs} tilt={BLOB_TILT} />
			</div>
		</div>
	);
}
