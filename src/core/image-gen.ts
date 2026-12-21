// Image generation server tool (`generate_image`): generates or edits images via pi-ai image providers
// (openrouter/radius) or direct Google Gemini / OpenAI REST APIs, saves validated PNG/JPEG/WebP bytes symlink-safely
// to `<workspace>/<slug>/generated/`, and records auxiliary usage.
// API: pi-ai dist/models.d.ts:174,204 (`getAvailableOfType`, `generateImages`), dist/types.d.ts:470-486,
// dist/auth/types.d.ts:87-97; pi-durable dist/harness/types.d.ts:157-162 (`structuredOutputSchema`), dist/types.d.ts:797-802.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ImageApi, ImageContent, ImageModel, Models } from "@earendil-works/pi-ai";
import type {
	ConversationId,
	Cursor,
	Extension,
	Harness,
	ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
	AgentDoc,
	defineExtension,
	defineTool,
	hook,
	LiveDoc,
	ToolResultEntry,
	ToolTask,
	UserEntry,
} from "@earendil-works/pi-durable";
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { botForConversation } from "./bots.ts";
import { sanitizeErrorDetail } from "./failure-log.ts";
import { sniffFile } from "./file-sniff.ts";
import { JobMetaDoc } from "./job-store.ts";
import { checkRelativeBaggage, LibraryError, openVerifiedWorkspaceFd } from "./library.ts";
import { PermissionsDoc } from "./permissions-store.ts";
import { ROUTINE_ENTRY_KIND, RoutineRunDoc } from "./routine-store.ts";
import { ASK_ENTRY_KIND, ASK_NOTE_ENTRY_KIND, ASK_REPLY_ENTRY_KIND } from "./team.ts";
import type { Usage } from "./usage.ts";
import { USER_ENTRY_KIND } from "./user-input.ts";

/** Folder inside each bot workspace where generated images are stored. */
export const GENERATED_DIR = "generated";
/** Maximum saved image size (5 MiB, matches `LIBRARY_INLINE_MAX_BYTES` in src/web/library-api.ts:31). */
export const IMAGE_GEN_MAX_BYTES = 5 * 1024 * 1024;
/** Maximum reference image size read from the workspace (10 MiB). */
export const IMAGE_GEN_INPUT_MAX_BYTES = 10 * 1024 * 1024;
/** Maximum images requested in one tool call. */
export const IMAGE_GEN_MAX_COUNT = 4;
/** Maximum images created in one assistant run. */
export const IMAGE_GEN_MAX_PER_RUN = 4;
/** Maximum reference image paths accepted in one tool call. */
export const IMAGE_GEN_MAX_INPUTS = 4;
/** Default per-request HTTP timeout for direct image generation calls (90 seconds). */
export const IMAGE_GEN_TIMEOUT_MS = 90_000;
/** Default OpenRouter image model. */
export const DEFAULT_OPENROUTER_IMAGE_MODEL = "google/gemini-3.1-flash-image";
/** Default direct Google Gemini image model. */
export const DEFAULT_GOOGLE_IMAGE_MODEL = "gemini-3.1-flash-image";
/** Default direct OpenAI image model. */
export const DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-2.6-flare";
/** Strict workspace-relative pattern for generated image files shown inline in chat. */
export const GENERATED_IMAGE_PATH_RE =
	/^generated\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.(png|jpe?g|webp)$/i;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_JSON_RESPONSE_BYTES = Math.ceil((IMAGE_GEN_MAX_BYTES * 4) / 3) * 2 + 256 * 1024;

const GOOGLE_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DIRECT_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NAME_TRIES = 5;
const ASPECT_RATIOS = [
	"1:1",
	"2:3",
	"3:2",
	"3:4",
	"4:3",
	"4:5",
	"5:4",
	"9:16",
	"16:9",
	"21:9",
] as const;
type AspectRatio = (typeof ASPECT_RATIOS)[number];
const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const HELPER_ENTRY_KINDS = new Set([
	ASK_ENTRY_KIND,
	ASK_REPLY_ENTRY_KIND,
	ASK_NOTE_ENTRY_KIND,
	ROUTINE_ENTRY_KIND,
	"pibot.job-wake",
]);

/** Saved generated image metadata returned in `details`, `structuredOutput`, and web DTOs. */
export type GeneratedImage = { path: string; name: string; size: number };

/** Injectable options for `createImageGen` (tests pass fake `fetch`, `timeoutMs`, `rand`, `afterOpen`). */
export type ImageGenOptions = {
	models: Models;
	usage: Usage;
	workspaceFor: (slug: string) => string;
	now?: () => number;
	fetch?: typeof globalThis.fetch;
	timeoutMs?: number;
	rand?: () => string;
	afterOpen?: (fullPath: string) => Promise<void> | void;
};

/** Image generation extension handle attached to an open harness. */
export type ImageGen = {
	extension: Extension;
	attach(harness: Harness): void;
	refreshAvailability(): Promise<boolean>;
	isAvailableCached(): boolean;
};

type ImageTarget =
	| { kind: "pi"; model: ImageModel<ImageApi> }
	| { kind: "google"; provider: "google"; modelId: string }
	| { kind: "openai"; provider: "openai"; modelId: string };

type AvailableProviders = {
	piModels: ImageModel<ImageApi>[];
	googleApiKey: boolean;
	openaiApiKey: boolean;
};

type ProviderImage = {
	data: string;
	mimeType?: string;
};

type ProviderCallResult =
	| {
			ok: true;
			images: ProviderImage[];
			inputTokens?: number;
			outputTokens?: number;
			cost?: number;
	  }
	| {
			ok: false;
			error: string;
			inputTokens?: number;
			outputTokens?: number;
			cost?: number;
	  };

type InputImage = {
	path: string;
	bytes: Buffer;
	mimeType: "image/png" | "image/jpeg" | "image/webp";
};

/** Create the `generate_image` tool extension, availability cache, and defense-in-depth hooks. */
export function createImageGen(options: ImageGenOptions): ImageGen {
	const now = options.now ?? Date.now;
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? IMAGE_GEN_TIMEOUT_MS;
	const rand = options.rand ?? (() => randomBytes(2).toString("hex"));
	let harness: Harness | undefined;
	let availableCached = false;
	type CallReservation = { runFirst: number; count: number };
	const reservationsByConv = new Map<number, Map<number, CallReservation>>();
	const reserveLocks = new Map<number, Promise<void>>();

	const countRunImagesAndPrune = async (
		open: Harness,
		convId: ConversationId,
		context: Context,
	): Promise<{ runFirst: number | undefined; persisted: number; reserved: number }> => {
		const live = await open.snapshot(LiveDoc, convId, context);
		const first = live?.run?.first;
		const key = Number(convId);
		if (first === undefined) {
			reservationsByConv.delete(key);
			return { runFirst: undefined, persisted: 0, reserved: 0 };
		}
		const runFirst = Number(first);
		let persisted = 0;
		const committedTaskIds = new Set<number>();
		let cursor: Cursor | undefined;
		do {
			const page = await open.commit(
				(tx) => tx.scanEntries({ conversationId: convId, minEntryId: first }, 100, cursor),
				context,
			);
			for (const entry of page.items) {
				if (!ToolResultEntry.is(entry)) continue;
				const message = entry.model?.[0];
				if (message?.role !== "toolResult" || message.toolName !== "generate_image") continue;
				if (entry.byTaskId !== undefined) committedTaskIds.add(Number(entry.byTaskId));
				if (message.isError) continue;
				const images = (message.details as { generatedImages?: unknown } | undefined)
					?.generatedImages;
				if (Array.isArray(images)) persisted += images.length;
			}
			cursor = page.next;
		} while (cursor !== undefined);
		const map = reservationsByConv.get(key);
		let reserved = 0;
		if (map) {
			for (const [taskKey, entry] of map) {
				if (entry.runFirst !== runFirst || committedTaskIds.has(taskKey)) {
					map.delete(taskKey);
				} else {
					reserved += entry.count;
				}
			}
			if (map.size === 0) reservationsByConv.delete(key);
		}
		return { runFirst, persisted, reserved };
	};

	const inspectAvailability = async (): Promise<AvailableProviders> => {
		const [piRaw, googleAuth, openaiAuth] = await Promise.all([
			options.models.getAvailableOfType("image").catch(() => []),
			options.models.checkAuth("google").catch(() => undefined),
			options.models.checkAuth("openai").catch(() => undefined),
		]);
		return {
			piModels: piRaw.filter((model) => !model.id.endsWith(":batch")),
			googleApiKey: googleAuth?.type === "api_key",
			// ChatGPT OAuth tokens cannot call /v1/images/generations or /v1/images/edits.
			openaiApiKey: openaiAuth?.type === "api_key",
		};
	};

	const refreshAvailability = async (): Promise<boolean> => {
		const state = await inspectAvailability();
		availableCached = state.piModels.length > 0 || state.googleApiKey || state.openaiApiKey;
		return availableCached;
	};

	const reserveImages = async (
		convId: ConversationId,
		taskId: number,
		requested: number,
		context: Context,
	): Promise<{ ok: true; settle: (savedCount: number) => void } | { ok: false; error: string }> => {
		if (!harness) return { ok: false, error: "Image generation is not ready yet." };
		const open = harness;
		const key = Number(convId);
		const prev = reserveLocks.get(key) ?? Promise.resolve();
		let releaseLock: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		const tail = prev.then(() => gate);
		reserveLocks.set(key, tail);
		await prev;
		try {
			const { runFirst, persisted, reserved } = await countRunImagesAndPrune(open, convId, context);
			if (runFirst === undefined) {
				return { ok: false, error: "Image generation requires an active turn." };
			}
			if (persisted + reserved + requested > IMAGE_GEN_MAX_PER_RUN) {
				return {
					ok: false,
					error: `Image limit reached: at most ${IMAGE_GEN_MAX_PER_RUN} generated images per turn (${persisted} created, ${reserved} in progress).`,
				};
			}
			// Keep reservations keyed by taskId (unique per invocation even if a provider reuses toolCallId across rounds)
			// until pi-durable commits ToolResultEntry with matching byTaskId.
			let map = reservationsByConv.get(key);
			if (!map) {
				map = new Map();
				reservationsByConv.set(key, map);
			}
			map.set(taskId, { runFirst, count: requested });
			let settled = false;
			return {
				ok: true,
				settle: (savedCount: number) => {
					if (settled) return;
					settled = true;
					const current = reservationsByConv.get(key);
					if (!current) return;
					if (savedCount > 0) {
						current.set(taskId, { runFirst, count: savedCount });
					} else {
						current.delete(taskId);
						if (current.size === 0) reservationsByConv.delete(key);
					}
				},
			};
		} finally {
			releaseLock();
			if (reserveLocks.get(key) === tail) reserveLocks.delete(key);
		}
	};

	const checkAllowed = async (
		conversationId: ConversationId,
		context: Context,
	): Promise<{ ok: true; slug: string } | { ok: false; block: string }> => {
		if (!harness) return { ok: false, block: "Image generation is not ready yet." };
		const meta = await harness.snapshot(JobMetaDoc, conversationId, context);
		if (meta?.jobId) {
			return { ok: false, block: "Image generation is only available in the bot's 1:1 chat." };
		}
		const bot = await botForConversation(harness, conversationId);
		if (!bot || bot.conversationId !== conversationId) {
			return { ok: false, block: "Image generation is only available in the bot's 1:1 chat." };
		}
		const permissions = await harness.snapshot(PermissionsDoc, context);
		if ((permissions?.computer ?? "allow") === "never" || bot.computer === "never") {
			return { ok: false, block: "Image generation is disabled while Computer access is Never." };
		}
		const { hasUser, hasHelper, inRoutine } = await harness.commit(async (tx) => {
			const runDoc = await tx.doc(RoutineRunDoc, conversationId);
			const live = await tx.doc(LiveDoc, conversationId);
			const kinds: string[] = [];
			let matchedRoutine = false;
			if (live.run?.first !== undefined) {
				const firstEntry = await tx.entry(live.run.first);
				if (firstEntry) kinds.push(firstEntry.kind);
			}
			for (const id of live.run?.inputs ?? []) {
				if (runDoc.submissions.includes(Number(id))) matchedRoutine = true;
				const submission = await tx.submission(id);
				const entry =
					submission?.type === "input" && submission.entry !== undefined
						? await tx.entry(submission.entry)
						: undefined;
				if (entry) kinds.push(entry.kind);
			}
			return {
				inRoutine: matchedRoutine,
				hasUser: kinds.some((kind) => kind === USER_ENTRY_KIND || kind === UserEntry.kind),
				hasHelper: kinds.some((kind) => HELPER_ENTRY_KINDS.has(kind)),
			};
		}, context);
		if (inRoutine || !hasUser || hasHelper) {
			return {
				ok: false,
				block: "Image generation is only allowed directly in response to the owner's message.",
			};
		}
		return { ok: true, slug: bot.slug };
	};

	const generateImageTool = defineTool({
		name: "generate_image",
		description:
			"Generate or edit images using a connected image provider (OpenRouter, Google Gemini API key, OpenAI API key, or Radius) and save them to generated/ in the bot workspace. Available only in 1:1 owner chat when Computer is not Never; at most 4 images per turn.",
		parameters: obj({
			prompt: str({ description: "Detailed visual description or editing instruction." }),
			aspect_ratio: opt(oneOf(ASPECT_RATIOS, { description: "Optional output aspect ratio." })),
			count: opt(num({ description: "Number of images to generate (integer 1 to 4, default 1)." })),
			input_paths: opt(
				arr(str(), {
					description: "Optional workspace-relative PNG/JPEG/WebP reference image paths (max 4).",
				}),
			),
			model: opt(
				str({
					description:
						"Optional image model override (e.g. google/gemini-3.1-flash-image, openai/gpt-image-2.6-flare, openrouter/..., radius/...).",
				}),
			),
		}),
		structuredOutputSchema: obj({
			provider: str(),
			model: str(),
			images: arr(
				obj({
					path: str(),
					name: str(),
					size: num(),
				}),
			),
		}),
		replay: "unsafe",
		execute: async (args, api, context): Promise<ToolExecutionResult> => {
			if (!harness) return errorResult("Image generation is not ready yet.");
			const prompt = args.prompt.trim();
			if (!prompt) return errorResult("prompt must be a non-empty string.");
			const count = args.count === undefined ? 1 : args.count;
			if (!Number.isInteger(count) || count < 1 || count > IMAGE_GEN_MAX_COUNT) {
				return errorResult(`count must be an integer between 1 and ${IMAGE_GEN_MAX_COUNT}.`);
			}
			const rawInputs = args.input_paths ?? [];
			if (rawInputs.length > IMAGE_GEN_MAX_INPUTS) {
				return errorResult(`input_paths accepts at most ${IMAGE_GEN_MAX_INPUTS} reference images.`);
			}

			const allowed = await checkAllowed(api.conversationId, context);
			if (!allowed.ok) return errorResult(allowed.block);

			const reservation = await reserveImages(
				api.conversationId,
				Number(api.taskId),
				count,
				context,
			);
			if (!reservation.ok) return errorResult(reservation.error);

			const saved: GeneratedImage[] = [];
			try {
				const availability = await inspectAvailability();
				availableCached =
					availability.piModels.length > 0 ||
					availability.googleApiKey ||
					availability.openaiApiKey;
				const botAgent = await harness.snapshot(AgentDoc, api.conversationId, context);
				const resolved = resolveImageTarget(availability, args.model, botAgent?.model?.provider);
				if (!resolved.ok) return errorResult(resolved.error);
				const target = resolved.target;
				const targetProvider = target.kind === "pi" ? target.model.provider : target.provider;
				const targetModelId = target.kind === "pi" ? target.model.id : target.modelId;

				const workspace = options.workspaceFor(allowed.slug);
				const inputImages: InputImage[] = [];
				for (const rawPath of rawInputs) {
					const loaded = await readWorkspaceInputImage(workspace, rawPath);
					if (!loaded.ok) return errorResult(loaded.error);
					inputImages.push(loaded.image);
				}

				let stopError: string | undefined;
				while (saved.length < count) {
					try {
						if (context.abortSignal?.aborted) {
							stopError = "Image generation was cancelled.";
							break;
						}
						if (await options.usage.blocksProvider(targetProvider, api.conversationId)) {
							await options.usage.noteLimit(api.conversationId, targetProvider).catch(() => {});
							stopError = `Spend limit reached for ${targetProvider}; image generation was stopped.`;
							break;
						}
						const callResult = await invokeImageProvider({
							target,
							prompt,
							aspectRatio: args.aspect_ratio,
							inputImages,
							models: options.models,
							fetchImpl,
							timeoutMs,
							signal: context.abortSignal,
						});
						const hasUsage =
							callResult.ok ||
							(callResult.inputTokens ?? 0) > 0 ||
							(callResult.outputTokens ?? 0) > 0 ||
							(callResult.cost ?? 0) > 0;
						if (hasUsage) {
							await options.usage
								.recordImage({
									conversationId: api.conversationId,
									provider: targetProvider,
									model: targetModelId,
									input: callResult.inputTokens,
									output: callResult.outputTokens,
									cost: callResult.cost,
								})
								.catch(() => {});
						}
						if (!callResult.ok) {
							stopError = callResult.error;
							break;
						}
						if (callResult.images.length === 0) {
							stopError = "The image provider returned no images.";
							break;
						}
						for (const image of callResult.images) {
							if (saved.length >= count) break;
							const written = await saveGeneratedImage(workspace, image.data, saved.length + 1, {
								now,
								rand,
								afterOpen: options.afterOpen,
							});
							if (!written.ok) {
								stopError = written.error;
								break;
							}
							saved.push(written.image);
						}
						if (stopError) break;
					} catch (error) {
						stopError = redactSecrets(
							error instanceof Error ? error.message : String(error),
							undefined,
						);
						break;
					}
				}

				if (saved.length === 0) {
					return errorResult(stopError ?? "Could not generate an image.");
				}
				const lines = saved.map((img) => `- ${img.path} (${img.size} bytes)`);
				const note = stopError ? `\nNote: stopped early — ${stopError}` : "";
				const summary = `Generated ${saved.length} ${saved.length === 1 ? "image" : "images"} with ${targetProvider}/${targetModelId}:\n${lines.join("\n")}${note}`;
				return {
					output: [{ type: "text", text: summary }],
					details: { generatedImages: saved },
					structuredOutput: {
						provider: targetProvider,
						model: targetModelId,
						images: saved,
					},
				};
			} finally {
				reservation.settle(saved.length);
			}
		},
	});

	const guard = hook(ToolTask, {
		beforeTool: async (call, api, context) => {
			if (call.name !== "generate_image") return undefined;
			const allowed = await checkAllowed(api.conversationId, context);
			if (!allowed.ok) return { block: allowed.block };
			if (!harness) return { block: "Image generation is not ready yet." };
			const rawCount = call.arguments.count;
			const requested =
				rawCount === undefined
					? 1
					: typeof rawCount === "number" &&
							Number.isInteger(rawCount) &&
							rawCount >= 1 &&
							rawCount <= IMAGE_GEN_MAX_COUNT
						? rawCount
						: undefined;
			if (requested === undefined) return undefined; // Let execute report validation error.
			const { persisted, reserved } = await countRunImagesAndPrune(
				harness,
				api.conversationId,
				context,
			);
			if (persisted + reserved + requested > IMAGE_GEN_MAX_PER_RUN) {
				return {
					block: `Image limit reached: at most ${IMAGE_GEN_MAX_PER_RUN} generated images per turn (${persisted} created, ${reserved} in progress).`,
				};
			}
			return undefined;
		},
	});

	return {
		extension: defineExtension({
			name: "image-gen",
			tools: [generateImageTool],
			hooks: [guard],
		}),
		attach(open) {
			harness = open;
		},
		refreshAvailability,
		isAvailableCached: () => availableCached,
	};
}

function errorResult(message: string): ToolExecutionResult {
	return {
		isError: true,
		output: [{ type: "text", text: message }],
	};
}

function pickPreferredPiModel(
	models: readonly ImageModel<ImageApi>[],
	provider: string,
	preferredIds: readonly string[],
): ImageModel<ImageApi> | undefined {
	const matching = models.filter((model) => model.provider === provider);
	for (const id of preferredIds) {
		const hit = matching.find((model) => model.id === id);
		if (hit) return hit;
	}
	return matching[0];
}

function resolveImageTarget(
	availability: AvailableProviders,
	rawModel: string | undefined,
	botProvider: string | undefined,
): { ok: true; target: ImageTarget } | { ok: false; error: string } {
	const trimmed = rawModel?.trim();
	if (rawModel !== undefined && !trimmed) {
		return { ok: false, error: "model must be a non-empty string when provided." };
	}
	if (trimmed) {
		if (trimmed.startsWith("google/")) {
			const suffix = trimmed.slice("google/".length);
			if (availability.googleApiKey && DIRECT_MODEL_ID_RE.test(suffix)) {
				return { ok: true, target: { kind: "google", provider: "google", modelId: suffix } };
			}
			const piHit = availability.piModels.find((model) => model.id === trimmed);
			if (piHit) return { ok: true, target: { kind: "pi", model: piHit } };
			return {
				ok: false,
				error: `Image model "${trimmed}" is not available. Connect a Google API key or OpenRouter in Settings › AI accounts.`,
			};
		}
		if (trimmed.startsWith("openai/")) {
			const suffix = trimmed.slice("openai/".length);
			if (availability.openaiApiKey && DIRECT_MODEL_ID_RE.test(suffix)) {
				return { ok: true, target: { kind: "openai", provider: "openai", modelId: suffix } };
			}
			const piHit = availability.piModels.find((model) => model.id === trimmed);
			if (piHit) return { ok: true, target: { kind: "pi", model: piHit } };
			return {
				ok: false,
				error: `Image model "${trimmed}" is not available. Connect an OpenAI API key or OpenRouter in Settings › AI accounts.`,
			};
		}
		const slash = trimmed.indexOf("/");
		if (slash > 0) {
			const provider = trimmed.slice(0, slash);
			const modelId = trimmed.slice(slash + 1);
			const hit = availability.piModels.find(
				(model) => model.provider === provider && model.id === modelId,
			);
			if (hit) return { ok: true, target: { kind: "pi", model: hit } };
			return {
				ok: false,
				error: `Image model "${trimmed}" is not available. Connect its provider in Settings › AI accounts.`,
			};
		}
		if (!DIRECT_MODEL_ID_RE.test(trimmed)) {
			return { ok: false, error: `Invalid image model identifier "${trimmed}".` };
		}
		const matches = availability.piModels.filter((model) => model.id === trimmed);
		if (matches.length === 1 && matches[0]) {
			return { ok: true, target: { kind: "pi", model: matches[0] } };
		}
		if (matches.length > 1) {
			const choices = matches.map((m) => `${m.provider}/${m.id}`).join(", ");
			return {
				ok: false,
				error: `Image model "${trimmed}" matches multiple providers (${choices}). Specify provider/modelId.`,
			};
		}
		if (trimmed.startsWith("gemini-") && availability.googleApiKey) {
			return { ok: true, target: { kind: "google", provider: "google", modelId: trimmed } };
		}
		if (trimmed.startsWith("gpt-image-") && availability.openaiApiKey) {
			return { ok: true, target: { kind: "openai", provider: "openai", modelId: trimmed } };
		}
		return {
			ok: false,
			error: `Image model "${trimmed}" is not available. Connect an image provider in Settings › AI accounts.`,
		};
	}

	const preferredForProvider = (provider: string): ImageTarget | undefined => {
		if (provider === "openrouter") {
			const model = pickPreferredPiModel(availability.piModels, "openrouter", [
				DEFAULT_OPENROUTER_IMAGE_MODEL,
			]);
			return model ? { kind: "pi", model } : undefined;
		}
		if (provider === "google" && availability.googleApiKey) {
			return {
				kind: "google",
				provider: "google",
				modelId: DEFAULT_GOOGLE_IMAGE_MODEL,
			};
		}
		if (provider === "openai" && availability.openaiApiKey) {
			return {
				kind: "openai",
				provider: "openai",
				modelId: DEFAULT_OPENAI_IMAGE_MODEL,
			};
		}
		if (provider === "radius") {
			const model = pickPreferredPiModel(availability.piModels, "radius", [
				DEFAULT_GOOGLE_IMAGE_MODEL,
				"flux-3-1-image",
			]);
			return model ? { kind: "pi", model } : undefined;
		}
		const other = pickPreferredPiModel(availability.piModels, provider, []);
		return other ? { kind: "pi", model: other } : undefined;
	};

	if (botProvider) {
		const own = preferredForProvider(botProvider);
		if (own) return { ok: true, target: own };
	}
	for (const candidate of ["openrouter", "google", "openai", "radius"]) {
		const pick = preferredForProvider(candidate);
		if (pick) return { ok: true, target: pick };
	}
	const fallback = availability.piModels[0];
	if (fallback) return { ok: true, target: { kind: "pi", model: fallback } };
	return {
		ok: false,
		error:
			"No image provider is connected. Connect OpenRouter, a Google API key, an OpenAI API key, or Radius in Settings › AI accounts.",
	};
}

function redactSecrets(detail: string, secret: string | undefined): string {
	const stripped = secret ? detail.split(secret).join("[redacted]") : detail;
	return sanitizeErrorDetail(stripped) || "request failed";
}

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function openAiSizeForAspectRatio(aspectRatio: AspectRatio | undefined): string {
	if (!aspectRatio) return "auto";
	if (aspectRatio === "1:1") return "1024x1024";
	if (
		aspectRatio === "3:2" ||
		aspectRatio === "4:3" ||
		aspectRatio === "5:4" ||
		aspectRatio === "16:9" ||
		aspectRatio === "21:9"
	) {
		return "1536x1024";
	}
	return "1024x1536";
}

async function invokeImageProvider(args: {
	target: ImageTarget;
	prompt: string;
	aspectRatio?: AspectRatio;
	inputImages: readonly InputImage[];
	models: Models;
	fetchImpl: typeof globalThis.fetch;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<ProviderCallResult> {
	const signal = combineSignals(args.signal, args.timeoutMs);
	if (args.target.kind === "pi") {
		const input = [
			...args.inputImages.map((image) => ({
				type: "image" as const,
				mimeType: image.mimeType,
				data: image.bytes.toString("base64"),
			})),
			{ type: "text" as const, text: args.prompt },
		];
		const res = await args.models.generateImages(
			args.target.model,
			{ input },
			{
				...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
				signal,
				maxRetries: 0,
			},
		);
		const usage = res.usage;
		if (res.stopReason !== "stop") {
			return {
				ok: false,
				error: redactSecrets(
					res.errorMessage ?? `Image generation failed (${res.stopReason}).`,
					undefined,
				),
				inputTokens: usage?.input,
				outputTokens: usage?.output,
				cost: usage?.cost?.total,
			};
		}
		const images: ProviderImage[] = res.output
			.filter(
				(part): part is ImageContent => part.type === "image" && typeof part.data === "string",
			)
			.map((part) => ({ data: part.data, mimeType: part.mimeType }));
		return {
			ok: true,
			images,
			inputTokens: usage?.input,
			outputTokens: usage?.output,
			cost: usage?.cost?.total,
		};
	}

	if (args.target.kind === "google") {
		return callGoogleImage({
			modelId: args.target.modelId,
			prompt: args.prompt,
			aspectRatio: args.aspectRatio,
			inputImages: args.inputImages,
			models: args.models,
			fetchImpl: args.fetchImpl,
			signal,
		});
	}

	return callOpenAiImage({
		modelId: args.target.modelId,
		prompt: args.prompt,
		aspectRatio: args.aspectRatio,
		inputImages: args.inputImages,
		models: args.models,
		fetchImpl: args.fetchImpl,
		signal,
	});
}

async function readBoundedText(
	response: Response,
	maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
	const declared = response.headers.get("content-length");
	if (declared) {
		const length = Number(declared);
		if (Number.isFinite(length) && length > maxBytes) {
			await response.body?.cancel().catch(() => undefined);
			return { ok: false, error: `response exceeded ${maxBytes} bytes` };
		}
	}
	if (!response.body) return { ok: true, text: "" };
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				return { ok: false, error: `response exceeded ${maxBytes} bytes` };
			}
			chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
		}
	} finally {
		reader.releaseLock();
	}
	return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

async function readErrorBody(response: Response, secret: string): Promise<string> {
	const bounded = await readBoundedText(response, MAX_ERROR_BODY_BYTES).catch(() => ({
		ok: true as const,
		text: "",
	}));
	const raw = bounded.ok ? bounded.text : bounded.error;
	if (!raw) return `HTTP ${response.status}`;
	try {
		const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string };
		const message =
			typeof parsed.error === "string"
				? parsed.error
				: typeof parsed.error?.message === "string"
					? parsed.error.message
					: raw;
		return `HTTP ${response.status}: ${redactSecrets(message, secret)}`;
	} catch {
		return `HTTP ${response.status}: ${redactSecrets(raw, secret)}`;
	}
}

async function callGoogleImage(args: {
	modelId: string;
	prompt: string;
	aspectRatio?: AspectRatio;
	inputImages: readonly InputImage[];
	models: Models;
	fetchImpl: typeof globalThis.fetch;
	signal: AbortSignal;
}): Promise<ProviderCallResult> {
	const check = await args.models.checkAuth("google").catch(() => undefined);
	if (check?.type !== "api_key") {
		return {
			ok: false,
			error: "Google API key is not available. Reconnect it in Settings › AI accounts.",
		};
	}
	const auth = await args.models.getAuth("google").catch(() => undefined);
	const apiKey = auth?.source === "OAuth" ? undefined : auth?.auth.apiKey;
	if (!apiKey) {
		return {
			ok: false,
			error: "Google API key is not available. Reconnect it in Settings › AI accounts.",
		};
	}
	const baseUrl = (
		auth?.auth.baseUrl ??
		args.models.getProvider("google")?.baseUrl ??
		GOOGLE_DEFAULT_BASE_URL
	).replace(/\/+$/u, "");
	const url = `${baseUrl}/models/${encodeURIComponent(args.modelId)}:generateContent`;
	const parts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> =
		args.inputImages.map((image) => ({
			inlineData: { mimeType: image.mimeType, data: image.bytes.toString("base64") },
		}));
	parts.push({ text: args.prompt });

	let response: Response;
	try {
		response = await args.fetchImpl(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-goog-api-key": apiKey,
			},
			body: JSON.stringify({
				contents: [{ role: "user", parts }],
				generationConfig: {
					responseModalities: ["TEXT", "IMAGE"],
					...(args.aspectRatio ? { imageConfig: { aspectRatio: args.aspectRatio } } : {}),
				},
			}),
			signal: args.signal,
		});
	} catch (error) {
		return {
			ok: false,
			error: `Google image request failed: ${redactSecrets(error instanceof Error ? error.message : String(error), apiKey)}`,
		};
	}
	if (!response.ok) {
		return {
			ok: false,
			error: `Google image request failed (${await readErrorBody(response, apiKey)}).`,
		};
	}

	let body: {
		promptFeedback?: { blockReason?: unknown };
		candidates?: Array<{
			finishReason?: unknown;
			content?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> };
		}>;
		usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown };
	};
	const jsonText = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES).catch(() => ({
		ok: false as const,
		error: "Google response could not be read.",
	}));
	if (!jsonText.ok) {
		return { ok: false, error: `Google image request failed (${jsonText.error}).` };
	}
	try {
		body = JSON.parse(jsonText.text) as typeof body;
	} catch {
		return { ok: false, error: "Google returned invalid JSON." };
	}
	const inputTokens =
		typeof body.usageMetadata?.promptTokenCount === "number"
			? body.usageMetadata.promptTokenCount
			: undefined;
	const outputTokens =
		typeof body.usageMetadata?.candidatesTokenCount === "number"
			? body.usageMetadata.candidatesTokenCount
			: undefined;
	if (typeof body.promptFeedback?.blockReason === "string" && body.promptFeedback.blockReason) {
		return {
			ok: false,
			error: `Google blocked the image prompt (${redactSecrets(body.promptFeedback.blockReason, apiKey)}).`,
			inputTokens,
			outputTokens,
		};
	}
	const candidate = body.candidates?.[0];
	if (!candidate) {
		return { ok: false, error: "Google returned no image candidates.", inputTokens, outputTokens };
	}
	if (
		typeof candidate.finishReason === "string" &&
		candidate.finishReason !== "" &&
		candidate.finishReason !== "STOP"
	) {
		return {
			ok: false,
			error: `Google stopped image generation (${redactSecrets(candidate.finishReason, apiKey)}).`,
			inputTokens,
			outputTokens,
		};
	}
	const images: ProviderImage[] = [];
	for (const part of candidate.content?.parts ?? []) {
		if (typeof part.inlineData?.data === "string" && part.inlineData.data.length > 0) {
			images.push({
				data: part.inlineData.data,
				...(typeof part.inlineData.mimeType === "string"
					? { mimeType: part.inlineData.mimeType }
					: {}),
			});
		}
	}
	if (images.length === 0) {
		return { ok: false, error: "Google returned no image data.", inputTokens, outputTokens };
	}
	return { ok: true, images, inputTokens, outputTokens };
}

async function callOpenAiImage(args: {
	modelId: string;
	prompt: string;
	aspectRatio?: AspectRatio;
	inputImages: readonly InputImage[];
	models: Models;
	fetchImpl: typeof globalThis.fetch;
	signal: AbortSignal;
}): Promise<ProviderCallResult> {
	const check = await args.models.checkAuth("openai").catch(() => undefined);
	if (check?.type !== "api_key") {
		return {
			ok: false,
			error: "OpenAI API key is not available. Reconnect it in Settings › AI accounts.",
		};
	}
	const auth = await args.models.getAuth("openai").catch(() => undefined);
	const apiKey = auth?.source === "OAuth" ? undefined : auth?.auth.apiKey;
	if (!apiKey) {
		return {
			ok: false,
			error: "OpenAI API key is not available. Reconnect it in Settings › AI accounts.",
		};
	}
	const baseUrl = (
		auth?.auth.baseUrl ??
		args.models.getProvider("openai")?.baseUrl ??
		OPENAI_DEFAULT_BASE_URL
	).replace(/\/+$/u, "");
	const size = openAiSizeForAspectRatio(args.aspectRatio);
	let response: Response;
	try {
		if (args.inputImages.length === 0) {
			response = await args.fetchImpl(`${baseUrl}/images/generations`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: args.modelId,
					prompt: args.prompt,
					// Request one image per call so abort/spend-limit checks and response size stay bounded per image.
					n: 1,
					output_format: "png",
					size,
				}),
				signal: args.signal,
			});
		} else {
			const form = new FormData();
			form.set("model", args.modelId);
			form.set("prompt", args.prompt);
			// Request one image per call so abort/spend-limit checks and response size stay bounded per image.
			form.set("n", "1");
			form.set("output_format", "png");
			form.set("size", size);
			const fieldName = args.inputImages.length === 1 ? "image" : "image[]";
			for (const image of args.inputImages) {
				const bytes = new Uint8Array(image.bytes.byteLength);
				bytes.set(image.bytes);
				form.append(
					fieldName,
					new Blob([bytes], { type: image.mimeType }),
					path.basename(image.path),
				);
			}
			response = await args.fetchImpl(`${baseUrl}/images/edits`, {
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
				body: form,
				signal: args.signal,
			});
		}
	} catch (error) {
		return {
			ok: false,
			error: `OpenAI image request failed: ${redactSecrets(error instanceof Error ? error.message : String(error), apiKey)}`,
		};
	}
	if (!response.ok) {
		return {
			ok: false,
			error: `OpenAI image request failed (${await readErrorBody(response, apiKey)}).`,
		};
	}

	let body: {
		data?: Array<{ b64_json?: unknown }>;
		usage?: { input_tokens?: unknown; output_tokens?: unknown };
	};
	const jsonText = await readBoundedText(response, MAX_JSON_RESPONSE_BYTES).catch(() => ({
		ok: false as const,
		error: "OpenAI response could not be read.",
	}));
	if (!jsonText.ok) {
		return { ok: false, error: `OpenAI image request failed (${jsonText.error}).` };
	}
	try {
		body = JSON.parse(jsonText.text) as typeof body;
	} catch {
		return { ok: false, error: "OpenAI returned invalid JSON." };
	}
	const inputTokens =
		typeof body.usage?.input_tokens === "number" ? body.usage.input_tokens : undefined;
	const outputTokens =
		typeof body.usage?.output_tokens === "number" ? body.usage.output_tokens : undefined;
	const images: ProviderImage[] = [];
	for (const item of body.data ?? []) {
		if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
			images.push({ data: item.b64_json, mimeType: "image/png" });
		}
	}
	if (images.length === 0) {
		return { ok: false, error: "OpenAI returned no image data.", inputTokens, outputTokens };
	}
	return { ok: true, images, inputTokens, outputTokens };
}

const insideOf = (root: string, child: string) => child.startsWith(root + path.sep);

async function readWorkspaceInputImage(
	workspace: string,
	rawPath: string,
): Promise<{ ok: true; image: InputImage } | { ok: false; error: string }> {
	try {
		checkRelativeBaggage(rawPath);
	} catch (error) {
		return {
			ok: false,
			error: `Invalid input image path "${rawPath}": ${error instanceof Error ? error.message : String(error)}.`,
		};
	}
	const segments = rawPath.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment.startsWith("."))) {
		return { ok: false, error: `Invalid input image path "${rawPath}".` };
	}
	const realRoot = await realpath(path.resolve(workspace)).catch(() => undefined);
	if (!realRoot) {
		return { ok: false, error: `Input image "${rawPath}" was not found in the workspace.` };
	}
	let handle: Awaited<ReturnType<typeof open>>;
	let size: number;
	try {
		const verified = await openVerifiedWorkspaceFd(
			realRoot,
			segments,
			IMAGE_GEN_INPUT_MAX_BYTES,
			() =>
				new LibraryError(
					"not-found",
					`Input image "${rawPath}" is not a readable file in the workspace.`,
				),
			`Input image "${rawPath}" must be a non-empty file up to ${IMAGE_GEN_INPUT_MAX_BYTES} bytes.`,
		);
		handle = verified.handle;
		size = verified.opened.size;
	} catch (error) {
		return {
			ok: false,
			error:
				error instanceof LibraryError
					? error.message
					: `Input image "${rawPath}" could not be opened safely.`,
		};
	}
	try {
		if (size <= 0) {
			return {
				ok: false,
				error: `Input image "${rawPath}" must be a non-empty file up to ${IMAGE_GEN_INPUT_MAX_BYTES} bytes.`,
			};
		}
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		const bytes = offset === buffer.length ? buffer : buffer.subarray(0, offset);
		const sniffed = sniffFile(bytes);
		if (sniffed.kind !== "image" || !ALLOWED_IMAGE_MIME.has(sniffed.type)) {
			return { ok: false, error: `Input image "${rawPath}" must be a PNG, JPEG, or WebP image.` };
		}
		return {
			ok: true,
			image: {
				path: rawPath,
				bytes,
				mimeType: sniffed.type as "image/png" | "image/jpeg" | "image/webp",
			},
		};
	} finally {
		await handle.close().catch(() => undefined);
	}
}

function utcStamp(ms: number): string {
	return new Date(ms)
		.toISOString()
		.replace(/\.\d+Z$/, "")
		.replace(/[-:]/g, "")
		.replace("T", "-");
}

function extForMime(mime: string): "png" | "jpg" | "webp" | undefined {
	if (mime === "image/png") return "png";
	if (mime === "image/jpeg") return "jpg";
	if (mime === "image/webp") return "webp";
	return undefined;
}

function decodeBase64Image(
	raw: string,
): { ok: true; bytes: Buffer } | { ok: false; error: string } {
	const cleaned = raw.trim();
	if (!cleaned) return { ok: false, error: "Provider returned unreadable image data." };
	const dataUrl = /^data:[^;,]+;base64,(.+)$/is.exec(cleaned);
	const rawPayload = dataUrl?.[1] ?? cleaned;
	const maxBase64Chars = Math.ceil((IMAGE_GEN_MAX_BYTES * 4) / 3) + 64;
	// Allow generous whitespace overhead for 76-col MIME line-wrapped payloads while staying strictly bounded.
	if (rawPayload.length > maxBase64Chars + 256 * 1024) {
		return {
			ok: false,
			error: `Generated image exceeded the ${IMAGE_GEN_MAX_BYTES}-byte inline limit.`,
		};
	}
	const payload = rawPayload.replace(/\s+/gu, "");
	if (payload.length > maxBase64Chars) {
		return {
			ok: false,
			error: `Generated image exceeded the ${IMAGE_GEN_MAX_BYTES}-byte inline limit.`,
		};
	}
	const bytes = Buffer.from(payload, "base64");
	if (bytes.length === 0) return { ok: false, error: "Provider returned unreadable image data." };
	if (bytes.length > IMAGE_GEN_MAX_BYTES) {
		return {
			ok: false,
			error: `Generated image exceeded the ${IMAGE_GEN_MAX_BYTES}-byte inline limit.`,
		};
	}
	return { ok: true, bytes };
}

async function writeAll(handle: Awaited<ReturnType<typeof open>>, data: Buffer): Promise<void> {
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
		if (bytesWritten === 0) throw new Error("short write returned 0 bytes");
		offset += bytesWritten;
	}
}

async function removeIfSame(
	full: string,
	written: { dev: number; ino: number } | undefined,
): Promise<void> {
	if (!written) return;
	try {
		const now = await lstat(full);
		if (now.dev === written.dev && now.ino === written.ino) await unlink(full);
	} catch {
		// already gone or unreadable
	}
}

async function saveGeneratedImage(
	workspace: string,
	rawBase64: string,
	index: number,
	options: {
		now: () => number;
		rand: () => string;
		afterOpen?: (fullPath: string) => Promise<void> | void;
	},
): Promise<{ ok: true; image: GeneratedImage } | { ok: false; error: string }> {
	const decoded = decodeBase64Image(rawBase64);
	if (!decoded.ok) return decoded;
	const bytes = decoded.bytes;
	const sniffed = sniffFile(bytes);
	const ext = sniffed.kind === "image" ? extForMime(sniffed.type) : undefined;
	if (!ext) {
		return {
			ok: false,
			error: "Generated image format was rejected (only PNG, JPEG, and WebP are accepted).",
		};
	}

	const refused = () => ({
		ok: false as const,
		error: "The generated folder of this bot is not usable.",
	});
	const root = path.resolve(workspace);
	await mkdir(root, { recursive: true });
	const genDir = path.join(root, GENERATED_DIR);
	let dir = await lstat(genDir).catch(() => undefined);
	if (!dir) {
		await mkdir(genDir).catch(() => undefined);
		dir = await lstat(genDir).catch(() => undefined);
	}
	const realRoot = await realpath(root);
	const realGenDir = await realpath(genDir).catch(() => undefined);
	if (
		!dir?.isDirectory() ||
		dir.isSymbolicLink() ||
		!realGenDir ||
		!insideOf(realRoot, realGenDir)
	) {
		return refused();
	}

	for (let attempt = 0; attempt < NAME_TRIES; attempt++) {
		const stored = `${utcStamp(options.now())}-${options.rand()}-${index}.${ext}`;
		const full = path.join(genDir, stored);
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(
				full,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o644,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			return refused();
		}
		let written: { dev: number; ino: number } | undefined;
		try {
			const opened = await handle.stat({ bigint: false });
			written = { dev: opened.dev, ino: opened.ino };
			if (process.platform === "linux") {
				const fdReal = await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined);
				if (!fdReal || !insideOf(realGenDir, fdReal)) throw new Error("refused");
			} else {
				const dirNow = lstatSync(genDir);
				const dirRealNow = realpathSync(genDir);
				const fileNow = lstatSync(full);
				if (
					!dirNow.isDirectory() ||
					dirNow.isSymbolicLink() ||
					dirNow.dev !== dir.dev ||
					dirNow.ino !== dir.ino ||
					!insideOf(realRoot, dirRealNow) ||
					!fileNow.isFile() ||
					fileNow.isSymbolicLink() ||
					fileNow.dev !== opened.dev ||
					fileNow.ino !== opened.ino
				) {
					throw new Error("refused");
				}
			}
			await writeAll(handle, bytes);
		} catch {
			await handle.close().catch(() => undefined);
			await removeIfSame(full, written);
			return refused();
		}
		await handle.close().catch(() => undefined);

		let ok = false;
		try {
			await options.afterOpen?.(full);
			const dirNow = await lstat(genDir);
			const fileNow = await lstat(full);
			ok =
				dirNow.isDirectory() &&
				!dirNow.isSymbolicLink() &&
				dirNow.dev === dir.dev &&
				dirNow.ino === dir.ino &&
				fileNow.isFile() &&
				!fileNow.isSymbolicLink() &&
				fileNow.dev === written?.dev &&
				fileNow.ino === written?.ino;
		} catch {
			ok = false;
		}
		if (!ok) {
			await removeIfSame(full, written);
			return refused();
		}
		return {
			ok: true,
			image: {
				path: `${GENERATED_DIR}/${stored}`,
				name: stored,
				size: bytes.length,
			},
		};
	}
	return { ok: false, error: "Could not pick a free generated image filename; try again." };
}
