// Shared upload/library byte caps and playable media classification (no node:* imports; shared by server and web UI).

/** Default maximum size for non-media uploads and library reads (20 MiB). */
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
/** Maximum size for sniffed playable video/audio uploads and HTTP Range library streaming (100 MiB). */
export const UPLOAD_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
/** Default maximum size for non-media library files (20 MiB). */
export const LIBRARY_MAX_FILE_BYTES = UPLOAD_MAX_BYTES;
/** Maximum size for sniffed playable video/audio library streaming (100 MiB). */
export const LIBRARY_MEDIA_MAX_BYTES = UPLOAD_MEDIA_MAX_BYTES;
/** Maximum raw byte size previewed or edited inside `LibraryDocModal` (512 KiB). */
export const LIBRARY_DOC_MAX_BYTES = 512 * 1024;
/** Maximum raw byte size rendered inside the sandboxed HTML widget iframe (1 MiB). */
export const LIBRARY_WIDGET_MAX_BYTES = 1024 * 1024;

/** True when `pathOrName` ends with `.html` or `.htm` (case-insensitive, excluding dotfiles like `.html`). */
export function isHtmlWidgetPath(pathOrName: string): boolean {
	const ext = fileExtension(pathOrName);
	return ext === "html" || ext === "htm";
}

/** File names that browsers may execute as markup/script if served inline, regardless of byte content. */
export const FORCED_ATTACHMENT_NAME_RE = /\.(?:html?|svg|xhtml)$/i;

/** Video file extensions matching containers sniffed by `src/core/file-sniff.ts` (excludes MKV/AVI). */
export const PLAYABLE_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp4",
	"m4v",
	"mov",
	"webm",
	"ogv",
	"3gp",
	"3g2",
]);

/** Audio file extensions matching containers sniffed by `src/core/file-sniff.ts`. */
export const PLAYABLE_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp3",
	"m4a",
	"wav",
	"flac",
	"ogg",
	"oga",
	"opus",
]);

/** MIME types accepted for extensionless playable media files (excludes MKV/AVI). */
export const PLAYABLE_MEDIA_MIMES: ReadonlySet<string> = new Set([
	"video/mp4",
	"video/quicktime",
	"video/webm",
	"video/ogg",
	"video/3gpp",
	"video/3gpp2",
	"audio/mpeg",
	"audio/mp4",
	"audio/x-m4a",
	"audio/wav",
	"audio/x-wav",
	"audio/ogg",
	"audio/flac",
	"audio/opus",
]);

function fileExtension(pathOrName: string): string {
	const base = pathOrName.slice(
		Math.max(pathOrName.lastIndexOf("/"), pathOrName.lastIndexOf("\\")) + 1,
	);
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** True when `name` must always be served as an attachment (`.html`, `.htm`, `.svg`, `.xhtml`). */
export function isForcedAttachmentName(name: string): boolean {
	return FORCED_ATTACHMENT_NAME_RE.test(name);
}

/** Browser-playable `"video"` or `"audio"` kind by extension (case-insensitive), or `undefined`. */
export function playableMediaKind(pathOrName: string): "video" | "audio" | undefined {
	const ext = fileExtension(pathOrName);
	if (PLAYABLE_VIDEO_EXTENSIONS.has(ext)) return "video";
	if (PLAYABLE_AUDIO_EXTENSIONS.has(ext)) return "audio";
	return undefined;
}

/** True when `file` qualifies for the 100 MiB playable media cap (never forced-attachment names, MKV, or AVI). */
export function isPlayableMediaFile(file: { name: string; type?: string }): boolean {
	if (isForcedAttachmentName(file.name)) return false;
	const ext = fileExtension(file.name);
	if (ext !== "") return PLAYABLE_VIDEO_EXTENSIONS.has(ext) || PLAYABLE_AUDIO_EXTENSIONS.has(ext);
	const mime = (file.type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return PLAYABLE_MEDIA_MIMES.has(mime);
}

/** Effective byte cap for attaching or uploading `file`: 100 MiB for playable media, else 20 MiB. */
export function maxAttachmentBytesFor(file: { name: string; type?: string }): number {
	return isPlayableMediaFile(file) ? UPLOAD_MEDIA_MAX_BYTES : UPLOAD_MAX_BYTES;
}
