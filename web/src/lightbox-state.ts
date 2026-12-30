// The image lightbox's state (docs/info-pane-plan.md, slice 9): one lightbox for the whole app, kept in module state like the
// info pane's own choice (info-pane.ts) — a Library row and a message chip both open it, and the chat renders the overlay
// inside its own column (Chat.tsx), so nothing has to thread a callback through the pane or the transcript. No React, no
// DOM: the overlay subscribes (lightbox.tsx) and a node test drives open / step / close directly.
import { displayName } from "./attachments.ts";
import { filePreviewable, mediaKind, splitPath } from "./library.ts";

/** Whether `path` opens inside the unified Media Lightbox (previewable raster images and browser-playable videos; audio stays in its own player). */
export function lightboxPreviewable(path: string): boolean {
	return filePreviewable(path) || mediaKind(path) === "video";
}

/** The filename to show for a file of the strip (the save stamp stripped, as everywhere in the UI). */
export function lightboxFileName(path: string): string {
	return displayName(splitPath(path).name);
}

/** The image on screen, or "" when the lightbox is closed (what its pill, its `alt` and the composer's placeholder say). */
export function lightboxName(state: LightboxState | undefined): string {
	if (state === undefined) return "";
	return lightboxFileName(state.files[state.index] ?? state.files[0] ?? "");
}

/**
 * What the chat's composer says while the lightbox is open (docs/info-pane-plan.md, slice 9): `Message about "shot.png"`,
 * so the field says what its Send will carry. Undefined for a closed lightbox, for another bot's lightbox (one chat is on
 * screen; the state is the app's) and for a group chat, which has no lightbox at all.
 */
export function lightboxPlaceholder(
	state: LightboxState | undefined,
	slug: string | undefined,
): string | undefined {
	const own = lightboxForChat(state, slug);
	return own === undefined ? undefined : `Message about "${lightboxName(own)}"`;
}

/**
 * `state` when it is the lightbox of `slug`'s chat, else undefined. The store is the app's, so another bot's lightbox
 * stays open in it, off screen, until its own chat is back.
 */
export function lightboxForChat(
	state: LightboxState | undefined,
	slug: string | undefined,
): LightboxState | undefined {
	return state?.slug === slug ? state : undefined;
}

/**
 * What the lightbox shows: the bot whose workspace the files are in, the images of the strip (workspace-relative paths, in
 * the order they were handed over) and which of them is on screen.
 */
export type LightboxState = { slug: string; files: readonly string[]; index: number };

/** The images and videos of `paths` a lightbox may show: svg, audio, and anything else stay out, and a path given twice is one thumbnail. */
export function previewablePaths(paths: readonly string[]): string[] {
	return [...new Set(paths)].filter((path) => lightboxPreviewable(path));
}

/**
 * The lightbox a click on `path` opens, or undefined when `path` is no previewable image or video (nothing opens: the
 * file goes to its own viewer or a new tab). `files` is the set the filmstrip steps through — only its previewable
 * images and videos are kept; a caller that handed over no set (or one without `path`) still shows its own item, alone.
 */
export function lightboxFor(
	slug: string,
	path: string,
	files: readonly string[] = [],
): LightboxState | undefined {
	if (!lightboxPreviewable(path)) return undefined;
	const items = previewablePaths(files);
	if (!items.includes(path)) items.unshift(path);
	return { slug, files: items, index: items.indexOf(path) };
}

/**
 * Where a step of `delta` lands among `count` images: the ends wrap around, so the ‹ › buttons are never disabled (a
 * disabled button would drop the focus) and ← at the first image goes to the last.
 */
export function stepIndex(index: number, count: number, delta: number): number {
	if (count <= 0) return 0;
	return (((index + delta) % count) + count) % count;
}

/**
 * The path a Send must carry for the image on screen (docs/info-pane-plan.md, slice 9): the message's `attachments` field
 * takes any workspace file (the server validates it through the Library's containment), so the open image rides along
 * as itself — no copy. `undefined` when there is nothing to attach. No React, no DOM.
 */
export function attachmentForLightbox(state: LightboxState | undefined): string | undefined {
	if (state === undefined) return undefined;
	return state.files[state.index] ?? state.files[0];
}

/** What a click on a file does (a Library row): a previewable image or video opens the lightbox over `files`; anything else goes to `openInTab`. */
export function openFileOrLightbox(
	slug: string,
	path: string,
	files: readonly string[],
	openInTab: (path: string) => void,
): void {
	if (lightboxPreviewable(path)) openLightbox(slug, path, files);
	else openInTab(path);
}

let current: LightboxState | undefined;
const listeners = new Set<() => void>();

/** The lightbox on screen, undefined when it is closed. The same reference until it changes (useSyncExternalStore's snapshot). */
export function lightboxSnapshot(): LightboxState | undefined {
	return current;
}

/** Run `listener` when the lightbox opens, steps or closes; returns the way to stop. */
export function subscribeLightbox(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function publish(next: LightboxState | undefined): void {
	current = next;
	for (const listener of listeners) listener();
}

/** Open the lightbox on `path` of `slug`, with `files` as the filmstrip (only its previewable images are kept). Does nothing for a file that is no previewable image. */
export function openLightbox(slug: string, path: string, files: readonly string[] = []): void {
	const next = lightboxFor(slug, path, files);
	if (next) publish(next);
}

/** Close it (Esc, ×, or a click on the scrim). */
export function closeLightbox(): void {
	if (current !== undefined) publish(undefined);
}

/** ‹ › and ← →: another image of the strip. Nothing happens when it is closed or alone. */
export function stepLightbox(delta: number): void {
	if (current === undefined) return;
	const index = stepIndex(current.index, current.files.length, delta);
	if (index !== current.index) publish({ ...current, index });
}

/** A click on a thumbnail: show that file of the strip. A path outside the strip is ignored. */
export function showLightbox(path: string): void {
	if (current === undefined) return;
	const index = current.files.indexOf(path);
	if (index < 0 || index === current.index) return;
	publish({ ...current, index });
}

/**
 * A marked-up copy was saved (docs/info-pane-plan.md, slice 10): it goes to the FRONT of the strip and is shown, so the
 * counter says what happened and the reader sees the picture they just made. A copy of a file already in the strip is
 * moved to the front rather than listed twice. Nothing happens when the lightbox closed while the upload ran.
 */
export function addSavedImage(slug: string, path: string): void {
	if (current === undefined || current.slug !== slug) return;
	const files = [path, ...current.files.filter((one) => one !== path)];
	publish({ ...current, files, index: 0 });
}
