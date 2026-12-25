// Detects image and video files created or updated in a bot's workspace during a bash call so chat can preview them inline.
// pi-durable dist/harness/define.d.ts:22 wraps execute; dist/harness/agent.js:237-245 composes wraps in install order.
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";
import { activeRunKey, RUNS_MOUNT } from "../sandbox/run-folders.ts";
import {
	isForcedAttachmentName,
	LIBRARY_MAX_FILE_BYTES,
	LIBRARY_MEDIA_MAX_BYTES,
	PLAYABLE_VIDEO_EXTENSIONS,
} from "../shared/media-limits.ts";
import { botForConversation } from "./bots.ts";
import { sniffFile } from "./file-sniff.ts";
import { openLibraryFile } from "./library.ts";

/** Maximum number of newly created or modified workspace media files attached to one bash tool result. */
export const WORKSPACE_MEDIA_MAX_FILES = 6;
/** Maximum directory entries lstat'd per snapshot walk so large workspaces never stall bash. */
export const WORKSPACE_MEDIA_MAX_SCANNED = 5_000;
/** Maximum directory nesting walked during a workspace media snapshot. */
export const WORKSPACE_MEDIA_MAX_DEPTH = 8;

const SNIFFABLE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"avif",
]);
const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set([
	"node_modules",
	"venv",
	"site-packages",
	"__pycache__",
	"vendor",
]);
const TOP_LEVEL_SKIPPED_DIRS: ReadonlySet<string> = new Set(["uploads", "generated", RUNS_MOUNT]);
const SAFE_ACTIVE_RUN_KEY_RE = /^[jr][1-9][0-9]{0,14}\/j[1-9][0-9]{0,14}$/u;

/** Physical roots inspected for one bot's bash media diff. */
export type WorkspaceMediaRoots = {
	workspace: string;
	runs: string;
	runStorage: string;
};

/** Snapshot stat fingerprint for one candidate workspace media file. */
export type WorkspaceMediaStat = {
	mtimeMs: number;
	size: number;
	ino: number;
};

/** Verified workspace image or video file attached to `bash` `details.workspaceMedia`. */
export type WorkspaceMediaFile = {
	path: string;
	name: string;
	size: number;
};

function fileExtension(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Whether a filename has a sniffable image or browser-playable video extension (never forced-attachment names). */
export function isCandidateWorkspaceMediaName(name: string): boolean {
	if (!name || name.startsWith(".") || isForcedAttachmentName(name)) return false;
	const ext = fileExtension(name);
	return SNIFFABLE_IMAGE_EXTENSIONS.has(ext) || PLAYABLE_VIDEO_EXTENSIONS.has(ext);
}

/** Snapshot candidate workspace image/video files before or after a bash tool call (bounded BFS; never follows symlinks). */
export async function snapshotWorkspaceMedia(
	roots: WorkspaceMediaRoots,
): Promise<Map<string, WorkspaceMediaStat>> {
	const found = new Map<string, WorkspaceMediaStat>();
	let scanned = 0;

	const walkRoot = async (rootDir: string, prefix: string, isWorkspaceRoot: boolean) => {
		let level: { dir: string; rel: string }[] = [{ dir: rootDir, rel: prefix }];
		for (let depth = 0; level.length > 0 && depth <= WORKSPACE_MEDIA_MAX_DEPTH; depth += 1) {
			const next: { dir: string; rel: string }[] = [];
			for (const { dir, rel } of level) {
				let names: string[];
				try {
					names = await readdir(dir);
				} catch {
					continue;
				}
				for (const name of names) {
					if (++scanned > WORKSPACE_MEDIA_MAX_SCANNED) return;
					if (name.startsWith(".") || SKIPPED_DIR_NAMES.has(name)) continue;
					if (isWorkspaceRoot && rel === "" && TOP_LEVEL_SKIPPED_DIRS.has(name)) continue;
					const full = path.join(dir, name);
					const relative = rel === "" ? name : `${rel}/${name}`;
					let info: Awaited<ReturnType<typeof lstat>>;
					try {
						info = await lstat(full);
					} catch {
						continue;
					}
					if (info.isDirectory()) {
						next.push({ dir: full, rel: relative });
					} else if (info.isFile() && isCandidateWorkspaceMediaName(name)) {
						found.set(relative, { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino });
					}
				}
			}
			level = next;
		}
	};

	await walkRoot(roots.workspace, "", true);
	const activeKey = activeRunKey(roots.runStorage);
	if (SAFE_ACTIVE_RUN_KEY_RE.test(activeKey) && scanned <= WORKSPACE_MEDIA_MAX_SCANNED) {
		await walkRoot(path.join(roots.runs, activeKey), `${RUNS_MOUNT}/${activeKey}`, false);
	}
	return found;
}

/** Diff two media snapshots and return up to `WORKSPACE_MEDIA_MAX_FILES` byte-sniffed images/videos newest-first. */
export async function diffWorkspaceMedia(
	before: ReadonlyMap<string, WorkspaceMediaStat>,
	after: ReadonlyMap<string, WorkspaceMediaStat>,
	roots: WorkspaceMediaRoots,
): Promise<WorkspaceMediaFile[]> {
	const changed: { rel: string; stat: WorkspaceMediaStat }[] = [];
	for (const [rel, stat] of after.entries()) {
		const prev = before.get(rel);
		if (
			!prev ||
			prev.mtimeMs !== stat.mtimeMs ||
			prev.size !== stat.size ||
			prev.ino !== stat.ino
		) {
			changed.push({ rel, stat });
		}
	}
	if (changed.length === 0) return [];
	changed.sort(
		(a, b) => b.stat.mtimeMs - a.stat.mtimeMs || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0),
	);

	const verified: WorkspaceMediaFile[] = [];
	for (const { rel } of changed) {
		if (verified.length >= WORKSPACE_MEDIA_MAX_FILES) break;
		const name = rel.slice(rel.lastIndexOf("/") + 1);
		if (!isCandidateWorkspaceMediaName(name)) continue;
		let handle: Awaited<ReturnType<typeof openLibraryFile>> | undefined;
		try {
			handle = await openLibraryFile({ workspace: roots.workspace, runs: roots.runs }, rel);
			if (handle.size <= 0) continue;
			const prefix = await handle.readPrefix(64 * 1024);
			const sniffed = sniffFile(prefix, { prefix: prefix.length < handle.size });
			const validImage = sniffed.kind === "image" && handle.size <= LIBRARY_MAX_FILE_BYTES;
			const validVideo = sniffed.kind === "video" && handle.size <= LIBRARY_MEDIA_MAX_BYTES;
			if (!validImage && !validVideo) continue;
			verified.push({ path: rel, name, size: handle.size });
		} catch {
			// Skip vanished, oversized, symlinked, or unreadable files silently.
		} finally {
			if (handle) await handle.close().catch(() => {});
		}
	}
	return verified;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Wrap `bash` to attach verified newly created/updated workspace images and videos in `details.workspaceMedia`.
 * Install before `createBotBashMutex()` so each diff runs inside the bot's exclusive bash window.
 */
export function createWorkspaceMediaExtension(options: {
	rootsFor: (slug: string) => WorkspaceMediaRoots;
}) {
	const bash: ToolRegistration = {
		name: "bash",
		description: "",
		parameters: {},
		execute: async () => ({ output: [] }),
	};
	return defineExtension({
		name: "pibot-workspace-media",
		wraps: [
			wrapTool(bash, (tool) => ({
				...tool,
				execute: async (args, api, context) => {
					const bot = await botForConversation(api, api.conversationId);
					const roots = bot ? options.rootsFor(bot.slug) : undefined;
					let before: Map<string, WorkspaceMediaStat> | undefined;
					if (roots) {
						try {
							before = await snapshotWorkspaceMedia(roots);
						} catch {
							before = undefined;
						}
					}
					const result = await tool.execute(args, api, context);
					if ("kind" in result || !roots || !before || result.isError) return result;
					try {
						const after = await snapshotWorkspaceMedia(roots);
						const media = await diffWorkspaceMedia(before, after, roots);
						if (media.length === 0) return result;
						const existingDetails = isRecord(result.details) ? result.details : {};
						return {
							...result,
							details: { ...existingDetails, workspaceMedia: media },
						};
					} catch {
						return result;
					}
				},
			})),
		],
	});
}
