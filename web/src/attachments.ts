// The composer's attached files (docs/attach-files-plan.md, slice 7b), pure: what a pick turns into, how the chips are
// uploaded one by one on Send, and the one-line reasons. No React, no DOM: the upload and the clock are injected.
//
// A pick's pictures are shrunk on the way in ("Optimize images on pick"): `attachFiles` runs `optimizeForUpload`
// (optimize-image.ts), and the chip then carries the bytes that will actually go up — under the user's own name, so the
// upload and everything after it are unchanged. Pure: the browser pieces are injected.
import { maxAttachmentBytesFor, UPLOAD_MEDIA_MAX_BYTES } from "../../src/shared/media-limits.ts";
import { UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import {
	MAX_UPLOAD_BYTES,
	type OptimizeImageDeps,
	optimizeForUpload,
	type PickableFile,
	worthOptimizing,
} from "./optimize-image.ts";

export { maxAttachmentBytesFor };

/** At most this many files ride on one message (the server refuses more). */
export const MAX_ATTACHMENTS = 5;
/** The biggest non-media file the server takes (and the Library serves back): the optimiser's cap (`optimize-image.ts`). */
export const MAX_ATTACHMENT_BYTES = MAX_UPLOAD_BYTES;
/** The biggest playable video/audio file the server takes and streams back (100 MiB). */
export const MAX_MEDIA_ATTACHMENT_BYTES = UPLOAD_MEDIA_MAX_BYTES;
/** The non-media cap's refusal, in the chip's own words. */
export const OVER_CAP = "Over 20 MB";
/** The playable media cap's refusal, in the chip's own words. */
export const OVER_MEDIA_CAP = "Over 100 MB";
/** The fifth file's refusal, in the chip's own words. */
export const TOO_MANY = `Only ${MAX_ATTACHMENTS} files fit in one message`;

/** What a chip needs from a `File`: its name and size (the bytes go to `upload` as the file itself). */
export type PickedFile = { name: string; size: number; type?: string };

/** `pending` = not uploaded yet, `uploading` = in flight, `done` = on the server (`path` is set), `failed` = `reason` says why. */
export type ChipStatus = "pending" | "uploading" | "done" | "failed";

export type Chip<F extends PickedFile = File> = {
	key: number;
	file: F;
	status: ChipStatus;
	/** The workspace-relative path the server gave the uploaded file. */
	path?: string;
	/** Optional same-origin preview URL for an already-uploaded image restored into the composer. */
	previewUrl?: string;
	/** Byte size to display when `file` is a 0-byte placeholder for an already-uploaded workspace file. */
	displaySize?: number;
	/** Why the last upload failed, in the server's words. */
	reason?: string;
	/**
	 * Set when the pick was shrunk before upload: `file` already holds the smaller bytes (under the user's name), and this
	 * says what was thrown away — `originalSize` and the chip's tooltip ("Optimized from 24.1 MB").
	 */
	optimized?: { originalSize: number; note: string };
};

/** The server's answer to an upload. */
export type Uploaded = { path: string; name: string; size: number };

/**
 * A pick: the files that fit become pending chips (in order); each one that does not — over 20 MB (or 100 MB for
 * playable video/audio), or past the fifth — is refused and named in `refused` with the reason. Nothing refused is ever uploaded.
 */
export function addPicked<F extends PickedFile>(
	chips: readonly Chip<F>[],
	picked: readonly F[],
	nextKey: number,
): { chips: Chip<F>[]; refused: { name: string; reason: string }[]; nextKey: number } {
	const next = [...chips];
	const refused: { name: string; reason: string }[] = [];
	let key = nextKey;
	for (const file of picked) {
		const reason = refusalOf(file.size, next.length, file);
		if (reason !== null) {
			refused.push({ name: file.name, reason });
		} else {
			next.push({ key, file, status: "pending" });
			key += 1;
		}
	}
	return { chips: next, refused, nextKey: key };
}

/** Why a file is refused at pick time — over 100 MB (playable media), over 20 MB (other files), or past the fifth — or null. */
export function refusalOf(
	size: number,
	count: number,
	file?: Pick<PickedFile, "name" | "type">,
): string | null {
	const cap = file ? maxAttachmentBytesFor(file) : MAX_ATTACHMENT_BYTES;
	if (size > cap) return cap > MAX_ATTACHMENT_BYTES ? tr("Over 100 MB") : tr("Over 20 MB");
	if (count >= MAX_ATTACHMENTS)
		return tr("Only {count} files fit in one message", { count: MAX_ATTACHMENTS });
	return null;
}

/** What a pick's chips are made of: how the browser shrank the picture, and how its bytes become a picked file again. */
export type OptimizePickDeps<F extends PickedFile> = {
	/** The browser pieces of `optimizeForUpload` (optimize-image-browser.ts in the app). */
	image: OptimizeImageDeps;
	/**
	 * The shrunk bytes as the picker's own kind of file, under the user's name — a new `File` in the app (so the chip, the
	 * upload and the lightbox all see the same shape), a plain object in a test.
	 */
	fileOf: (bytes: Blob, picked: PickableFile) => F;
};

/**
 * A pick handed out as CHIPS: `addPicked`'s rules (the fifth file, the 20 MB / 100 MB playable media cap), except that an image over 2 MiB is
 * shrunk first (`optimizeForUpload`) and its chip carries the bytes that will actually go up, under the name the user
 * picked — its size is the new one, and `optimized` says what was thrown away (the chip's tooltip). So a picture that
 * shrinks under the cap becomes a chip where the old rules would have refused it, and one that does not is refused with
 * the same words as before. Nothing is uploaded here: Send still uploads the chips, one at a time.
 */
export async function attachFiles<F extends PickedFile>(
	chips: readonly Chip<F>[],
	picked: readonly F[],
	nextKey: number,
	deps: OptimizePickDeps<F>,
): Promise<{ chips: Chip<F>[]; refused: { name: string; reason: string }[]; nextKey: number }> {
	const next = [...chips];
	const refused: { name: string; reason: string }[] = [];
	let key = nextKey;
	for (const file of picked) {
		// The fifth is the fifth whatever the file is: refused before anything is decoded.
		if (next.length >= MAX_ATTACHMENTS) {
			refused.push({
				name: file.name,
				reason: tr("Only {count} files fit in one message", { count: MAX_ATTACHMENTS }),
			});
			continue;
		}
		// What the chip will carry: the shrunk bytes, or the file itself (nothing under 2 MiB, no GIF, no other file is decoded).
		let prepared = file;
		let optimized: { originalSize: number; note: string } | undefined;
		if (worthOptimizing(file)) {
			// A canvas that will not be had, a decoder that throws: the pick keeps its own bytes, never a hole.
			const result = await optimizeForUpload(file, file as unknown as Blob, deps.image).catch(
				() => undefined,
			);
			if (result?.tooBig) {
				refused.push({ name: file.name, reason: tr("Over 20 MB") });
				continue;
			}
			if (result?.changed) {
				prepared = deps.fileOf(result.bytes, file);
				optimized = { originalSize: result.originalSize, note: result.note };
			}
		}
		// The cap reads the bytes that would go up, not the pick's own: a shrunk picture is no longer over it.
		const reason = refusalOf(prepared.size, next.length, prepared);
		if (reason !== null) {
			refused.push({ name: file.name, reason });
			continue;
		}
		next.push({ key, file: prepared, status: "pending", ...(optimized ? { optimized } : {}) });
		key += 1;
	}
	return { chips: next, refused, nextKey: key };
}

/** The Alert's sentence for a pick that was (partly) refused. */
export function refusedNote(refused: readonly { name: string; reason: string }[]): {
	message: string;
	details: string;
} {
	return {
		message:
			refused.length === 1
				? tr("Couldn't attach {name}.", { name: refused[0]?.name ?? "" })
				: tr("Couldn't attach some files."),
		details: refused.map((one) => `${one.name}: ${one.reason}`).join("\n"),
	};
}

/** The paths of the finished chips, sorted: what the request-id check compares ("same text + same files = same id"). */

/** A stored file's display name: the save stamp is plumbing (`20261118-093015-ab12-report.pdf` → `report.pdf`). */
export function displayName(name: string): string {
	return name.replace(/^\d{8}-\d{6}-[0-9a-f]{4}-/, "");
}

/**
 * The attempt record of one send: the files are the paths the uploads RETURNED, sorted — never the chips' state, which
 * is stale the moment an upload fills a path in (a retry after a lost reply must compare what was actually sent).
 */
export function attemptFor(
	text: string,
	mode: string,
	answers: number | undefined,
	paths: readonly string[],
): Attempt {
	return { text, mode, answers, files: [...paths].sort() };
}

export type UploadOutcome =
	{ ok: true; paths: string[] } | { ok: false; name: string; reason: string };

/**
 * Upload the chips that have no path yet, ONE BY ONE and in order; the first failure stops the run (that chip becomes
 * `failed`, the later ones stay `pending`). Chips already `done` are not touched. `paths` follows the chips' order.
 * A 401 is not a chip's failure: it is thrown for the app's own sign-in handling.
 */
export async function uploadChips<F extends PickedFile>(
	chips: readonly Chip<F>[],
	upload: (file: F) => Promise<Uploaded>,
	update: (key: number, change: Partial<Chip<F>>) => void,
): Promise<UploadOutcome> {
	const paths: string[] = [];
	for (const chip of chips) {
		if (chip.path !== undefined) {
			paths.push(chip.path);
			continue;
		}
		update(chip.key, { status: "uploading", reason: undefined });
		try {
			const saved = await upload(chip.file);
			update(chip.key, { status: "done", path: saved.path, reason: undefined });
			paths.push(saved.path);
		} catch (cause) {
			if (cause instanceof UnauthorizedError) {
				update(chip.key, { status: "pending" });
				throw cause;
			}
			const reason = cause instanceof Error ? cause.message : String(cause);
			update(chip.key, { status: "failed", reason });
			return { ok: false, name: chip.file.name, reason };
		}
	}
	return { ok: true, paths };
}

/** What a send attempt carries, for the retry check: the text, the mode, the card it answers and its files (sorted). */
export type Attempt = {
	text: string;
	mode: string;
	answers: number | undefined;
	files: string[];
};

/**
 * Is this send a retry of the last one? Same text, same mode, same card and the same set of files → the same request id
 * (a lost reply is retried, not duplicated). A different file set is a new request.
 */
export function sameAttempt(previous: Attempt | undefined, next: Attempt): boolean {
	if (!previous) return false;
	return (
		previous.text === next.text &&
		previous.mode === next.mode &&
		previous.answers === next.answers &&
		previous.files.join("\n") === next.files.join("\n")
	);
}

/**
 * A chip's tooltip: a failed chip's why (it also shows "!"), else what the pick became when it was shrunk before upload
 * ("Optimized from 24.1 MB"), else "" (nothing to say).
 */
export function chipTitle(chip: Pick<Chip<PickedFile>, "status" | "reason" | "optimized">): string {
	if (chip.status === "failed") return chip.reason ?? "Upload failed";
	return chip.optimized?.note ?? "";
}

/** Structural subset of `DataTransfer` used for clipboard media paste (testable in Node without DOM globals). */
export type ClipboardDataLike = {
	items?: ArrayLike<{ kind: string; type?: string; getAsFile(): File | null }>;
	files?: ArrayLike<File>;
	getData?: (type: string) => string;
};

const MEDIA_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"avif",
	"bmp",
	"ico",
	"heic",
	"heif",
	"mp4",
	"mov",
	"webm",
	"m4v",
	"mkv",
	"ogv",
	"avi",
	"3gp",
]);

const MIME_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/avif": "avif",
	"image/bmp": "bmp",
	"image/heic": "heic",
	"image/heif": "heif",
	"image/svg+xml": "svg",
	"video/mp4": "mp4",
	"video/quicktime": "mov",
	"video/webm": "webm",
	"video/x-matroska": "mkv",
	"video/ogg": "ogv",
	"video/x-msvideo": "avi",
	"video/3gpp": "3gp",
};

function mediaExtension(name: string): string {
	const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1);
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** True when a clipboard file is an image or video (by MIME type, or by extension when the OS omits MIME). */
export function isClipboardMediaFile(file: Pick<PickedFile, "name" | "type">): boolean {
	const mime = (file.type ?? "").toLowerCase();
	if (mime.startsWith("image/") || mime.startsWith("video/")) return true;
	if (mime !== "") return false;
	return MEDIA_EXTENSIONS.has(mediaExtension(file.name));
}

/** Keep a pasted file's real name, or synthesize a readable name from its MIME type when unnamed or `"blob"`. */
export function pastedFileName(file: Pick<PickedFile, "name" | "type">, index = 0): string {
	const trimmed = file.name.trim();
	if (trimmed !== "" && trimmed.toLowerCase() !== "blob") return trimmed;
	const mime = (file.type ?? "").toLowerCase();
	const isVideo = mime.startsWith("video/");
	const ext = MIME_EXTENSIONS[mime] ?? (isVideo ? "mp4" : "png");
	const base = isVideo ? "pasted-video" : "pasted-image";
	return index > 0 ? `${base}-${index + 1}.${ext}` : `${base}.${ext}`;
}

function plainMatchesFileNames(plain: string, files: readonly Pick<PickedFile, "name">[]): boolean {
	const names = new Set(files.map((file) => file.name.trim()).filter((name) => name !== ""));
	if (names.size === 0) return false;
	const lines = plain
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
	return lines.length > 0 && lines.every((line) => names.has(line));
}

/**
 * Extract image and video files from a paste event's clipboard payload.
 * Prefers `items` (`kind === "file"`) and falls back to `files`; suppresses default text paste when `text/plain` is
 * empty or only echoes Finder-copied filenames so pasting a file does not dump its name into the message field.
 */
export function clipboardMediaFiles(data: ClipboardDataLike | null | undefined): {
	files: File[];
	suppressText: boolean;
} {
	if (!data) return { files: [], suppressText: false };
	const raw: File[] = [];
	if (data.items) {
		for (let i = 0; i < data.items.length; i++) {
			const item = data.items[i];
			if (item?.kind !== "file") continue;
			const file = item.getAsFile();
			if (file) raw.push(file);
		}
	}
	if (raw.length === 0 && data.files) {
		for (let i = 0; i < data.files.length; i++) {
			const file = data.files[i];
			if (file) raw.push(file);
		}
	}
	const media = raw.filter((file) => isClipboardMediaFile(file));
	if (media.length === 0) return { files: [], suppressText: false };

	const files = media.map((file, index) => {
		const name = pastedFileName(file, index);
		if (name === file.name) return file;
		return new File([file], name, {
			type: file.type,
			lastModified: file.lastModified || Date.now(),
		});
	});
	const plain = (data.getData?.("text/plain") ?? "").trim();
	const suppressText = plain === "" || plainMatchesFileNames(plain, media);
	return { files, suppressText };
}
