// Decode an image at its natural pixel dimensions for lightbox markup mode (split from Markup.tsx so Markup stays lazy).
import { useEffect, useState } from "react";
import type { LoadedImage } from "./markup-image.ts";

/** Decode the picture at `url` at its natural size (the strict file route serves it same-origin). */
export async function loadImage(url: string): Promise<LoadedImage> {
	const reply = await fetch(url, { credentials: "same-origin" });
	if (!reply.ok) throw new Error(`Couldn't read the picture (HTTP ${reply.status}).`);
	const bitmap = await createImageBitmap(await reply.blob());
	return { width: bitmap.width, height: bitmap.height, drawable: bitmap };
}

/** Load the picture at its natural size (once per open file): what `composeMarkup` needs, and the size the strokes are in. */
export function useNaturalSize(
	url: string,
	load: (url: string) => Promise<LoadedImage> = loadImage,
): { width: number; height: number } | undefined {
	const [size, setSize] = useState<{ width: number; height: number } | undefined>();
	useEffect(() => {
		let live = true;
		setSize(undefined);
		load(url).then(
			(image) => {
				if (live) setSize({ width: image.width, height: image.height });
			},
			() => {
				// A picture that does not decode draws nothing: markup mode offers no canvas rather than a blank one.
				if (live) setSize(undefined);
			},
		);
		return () => {
			live = false;
		};
	}, [url, load]);
	return size;
}
