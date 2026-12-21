// Job storage (Jobs S2): parent-owned records and child attribution; pi-durable dist/types.d.ts:997-1002 document scopes.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import { AgentDoc, defineDoc, defineDocFamily, type Tx } from "@earendil-works/pi-durable";

/** Hide owner-only job tools from room and child conversations. */
export async function hideJobTools(tx: Tx, conversation: ConversationId): Promise<void> {
	const hidden = ["job", "start_job", "follow_up_job", "read_job"];
	const agent = await tx.doc(AgentDoc, conversation);
	const current = agent.tools;
	agent.tools = Array.isArray(current)
		? current.filter((name) => !hidden.includes(name))
		: { ...current, remove: [...new Set([...(current?.remove ?? []), ...hidden])] };
}

/** Durable job execution kind. */
export type JobKind = "user" | "routine" | "delegated";
/** Stored job state, including passive progress and its final answer. */
export type Job = {
	id: string;
	bot: string;
	conversation: number;
	task: number;
	kind: JobKind;
	routineId?: string;
	startBy?: number;
	needsYouSince?: number;
	waitedMs?: number;
	title: string;
	prompt: string;
	source: string;
	status: "queued" | "running" | "needs-you" | "done" | "failed" | "cancelled";
	createdAt: number;
	cardEntry?: number;
	startedAt: number;
	endedAt: number;
	deadlineMs: number;
	checkIns: { at: number; note: string }[];
	summary: string;
	/** Display-only self-check for a routine job. */
	review?: string;
	/** Publish recommendations only through the scheduler's display-only handoff. */
	routineReview?: boolean;
	/** Internal sanitized nomination, cleared when the scheduler records the run. */
	reviewNomination?: string;
	/** Routine notification mode: "on_change" (default), "always", or "silent". */
	routineNotify?: "on_change" | "always" | "silent";
	evidence: string[];
	error: string;
	quiet: boolean;
	step: number;
	followUps: string[];
	pendingFollowUps?: Record<string, string>;
	/** Parent taint sources snapshotted when the model started or followed up this job. */
	parentTaintSources?: string[];
	/** Optional model override snapshotted for this job; absent = bot's main model. */
	model?: { provider: string; modelId: string };
};
const checkpointWhen = (_value: unknown, _ops: unknown, info: { deltasSinceBase: number }) =>
	info.deltasSinceBase >= 16;

/** Jobs keyed by id on the bot's own conversation. */
export const JobDoc = defineDocFamily<Job, string>({
	kind: "pibot.job",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	family: true,
	initial: (id) => ({
		id,
		bot: "",
		conversation: 0,
		task: 0,
		kind: "user",
		title: "",
		prompt: "",
		source: "",
		status: "queued",
		createdAt: 0,
		startedAt: 0,
		endedAt: 0,
		deadlineMs: 0,
		checkIns: [],
		summary: "",
		evidence: [],
		error: "",
		quiet: false,
		step: 0,
		followUps: [],
	}),
	checkpointWhen,
});
/** Recent jobs and active pointers; active jobs are never evicted. */
export const JobIndexDoc = defineDoc<{ ids: string[]; activeIds: string[]; next: number }>({
	kind: "pibot.job-index",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ ids: [], activeIds: [], next: 1 }),
	checkpointWhen,
});
/** Attribution and safety metadata on a job's child conversation. */
export const JobMetaDoc = defineDoc<{
	jobId: string;
	parentConversation: number;
	kind: JobKind;
	routineId?: string;
	origin: string;
	restricted: boolean;
}>({
	kind: "pibot.job-meta",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobId: "", parentConversation: 0, kind: "user", origin: "", restricted: true }),
	checkpointWhen,
});
/** Whether a job can accept no further work. */
export function jobTerminal(job: Readonly<Job>): boolean {
	return ["done", "failed", "cancelled"].includes(job.status);
}
/** Read one existing job without creating a document. */
export async function readJob(
	read: DocumentReader,
	parent: ConversationId,
	id: string,
): Promise<Readonly<Job> | undefined> {
	const job = await read.snapshot(JobDoc, parent, id, BACKGROUND_CONTEXT);
	return job?.bot ? job : undefined;
}
/** List recent jobs newest first. */
export async function listJobs(
	read: DocumentReader,
	parent: ConversationId,
): Promise<Readonly<Job>[]> {
	const index = await read.snapshot(JobIndexDoc, parent, BACKGROUND_CONTEXT);
	const jobs: Readonly<Job>[] = [];
	for (const id of [...(index?.ids ?? [])].reverse()) {
		const job = await readJob(read, parent, id);
		if (job) jobs.push(job);
	}
	return jobs;
}
