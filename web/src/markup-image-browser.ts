// The real browser pieces for markup mode (markup-image.ts): fetch + `createImageBitmap` for the picture, a canvas element
// for the composed copy, and the page's own ink tokens. Kept apart so markup-image.ts carries no DOM types (the root
// tsconfig has none, and the node tests import it); call these when needed, never at import.
import { type CanvasBox, type ComposeDeps, inkOf } from "./markup-image.ts";
import { loadImage } from "./useNaturalSize.ts";

export { loadImage } from "./useNaturalSize.ts";

/** One CSS custom property of the page (`--markup-red`, `--accent`), or "" where there is no document. */
export function computedToken(name: string): string {
	if (typeof document === "undefined") return "";
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** The ink of a pen colour, from the page's tokens (a real `getComputedStyle`). */
export function ink(colour: string): string {
	return inkOf(colour, computedToken);
}

/** An offscreen canvas of `width`×`height` device pixels. */
export function canvasOf(width: number, height: number): CanvasBox {
	const element = document.createElement("canvas");
	element.width = width;
	element.height = height;
	return element;
}

/** The real browser pieces for `composeMarkup`. */
export function markupBrowserDeps(): ComposeDeps {
	return { load: loadImage, canvasOf, ink };
}
