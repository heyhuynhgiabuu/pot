// Native Rex OSC 7501 emitter: commit-driven terminal program status for Pot (PR 1).
// Observes stored commits via `Session.observeCommits` (node_modules/@earendil-works/pi-durable/dist/types.d.ts:1124-1135).
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
	CommitObservation,
	CommitPublication,
	ConversationId,
	LiveState,
} from "@earendil-works/pi-durable";
import { LiveDoc } from "@earendil-works/pi-durable";
import type { BlockedKind, ProgramState, ProgramStatusRecord } from "../shared/program-status.ts";
import { aggregateProgramStatus } from "../shared/program-status.ts";
import type { Approval, ApprovalKind } from "./approval-store.ts";
import { listApprovals } from "./approval-store.ts";
import { botForConversation, listBots } from "./bots.ts";
import type { BrowserHandoffRecord } from "./browser.ts";
import { BrowserHandoffDoc } from "./browser.ts";
import type { BotHarness } from "./harness.ts";
import type { Job } from "./job-store.ts";
import { JobIndexDoc, JobMetaDoc, readJob } from "./job-store.ts";
import { ROUTINE_SKIP_NOTES } from "./jobs.ts";
import { roomTarget } from "./notify.ts";
import { isQuietAnswer } from "./routines.ts";

const ctx = BACKGROUND_CONTEXT;

const VALID_STATES = new Set<string>(["idle", "working", "done", "blocked", "error", "clear"]);
const VALID_BLOCKED_KINDS = new Set<string>(["permission", "question", "auth"]);
const VALID_ID_RE = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
const VALID_APP_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const MAX_ID_LENGTH = 128;
const MAX_TITLE_BYTES = 192;
const MAX_MSG_BYTES = 2048;
const MAX_OSC_BYTES = 4096;
const IGNORED_FAILURE_REASONS = new Set(["aborted", "reset", "nothing_to_answer"]);

/** Wire state accepted by OSC 7501, extending `ProgramState` with `"clear"`. */
export type Osc7501State = ProgramState | "clear";

/** Structured report encoded into one OSC 7501 sequence. */
export type Osc7501Report = {
	state: Osc7501State;
	id?: string;
	app?: string;
	title?: string;
	msg?: string;
	kind?: BlockedKind;
};

/** Minimal writable terminal stream accepted by `attachOscStatus`. */
export type OscStatusStream = {
	isTTY?: boolean;
	write(data: string): unknown;
};

/** Configuration overrides for `attachOscStatus` (stream, env, clock, timer). */
export type OscStatusOptions = {
	stream?: OscStatusStream;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => () => void;
};

/** Live handle returned by `attachOscStatus` for clearing, seen-marking, failing, and detaching. */
export type OscStatusHandle = {
	markSeen(slug: string): void;
	clear(): void;
	fail(msg?: string): void;
	close(): void;
};

/** Whether OSC 7501 sequences should be written to `stream` under `env`. */
export function shouldEmitOsc7501(
	stream: { isTTY?: boolean },
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		env.PI_BOT_OSC_STATUS === "1" ||
		(Boolean(stream.isTTY) && env.PI_BOT_OSC_STATUS !== "0" && env.TERM !== "dumb")
	);
}

/** Strip control/format characters, trim, and truncate on UTF-8 code-point boundaries within `maxUtf8Bytes`. */
export function sanitizeOscText(text: string, maxUtf8Bytes: number): string {
	if (maxUtf8Bytes <= 0) return "";
	const cleaned = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
	if (Buffer.byteLength(cleaned, "utf8") <= maxUtf8Bytes) return cleaned;
	let out = "";
	let used = 0;
	for (const ch of cleaned) {
		const size = Buffer.byteLength(ch, "utf8");
		if (used + size > maxUtf8Bytes) break;
		out += ch;
		used += size;
	}
	return out;
}

/** Format a validated OSC 7501 escape sequence (`\x1b]7501;<pairs>\x1b\\`), or `undefined` if invalid/oversized. */
export function formatOsc7501(report: Osc7501Report): string | undefined {
	if (!VALID_STATES.has(report.state)) return undefined;
	if (report.id !== undefined) {
		if (report.id.length > MAX_ID_LENGTH || !VALID_ID_RE.test(report.id)) return undefined;
	}
	if (report.app !== undefined && !VALID_APP_RE.test(report.app)) return undefined;

	const pairs: string[] = [`state=${report.state}`];
	if (report.id !== undefined) pairs.push(`id=${report.id}`);
	if (report.app !== undefined) pairs.push(`app=${report.app}`);
	if (
		report.state === "blocked" &&
		report.kind !== undefined &&
		VALID_BLOCKED_KINDS.has(report.kind)
	) {
		pairs.push(`kind=${report.kind}`);
	}
	if (report.title !== undefined) {
		const cleanTitle = sanitizeOscText(report.title, MAX_TITLE_BYTES);
		if (cleanTitle !== "")
			pairs.push(`title=${Buffer.from(cleanTitle, "utf8").toString("base64")}`);
	}
	if (report.msg !== undefined) {
		const cleanMsg = sanitizeOscText(report.msg, MAX_MSG_BYTES);
		if (cleanMsg !== "") pairs.push(`msg=${Buffer.from(cleanMsg, "utf8").toString("base64")}`);
	}

	const seq = `\x1b]7501;${pairs.join(":")}\x1b\\`;
	if (Buffer.byteLength(seq, "utf8") > MAX_OSC_BYTES) return undefined;
	return seq;
}

type TrackedBot = {
	slug: string;
	name: string;
	conversationId: number;
	roomConversations: number[];
};

type TrackedApproval = {
	bot: string;
	conversationId: number;
	id: string;
	kind: ApprovalKind;
	expiresAt: number;
};

type TrackedJob = {
	id: string;
	bot: string;
	status: "queued" | "running" | "needs-you";
};

type LiveRunStatus = {
	hasRunningTool: boolean;
};

type BotRuntimeState = {
	liveRuns: Map<number, LiveRunStatus>;
	jobs: Map<string, TrackedJob>;
	unseenByTarget: Map<string, "done" | "error">;
};

type CandidateStatus = ProgramStatusRecord & {
	msg: string;
	source?: "live" | "job" | "approval" | "handoff" | "outcome";
};

const NOOP_HANDLE: OscStatusHandle = {
	markSeen: () => {},
	clear: () => {},
	fail: () => {},
	close: () => {},
};

const defaultUnrefTimer = (fn: () => void, ms: number): (() => void) => {
	const timer = setTimeout(fn, ms);
	timer.unref();
	return () => clearTimeout(timer);
};

/** Attach a commit-driven OSC 7501 emitter to `bot`, hydrating active state and streaming coalesced updates. */
export async function attachOscStatus(
	bot: BotHarness,
	options: OscStatusOptions = {},
): Promise<OscStatusHandle> {
	const stream = options.stream ?? process.stdout;
	const env = options.env ?? process.env;
	if (!shouldEmitOsc7501(stream, env)) return NOOP_HANDLE;

	const now = options.now ?? bot.now;
	const setTimer = options.setTimer ?? defaultUnrefTimer;

	const bots = new Map<string, TrackedBot>();
	const convToBot = new Map<number, string>();
	const convToRoom = new Map<number, string>();
	const jobChildConvs = new Set<number>();
	const botStates = new Map<string, BotRuntimeState>();
	const pendingApprovals = new Map<string, TrackedApproval>();
	const handoffs = new Map<string, BrowserHandoffRecord>();
	const activeRunTasks = new Map<number, number>();
	const handledFailureTasks = new Map<number, number>();
	const pendingClears = new Set<string>();
	const lastEmitted = new Map<string, string>();
	const pendingConvLookups = new Map<number, { callbacks: ((slug: string) => void)[] }>();

	let closed = false;
	let hydrated = false;
	const bufferedPublications: CommitPublication[] = [];
	let flushToken = 0;
	let scheduledToken: number | undefined;
	let expiryTimerCancel: (() => void) | undefined;
	let expiryTimerAt: number | undefined;

	const getBotState = (slug: string): BotRuntimeState => {
		let state = botStates.get(slug);
		if (!state) {
			state = { liveRuns: new Map(), jobs: new Map(), unseenByTarget: new Map() };
			botStates.set(slug, state);
		}
		return state;
	};

	const targetForConv = (slug: string, convId: number): string => {
		const roomId = convToRoom.get(convId);
		return roomId !== undefined ? roomTarget(roomId) : slug;
	};

	const bindConversation = (convId: number, slug: string): void => {
		convToBot.set(convId, slug);
		const pending = pendingConvLookups.get(convId);
		if (pending) {
			pendingConvLookups.delete(convId);
			for (const cb of pending.callbacks.splice(0)) cb(slug);
		}
	};

	const approvalKey = (convId: number, id: string): string => `${convId}:${id}`;

	const writeSeq = (seq: string | undefined): void => {
		if (!seq || closed) return;
		try {
			stream.write(seq);
		} catch {
			// Terminal stream errors never break the server or CLI.
		}
	};

	const handoffOwner = (botKey: string, handoff: BrowserHandoffRecord): string | undefined => {
		if (bots.has(botKey)) return botKey;
		return handoff.conversationId ? convToBot.get(Number(handoff.conversationId)) : undefined;
	};

	const deleteBotState = (slug: string): void => {
		for (const [botKey, handoff] of handoffs) {
			if (handoffOwner(botKey, handoff) === slug) handoffs.delete(botKey);
		}
		bots.delete(slug);
		botStates.delete(slug);
		for (const [convId, owner] of convToBot) {
			if (owner === slug) {
				convToBot.delete(convId);
				convToRoom.delete(convId);
				pendingConvLookups.delete(convId);
				activeRunTasks.delete(convId);
				handledFailureTasks.delete(convId);
				jobChildConvs.delete(convId);
			}
		}
		for (const [key, approval] of pendingApprovals) {
			if (approval.bot === slug) pendingApprovals.delete(key);
		}
	};

	const hasPendingBlockFor = (slug: string, currentNow: number): boolean => {
		for (const approval of pendingApprovals.values()) {
			if (approval.bot !== slug) continue;
			if (approval.expiresAt === 0 || approval.expiresAt > currentNow) return true;
		}
		for (const [botKey, handoff] of handoffs) {
			if (handoffOwner(botKey, handoff) === slug) return true;
		}
		return false;
	};

	const syncExpiryTimer = (currentNow: number): void => {
		let soonest: number | undefined;
		for (const [key, approval] of pendingApprovals) {
			if (approval.expiresAt <= 0) continue;
			if (approval.expiresAt <= currentNow) {
				pendingApprovals.delete(key);
				continue;
			}
			if (soonest === undefined || approval.expiresAt < soonest) soonest = approval.expiresAt;
		}

		if (soonest === undefined) {
			expiryTimerCancel?.();
			expiryTimerCancel = undefined;
			expiryTimerAt = undefined;
			return;
		}

		if (expiryTimerAt === soonest && expiryTimerCancel !== undefined) return;
		expiryTimerCancel?.();
		expiryTimerAt = soonest;
		const delay = Math.max(1, soonest - currentNow);
		expiryTimerCancel = setTimer(() => {
			expiryTimerCancel = undefined;
			expiryTimerAt = undefined;
			scheduleFlush();
		}, delay);
	};

	const resolveBotRecord = (slug: string, currentNow: number): CandidateStatus => {
		const candidates: CandidateStatus[] = [];
		for (const approval of pendingApprovals.values()) {
			if (approval.bot !== slug) continue;
			if (approval.expiresAt > 0 && approval.expiresAt <= currentNow) continue;
			candidates.push(
				approval.kind === "login"
					? { state: "blocked", kind: "auth", msg: "Needs sign-in", source: "approval" }
					: {
							state: "blocked",
							kind: "permission",
							msg: "Waiting for approval",
							source: "approval",
						},
			);
		}
		for (const [botKey, handoff] of handoffs) {
			if (handoffOwner(botKey, handoff) !== slug) continue;
			candidates.push(
				handoff.reason === "login" || handoff.reason === "2fa"
					? { state: "blocked", kind: "auth", msg: "Needs sign-in", source: "handoff" }
					: {
							state: "blocked",
							kind: "permission",
							msg: "Waiting for browser help",
							source: "handoff",
						},
			);
		}
		const state = botStates.get(slug);
		if (state) {
			for (const run of state.liveRuns.values()) {
				candidates.push({
					state: "working",
					msg: run.hasRunningTool ? "Running tool" : "Thinking",
					source: "live",
				});
			}
			for (const job of state.jobs.values()) {
				if (job.status === "needs-you") {
					candidates.push({
						state: "blocked",
						kind: "permission",
						msg: "Waiting for approval",
						source: "job",
					});
				} else {
					candidates.push({
						state: "working",
						msg: "Running background job",
						source: "job",
					});
				}
			}
			for (const outcome of state.unseenByTarget.values()) {
				candidates.push(
					outcome === "error"
						? { state: "error", msg: "Didn't finish", source: "outcome" }
						: { state: "done", msg: "Finished", source: "outcome" },
				);
			}
		}

		const aggregated = aggregateProgramStatus(candidates);
		if (aggregated.state === "idle") return { state: "idle", msg: "Idle" };
		const match = candidates.find(
			(candidate) =>
				candidate.state === aggregated.state &&
				(aggregated.state !== "blocked" || candidate.kind === aggregated.kind),
		);
		return {
			...aggregated,
			msg: match?.msg ?? fallbackMsgFor(aggregated),
		};
	};

	const flush = (): void => {
		if (closed) return;
		const currentNow = now();
		syncExpiryTimer(currentNow);

		const botSummaries: CandidateStatus[] = [];
		for (const botRecord of bots.values()) {
			const resolved = resolveBotRecord(botRecord.slug, currentNow);
			botSummaries.push(resolved);
			if (resolved.state !== "idle") {
				const seq = formatOsc7501({
					state: resolved.state,
					id: botRecord.slug,
					title: botRecord.name || botRecord.slug,
					msg: resolved.msg,
					...(resolved.kind !== undefined ? { kind: resolved.kind } : {}),
				});
				if (seq !== undefined && lastEmitted.get(botRecord.slug) !== seq) {
					writeSeq(seq);
					lastEmitted.set(botRecord.slug, seq);
				}
			} else if (lastEmitted.has(botRecord.slug)) {
				const clearSeq = formatOsc7501({ state: "clear", id: botRecord.slug });
				writeSeq(clearSeq);
				lastEmitted.delete(botRecord.slug);
			}
		}

		for (const deletedSlug of pendingClears) {
			if (!bots.has(deletedSlug) && lastEmitted.has(deletedSlug)) {
				writeSeq(formatOsc7501({ state: "clear", id: deletedSlug }));
				lastEmitted.delete(deletedSlug);
			}
		}
		pendingClears.clear();

		const rootAgg = aggregateProgramStatus(botSummaries);
		const rootWinner = botSummaries.find(
			(entry) =>
				entry.state === rootAgg.state &&
				(rootAgg.state !== "blocked" || entry.kind === rootAgg.kind),
		);
		const rootMsg =
			rootAgg.state === "idle" ? "Idle" : (rootWinner?.msg ?? fallbackMsgFor(rootAgg));
		const rootSeq = formatOsc7501({
			state: rootAgg.state,
			app: "pot",
			title: "Pot",
			msg: rootMsg,
			...(rootAgg.kind !== undefined ? { kind: rootAgg.kind } : {}),
		});
		if (rootSeq !== undefined && lastEmitted.get("") !== rootSeq) {
			writeSeq(rootSeq);
			lastEmitted.set("", rootSeq);
		}
	};

	const scheduleFlush = (): void => {
		if (closed || !hydrated || scheduledToken === flushToken) return;
		const token = flushToken;
		scheduledToken = token;
		queueMicrotask(() => {
			if (closed || token !== flushToken) return;
			scheduledToken = undefined;
			flush();
		});
	};

	const queueConvLookup = (convId: number, onResolved: (slug: string) => void): void => {
		const existing = pendingConvLookups.get(convId);
		if (existing) {
			existing.callbacks.push(onResolved);
			return;
		}
		const entry = { callbacks: [onResolved] };
		pendingConvLookups.set(convId, entry);
		// Defer Session reads past synchronous `observeCommits.advance` (`types.d.ts:1129-1130`).
		queueMicrotask(() => {
			if (closed || pendingConvLookups.get(convId) !== entry) return;
			void (async () => {
				try {
					let resolvedSlug = (await botForConversation(bot.harness, convId as ConversationId))
						?.slug;
					if (!resolvedSlug) {
						const meta = await bot.harness.snapshot(JobMetaDoc, convId as ConversationId, ctx);
						if (meta?.parentConversation) {
							resolvedSlug = (
								await botForConversation(bot.harness, meta.parentConversation as ConversationId)
							)?.slug;
							if (resolvedSlug) jobChildConvs.add(convId);
						}
					}
					if (closed || !resolvedSlug || pendingConvLookups.get(convId) !== entry) return;
					bindConversation(convId, resolvedSlug);
					scheduleFlush();
				} catch {
					// Ignore transient lookup failures while closing.
				} finally {
					if (pendingConvLookups.get(convId) === entry) pendingConvLookups.delete(convId);
				}
			})();
		});
	};

	const applyLiveState = (slug: string, convId: number, live: LiveState | undefined): void => {
		const isJobChild = jobChildConvs.has(convId);
		const state = getBotState(slug);
		const target = targetForConv(slug, convId);
		if (live?.run !== undefined) {
			activeRunTasks.set(convId, Number(live.run.taskId));
			if (!isJobChild) {
				state.liveRuns.set(convId, { hasRunningTool: hasRunningTool(live) });
				state.unseenByTarget.delete(target);
			}
			return;
		}

		state.liveRuns.delete(convId);
		const prevTaskId = activeRunTasks.get(convId);
		activeRunTasks.delete(convId);
		const failure = live?.runFailure;
		const failureTaskId = failure ? Number(failure.taskId) : undefined;
		const isNewFailure =
			failure !== undefined &&
			failureTaskId !== undefined &&
			handledFailureTasks.get(convId) !== failureTaskId;
		if (failure && isNewFailure) {
			handledFailureTasks.set(convId, failureTaskId);
			if (!isJobChild && !IGNORED_FAILURE_REASONS.has(failure.reason)) {
				state.unseenByTarget.set(target, "error");
			}
		} else if (prevTaskId !== undefined && !isJobChild && !hasPendingBlockFor(slug, now())) {
			state.unseenByTarget.set(target, "done");
		}
	};

	const applyApprovalChange = (
		slug: string | undefined,
		convId: number,
		approvalId: string,
		retired: boolean,
		card: Partial<Approval> | undefined,
	): void => {
		const key = approvalKey(convId, approvalId);
		if (retired || !card || card.status !== "pending" || !card.host) {
			pendingApprovals.delete(key);
			return;
		}
		const owner = card.bot || slug;
		if (!owner) return;
		pendingApprovals.set(key, {
			bot: owner,
			conversationId: convId,
			id: approvalId,
			kind: card.kind ?? "egress",
			expiresAt: card.expiresAt ?? 0,
		});
	};

	const applyPublication = (publication: CommitPublication): void => {
		let touched = false;

		// Pass 1: update bot registry, conversation bindings, and jobs so Pass 2 sees fresh mappings
		// regardless of change order inside a single commit (`types.d.ts:927`).
		for (const change of publication.changes) {
			if (change.type !== "document") continue;
			const kind = change.record.kind;
			if (kind === "pibot.bot") {
				touched = true;
				if (change.kind === "retire") {
					const slug = change.record.key;
					if (slug && bots.has(slug)) {
						deleteBotState(slug);
						pendingClears.add(slug);
					}
					continue;
				}
				if (change.kind !== "change") continue;
				const doc = change.value as {
					slug?: string;
					name?: string;
					conversationId?: number;
					roomConversations?: Record<string, number>;
				};
				const slug = doc.slug || change.record.key;
				if (!slug) continue;
				if (!doc.conversationId) {
					if (bots.has(slug)) {
						deleteBotState(slug);
						pendingClears.add(slug);
					}
					continue;
				}
				const prevRooms = bots.get(slug)?.roomConversations ?? [];
				const roomEntries = Object.entries(doc.roomConversations ?? {}).map(
					([roomId, rawConv]) => [roomId, Number(rawConv)] as const,
				);
				const roomIds = roomEntries.map(([, roomConv]) => roomConv);
				const nextRoomSet = new Set(roomIds);
				for (const oldConv of prevRooms) {
					if (!nextRoomSet.has(oldConv)) {
						const removedRoomId = convToRoom.get(oldConv);
						if (removedRoomId !== undefined) {
							botStates.get(slug)?.unseenByTarget.delete(roomTarget(removedRoomId));
							convToRoom.delete(oldConv);
						}
					}
				}
				bots.set(slug, {
					slug,
					name: doc.name || slug,
					conversationId: Number(doc.conversationId),
					roomConversations: roomIds,
				});
				pendingClears.delete(slug);
				for (const [roomId, roomConv] of roomEntries) convToRoom.set(roomConv, roomId);
				bindConversation(Number(doc.conversationId), slug);
				for (const roomConv of roomIds) bindConversation(roomConv, slug);
			} else if (kind === "pibot.binding" && change.conversationId !== undefined) {
				touched = true;
				const convId = Number(change.conversationId);
				if (change.kind === "retire") {
					convToBot.delete(convId);
					convToRoom.delete(convId);
					pendingConvLookups.delete(convId);
					continue;
				}
				if (change.kind !== "change") continue;
				const slug = (change.value as { slug?: string } | undefined)?.slug;
				if (slug) bindConversation(convId, slug);
				else {
					const oldOwner = convToBot.get(convId);
					const oldRoomId = convToRoom.get(convId);
					if (oldOwner && oldRoomId !== undefined) {
						botStates.get(oldOwner)?.unseenByTarget.delete(roomTarget(oldRoomId));
					}
					convToBot.delete(convId);
					convToRoom.delete(convId);
					pendingConvLookups.delete(convId);
				}
			} else if (kind === "pibot.job") {
				touched = true;
				const jobId = change.record.key;
				if (!jobId) continue;
				if (change.kind === "retire") {
					const owner =
						change.conversationId !== undefined
							? convToBot.get(Number(change.conversationId))
							: undefined;
					if (owner) botStates.get(owner)?.jobs.delete(jobId);
					continue;
				}
				if (change.kind !== "change") continue;
				const job = change.value as Partial<Job>;
				const owner =
					job.bot ||
					(change.conversationId !== undefined
						? convToBot.get(Number(change.conversationId))
						: undefined);
				if (!owner) continue;
				if (job.conversation) {
					jobChildConvs.add(Number(job.conversation));
					bindConversation(Number(job.conversation), owner);
				}
				const state = getBotState(owner);
				if (job.status === "queued" || job.status === "running" || job.status === "needs-you") {
					state.jobs.set(jobId, { id: jobId, bot: owner, status: job.status });
				} else if (job.status === "done") {
					state.jobs.delete(jobId);
					if (!shouldSuppressJobDone(job)) state.unseenByTarget.set(owner, "done");
				} else if (job.status === "failed") {
					state.jobs.delete(jobId);
					if (!shouldSuppressJobFailed(job)) state.unseenByTarget.set(owner, "error");
				} else if (job.status === "cancelled") {
					state.jobs.delete(jobId);
				}
			}
		}

		// Pass 2: live runs, approvals, and browser handoffs.
		for (const change of publication.changes) {
			if (change.type !== "document") continue;
			const kind = change.record.kind;
			if (kind === "pi.live" && change.conversationId !== undefined) {
				touched = true;
				const convId = Number(change.conversationId);
				if (change.kind === "retire") {
					const owner = convToBot.get(convId);
					if (owner) botStates.get(owner)?.liveRuns.delete(convId);
					activeRunTasks.delete(convId);
					continue;
				}
				if (change.kind !== "change") continue;
				const live = change.value as LiveState | undefined;
				const owner = convToBot.get(convId);
				if (owner) {
					applyLiveState(owner, convId, live);
				} else {
					queueConvLookup(convId, (resolvedSlug) => {
						applyLiveState(resolvedSlug, convId, live);
					});
				}
			} else if (kind === "pibot.approval" && change.conversationId !== undefined) {
				touched = true;
				const convId = Number(change.conversationId);
				const approvalId = change.record.key;
				if (!approvalId) continue;
				if (change.kind === "retire") {
					pendingApprovals.delete(approvalKey(convId, approvalId));
					continue;
				}
				if (change.kind !== "change") continue;
				const card = change.value as Partial<Approval> | undefined;
				const owner = card?.bot || convToBot.get(convId);
				if (owner || !card || card.status !== "pending") {
					applyApprovalChange(owner, convId, approvalId, false, card);
				} else {
					queueConvLookup(convId, (resolvedSlug) => {
						applyApprovalChange(resolvedSlug, convId, approvalId, false, card);
					});
				}
			} else if (kind === "pibot.browser-handoff") {
				touched = true;
				handoffs.clear();
				if (change.kind === "change") {
					const doc = change.value as
						| { pending?: Record<string, BrowserHandoffRecord> }
						| undefined;
					for (const [botKey, record] of Object.entries(doc?.pending ?? {})) {
						handoffs.set(botKey, record);
					}
				}
			}
		}

		if (touched) scheduleFlush();
	};

	const observation: CommitObservation = bot.harness.observeCommits({
		advance: (publication) => {
			if (closed) return;
			if (!hydrated) {
				bufferedPublications.push(publication);
				return;
			}
			applyPublication(publication);
		},
		end: () => {},
	});

	const markSeen = (target: string): void => {
		if (closed) return;
		let changed = false;
		if (target.startsWith("room:")) {
			for (const state of botStates.values()) {
				if (state.unseenByTarget.delete(target)) changed = true;
			}
		} else {
			const state = botStates.get(target);
			if (state?.unseenByTarget.delete(target)) changed = true;
		}
		if (changed) scheduleFlush();
	};

	const unsubscribeSeen = bot.notifications.seen.subscribe((target, entryId) => {
		if (entryId === undefined) return;
		markSeen(target);
	});

	// Hydrate current bots, active runs, pending non-expired approvals, active jobs, and browser handoffs.
	try {
		const currentNow = now();
		const registered = await listBots(bot.harness);
		for (const record of registered) {
			if (closed) break;
			const roomEntries = Object.entries(record.roomConversations ?? {}).map(
				([roomId, rawConv]) => [roomId, Number(rawConv)] as const,
			);
			const roomIds = roomEntries.map(([, roomConv]) => roomConv);
			bots.set(record.slug, {
				slug: record.slug,
				name: record.name || record.slug,
				conversationId: Number(record.conversationId),
				roomConversations: roomIds,
			});
			convToBot.set(Number(record.conversationId), record.slug);
			for (const [roomId, roomConv] of roomEntries) {
				convToBot.set(roomConv, record.slug);
				convToRoom.set(roomConv, roomId);
			}

			const approvalConversations = new Set<number>([Number(record.conversationId), ...roomIds]);
			const jobIndex = await bot.harness.snapshot(JobIndexDoc, record.conversationId, ctx);
			const activeSet = new Set(jobIndex?.activeIds ?? []);
			for (const jobId of new Set([...(jobIndex?.activeIds ?? []), ...(jobIndex?.ids ?? [])])) {
				const job = await readJob(bot.harness, record.conversationId, jobId);
				if (!job) continue;
				if (job.conversation) {
					const childConv = Number(job.conversation);
					convToBot.set(childConv, record.slug);
					jobChildConvs.add(childConv);
					approvalConversations.add(childConv);
				}
				if (
					activeSet.has(jobId) &&
					(job.status === "queued" || job.status === "running" || job.status === "needs-you")
				) {
					getBotState(record.slug).jobs.set(jobId, {
						id: jobId,
						bot: record.slug,
						status: job.status,
					});
				}
			}

			for (const convId of [Number(record.conversationId), ...roomIds]) {
				const live = await bot.harness.snapshot(LiveDoc, convId as ConversationId, ctx);
				if (live?.run !== undefined) {
					activeRunTasks.set(convId, Number(live.run.taskId));
					getBotState(record.slug).liveRuns.set(convId, {
						hasRunningTool: hasRunningTool(live),
					});
				} else if (live?.runFailure) {
					handledFailureTasks.set(convId, Number(live.runFailure.taskId));
				}
			}

			for (const convId of approvalConversations) {
				for (const card of await listApprovals(bot.harness, convId as ConversationId)) {
					if (card.status !== "pending") continue;
					if (card.expiresAt > 0 && card.expiresAt <= currentNow) continue;
					pendingApprovals.set(approvalKey(convId, card.id), {
						bot: card.bot || record.slug,
						conversationId: convId,
						id: card.id,
						kind: card.kind,
						expiresAt: card.expiresAt,
					});
				}
			}
		}

		if (!closed) {
			const handoffDoc = await bot.harness.snapshot(BrowserHandoffDoc, ctx);
			for (const [botKey, record] of Object.entries(handoffDoc?.pending ?? {})) {
				handoffs.set(botKey, record);
			}
		}
	} catch (error) {
		observation.detach();
		unsubscribeSeen();
		expiryTimerCancel?.();
		throw error;
	}

	if (closed) {
		observation.detach();
		unsubscribeSeen();
		expiryTimerCancel?.();
		return NOOP_HANDLE;
	}

	hydrated = true;
	for (const publication of bufferedPublications) applyPublication(publication);
	bufferedPublications.length = 0;
	flushToken++;
	scheduledToken = undefined;
	flush();

	return {
		markSeen,
		clear() {
			if (closed) return;
			flushToken++;
			scheduledToken = undefined;
			for (const key of [...lastEmitted.keys()]) {
				if (key === "") continue;
				writeSeq(formatOsc7501({ state: "clear", id: key }));
				lastEmitted.delete(key);
			}
			writeSeq(formatOsc7501({ state: "clear", app: "pot" }));
			lastEmitted.delete("");
		},
		fail(msg?: string) {
			if (closed) return;
			flushToken++;
			scheduledToken = undefined;
			const safeMsg = msg === "Server failed" ? "Server failed" : "Session failed";
			const seq = formatOsc7501({
				state: "error",
				app: "pot",
				title: "Pot",
				msg: safeMsg,
			});
			writeSeq(seq);
			if (seq !== undefined) lastEmitted.set("", seq);
		},
		close() {
			if (closed) return;
			closed = true;
			flushToken++;
			scheduledToken = undefined;
			observation.detach();
			unsubscribeSeen();
			expiryTimerCancel?.();
			expiryTimerCancel = undefined;
			expiryTimerAt = undefined;
		},
	};
}

function hasRunningTool(live: Readonly<LiveState>): boolean {
	return (
		(live.tools?.some((slot) => slot.status !== "done") ?? false) ||
		(live.nestedTools?.some((slot) => slot.status !== "done") ?? false)
	);
}

function shouldSuppressJobDone(job: Partial<Job>): boolean {
	if (job.kind !== "routine") return job.quiet === true;
	if (job.source?.includes(":test:")) return false;
	if (job.routineNotify === "silent") return true;
	return job.routineNotify !== "always" && isQuietAnswer(job.summary ?? "");
}

function shouldSuppressJobFailed(job: Partial<Job>): boolean {
	if (job.kind !== "routine") return false;
	if (!job.source?.includes(":test:") && job.routineNotify === "silent") return true;
	return ROUTINE_SKIP_NOTES.includes(job.error ?? "");
}

function fallbackMsgFor(record: ProgramStatusRecord): string {
	switch (record.state) {
		case "idle":
			return "Idle";
		case "working":
			return "Thinking";
		case "done":
			return "Finished";
		case "error":
			return "Didn't finish";
		case "blocked":
			if (record.kind === "auth") return "Needs sign-in";
			if (record.kind === "question") return "Waiting for answer";
			return "Waiting for approval";
	}
}
