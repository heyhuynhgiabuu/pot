// Browser client for the Web Trace view (docs/tech-layer-design.md Slice 3): imported only by lazy Settings chunks.
import { apiCall } from "./api.ts";

export type TraceOutcome = "done" | "unanswered" | "error";

export type TraceStepKind = "thinking" | "model" | "tool" | "compaction" | "task" | "other";

export type TraceRunSummary = {
	traceId: string;
	shortId: string;
	bot: string;
	startedMs: number;
	durationMs: number;
	outcome: TraceOutcome;
	woke: string;
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
};

export type TraceStepDto = {
	depth: number;
	kind: TraceStepKind;
	label: string;
	offsetMs: number;
	durationMs: number;
	status: "ok" | "error";
	errorName?: string;
	model?: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
};

export type TraceHandoffDto = {
	traceId: string;
	shortId: string;
	bot: string;
};

export type TraceRunDetail = TraceRunSummary & {
	steps: TraceStepDto[];
	linkedFrom: TraceHandoffDto[];
	linkedTo: TraceHandoffDto[];
};

export type TracePageResult = {
	runs: TraceRunSummary[];
	cursor?: string;
	corrupt?: string;
};

/** Stored switch and live recorder state from GET|PUT /api/settings/trace. */
export type TraceConfig = {
	enabled: boolean;
	active: boolean;
	stopped: boolean;
};

/** Detail response from GET /api/traces/:id. */
export type TraceDetailResult = {
	run?: TraceRunDetail;
	corrupt?: string;
};

/** Trace API methods kept outside first-load web/src/api.ts. */
export const traceApi = {
	config: (): Promise<TraceConfig> => apiCall("GET", "/api/settings/trace"),
	setEnabled: (enabled: boolean): Promise<TraceConfig> =>
		apiCall("PUT", "/api/settings/trace", { enabled }),
	list: (query: {
		limit?: number;
		cursor?: string;
		bot?: string;
		errors?: boolean;
	}): Promise<TracePageResult> => {
		const params = new URLSearchParams();
		if (query.limit !== undefined) params.set("limit", String(query.limit));
		if (query.cursor !== undefined) params.set("cursor", query.cursor);
		if (query.bot) params.set("bot", query.bot);
		if (query.errors) params.set("errors", "1");
		const qs = params.toString();
		return apiCall("GET", qs ? `/api/traces?${qs}` : "/api/traces");
	},
	detail: (traceId: string): Promise<TraceDetailResult> =>
		apiCall("GET", `/api/traces/${encodeURIComponent(traceId)}`),
};
