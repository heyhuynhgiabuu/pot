// Lazy Web Trace panel inside Settings › Computer › Run trace (docs/tech-layer-design.md Slice 3).
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotInfo, UnauthorizedError } from "./api.ts";
import { tr, trPlural } from "./i18n.ts";
import {
	type TraceConfig,
	type TraceHandoffDto,
	type TracePageResult,
	type TraceRunDetail,
	type TraceRunSummary,
	type TraceStepDto,
	traceApi,
} from "./trace-api.ts";
import {
	formatTraceCost,
	formatTraceDuration,
	formatTraceOutcome,
	formatTraceTime,
	formatTraceTokens,
	stepBarGeometry,
	traceStatusSentence,
} from "./trace-words.ts";

const PAGE_LIMIT = 20;

export type TracePanelInitial = {
	config: TraceConfig;
	page: TracePageResult;
	bots?: { slug: string; name: string }[];
	details?: Record<string, TraceRunDetail>;
	expandedId?: string;
};

function botLabel(slug: string, names: ReadonlyMap<string, string>): string {
	return names.get(slug) ?? (slug === "unknown" ? tr("Unknown bot") : slug);
}

function StepRow(props: { step: TraceStepDto; totalMs: number }) {
	const { step, totalMs } = props;
	const bar = stepBarGeometry(step.offsetMs, step.durationMs, totalMs);
	const depthClass = `trace-step trace-step-d${Math.min(3, Math.max(0, step.depth))}`;
	const cost = step.cost !== undefined ? formatTraceCost(step.cost) : "";
	const metaParts: string[] = [];
	if (step.model) metaParts.push(step.model);
	if (step.kind === "model") {
		metaParts.push(`in ${formatTraceTokens(step.input ?? 0)}`);
		metaParts.push(`out ${formatTraceTokens(step.output ?? 0)}`);
		if ((step.cacheRead ?? 0) > 0) {
			metaParts.push(`cache ${formatTraceTokens(step.cacheRead ?? 0)}`);
		}
		if (cost) metaParts.push(cost);
	}
	if (step.status === "error") {
		metaParts.push(step.errorName ? `failed (${step.errorName})` : "failed");
	}
	return (
		<li className={depthClass}>
			<div className="trace-step-head">
				<span className="trace-step-label">{step.label}</span>
				<span className="trace-step-dur hint">{formatTraceDuration(step.durationMs)}</span>
			</div>
			<svg className="trace-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
				<rect className="trace-bar-track" x={0} y={1} width={100} height={4} rx={2} />
				<rect
					className={step.status === "error" ? "trace-bar-fill trace-bar-error" : "trace-bar-fill"}
					x={bar.x}
					y={1}
					width={bar.width}
					height={4}
					rx={2}
				/>
			</svg>
			{metaParts.length > 0 ? (
				<div className="trace-step-meta hint">{metaParts.join(" · ")}</div>
			) : null}
		</li>
	);
}

function HandoffRow(props: {
	linkedFrom: readonly TraceHandoffDto[];
	linkedTo: readonly TraceHandoffDto[];
	botNames: ReadonlyMap<string, string>;
	onOpenTrace: (traceId: string) => void;
}) {
	const { linkedFrom, linkedTo, botNames, onOpenTrace } = props;
	if (linkedFrom.length === 0 && linkedTo.length === 0) return null;
	return (
		<div className="trace-handoffs">
			{linkedFrom.map((item) => (
				<button
					key={`from-${item.traceId}`}
					type="button"
					className="trace-chip"
					onClick={() => onOpenTrace(item.traceId)}
				>
					{tr("Started by {name}", { name: botLabel(item.bot, botNames) })}
				</button>
			))}
			{linkedTo.map((item) => (
				<button
					key={`to-${item.traceId}`}
					type="button"
					className="trace-chip"
					onClick={() => onOpenTrace(item.traceId)}
				>
					{tr("Handed off to {name}", { name: botLabel(item.bot, botNames) })}
				</button>
			))}
		</div>
	);
}

/** Expanded Web Trace panel: switch, filters, paginated run list, in-place step timeline and handoff chips. */
export function TracePanel(props: {
	config: TraceConfig | undefined;
	onConfigChange: (next: TraceConfig) => void;
	onUnauthorized: () => void;
	initial?: TracePanelInitial;
}) {
	const { onConfigChange, onUnauthorized, initial } = props;
	const config = props.config ?? initial?.config;

	const [toggling, setToggling] = useState(false);
	const [toggleError, setToggleError] = useState<string | undefined>();

	const [bots, setBots] = useState<{ slug: string; name: string }[]>(initial?.bots ?? []);
	const [botFilter, setBotFilter] = useState("");
	const [errorsOnly, setErrorsOnly] = useState(false);

	const [runs, setRuns] = useState<TraceRunSummary[]>(initial?.page.runs ?? []);
	const [cursor, setCursor] = useState<string | undefined>(initial?.page.cursor);
	const [corrupt, setCorrupt] = useState<string | undefined>(initial?.page.corrupt);
	const [loading, setLoading] = useState(!initial);
	const [loadingMore, setLoadingMore] = useState(false);
	const [listError, setListError] = useState<string | undefined>();

	const [expandedId, setExpandedId] = useState<string | undefined>(initial?.expandedId);
	const [details, setDetails] = useState<Record<string, TraceRunDetail>>(initial?.details ?? {});
	const [detailLoading, setDetailLoading] = useState<string | undefined>();
	const [detailError, setDetailError] = useState<string | undefined>();

	const runsRef = useRef(runs);
	runsRef.current = runs;
	const loadSeqRef = useRef(0);

	const botNames = new Map<string, string>(bots.map((b) => [b.slug, b.name]));

	const loadRuns = useCallback(
		(opts: { bot: string; errors: boolean; cursor?: string; append?: boolean }) => {
			const seq = ++loadSeqRef.current;
			if (opts.append) {
				setLoading(false);
				setLoadingMore(true);
			} else {
				setLoadingMore(false);
				setLoading(true);
			}
			setListError(undefined);
			return traceApi
				.list({
					limit: PAGE_LIMIT,
					...(opts.bot ? { bot: opts.bot } : {}),
					...(opts.errors ? { errors: true } : {}),
					...(opts.cursor ? { cursor: opts.cursor } : {}),
				})
				.then((page) => {
					if (seq !== loadSeqRef.current) return;
					setCorrupt(page.corrupt);
					setCursor(page.cursor);
					if (opts.append) {
						setRuns((prev) => {
							const seen = new Set(prev.map((r) => r.traceId));
							const next = [...prev];
							for (const run of page.runs) {
								if (!seen.has(run.traceId)) next.push(run);
							}
							return next;
						});
					} else {
						setRuns(page.runs);
					}
				})
				.catch((cause: unknown) => {
					if (seq !== loadSeqRef.current) return;
					if (cause instanceof UnauthorizedError) onUnauthorized();
					else setListError(cause instanceof Error ? cause.message : String(cause));
				})
				.finally(() => {
					if (seq !== loadSeqRef.current) return;
					setLoading(false);
					setLoadingMore(false);
				});
		},
		[onUnauthorized],
	);

	useEffect(() => {
		if (initial) return;
		let alive = true;
		void api
			.bots()
			.then((list: BotInfo[]) => {
				if (alive) setBots(list.map((b) => ({ slug: b.slug, name: b.name })));
			})
			.catch((cause: unknown) => {
				if (alive && cause instanceof UnauthorizedError) onUnauthorized();
			});
		return () => {
			alive = false;
		};
	}, [initial, onUnauthorized]);

	useEffect(() => {
		if (initial) return;
		void loadRuns({ bot: botFilter, errors: errorsOnly });
	}, [initial, botFilter, errorsOnly, loadRuns]);

	const openTrace = useCallback(
		(traceId: string) => {
			setExpandedId(traceId);
			setDetailError(undefined);
			if (details[traceId]) return;
			setDetailLoading(traceId);
			void traceApi
				.detail(traceId)
				.then((res) => {
					if (res.corrupt) {
						setCorrupt(res.corrupt);
						return;
					}
					if (!res.run) return;
					const run = res.run;
					setDetails((prev) => ({ ...prev, [traceId]: run }));
					setRuns((prev) => (prev.some((r) => r.traceId === traceId) ? prev : [run, ...prev]));
				})
				.catch((cause: unknown) => {
					if (cause instanceof UnauthorizedError) onUnauthorized();
					else {
						const msg = cause instanceof Error ? cause.message : String(cause);
						setDetailError(msg);
						if (!runsRef.current.some((r) => r.traceId === traceId)) setListError(msg);
					}
				})
				.finally(() => {
					setDetailLoading((cur) => (cur === traceId ? undefined : cur));
				});
		},
		[details, onUnauthorized],
	);

	const toggleSwitch = () => {
		if (!config || toggling) return;
		setToggling(true);
		setToggleError(undefined);
		void traceApi
			.setEnabled(!config.enabled)
			.then((next) => onConfigChange(next))
			.catch((cause: unknown) => {
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setToggleError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => setToggling(false));
	};

	const toggleRow = (traceId: string) => {
		if (expandedId === traceId) {
			setExpandedId(undefined);
			return;
		}
		openTrace(traceId);
	};

	return (
		<div className="trace-panel">
			<div className="trace-switch-row">
				<div className="trace-switch-copy">
					<span className="setting-label">{tr("Record runs")}</span>
					{config ? <p className="hint trace-status-text">{traceStatusSentence(config)}</p> : null}
				</div>
				<button
					type="button"
					role="switch"
					className={config?.enabled ? "switch on bare" : "switch bare"}
					aria-checked={config?.enabled ?? false}
					aria-label={tr("Record runs")}
					disabled={!config || toggling}
					onClick={toggleSwitch}
				>
					<span className="switch-track" aria-hidden="true">
						<span className="switch-knob" />
					</span>
				</button>
			</div>

			{toggleError ? (
				<Alert message={tr("Couldn't update recording.")} details={toggleError} live />
			) : null}
			{corrupt ? <Alert message={corrupt} live /> : null}
			{listError ? (
				<Alert
					message={tr("Couldn't load recorded runs.")}
					details={listError}
					action={{
						label: tr("Retry"),
						onClick: () => void loadRuns({ bot: botFilter, errors: errorsOnly }),
					}}
					live
				/>
			) : null}

			<div className="trace-filters">
				<label className="trace-filter-bot">
					<span className="sr-only">{tr("Filter by bot")}</span>
					<select
						value={botFilter}
						aria-label={tr("Filter by bot")}
						onChange={(event) => {
							setExpandedId(undefined);
							setBotFilter(event.currentTarget.value);
						}}
					>
						<option value="">{tr("All bots")}</option>
						{bots.map((b) => (
							<option key={b.slug} value={b.slug}>
								{b.name}
							</option>
						))}
					</select>
				</label>
				<label className="trace-filter-errors">
					<input
						type="checkbox"
						checked={errorsOnly}
						onChange={(event) => {
							setExpandedId(undefined);
							setErrorsOnly(event.currentTarget.checked);
						}}
					/>
					<span>{tr("Only runs that failed")}</span>
				</label>
				<button
					type="button"
					className="ghost trace-refresh"
					disabled={loading}
					onClick={() => {
						setDetails({});
						void loadRuns({ bot: botFilter, errors: errorsOnly });
					}}
				>
					{tr("Refresh")}
				</button>
			</div>

			{loading ? (
				<p className="hint trace-empty">{tr("Loading runs…")}</p>
			) : runs.length === 0 ? (
				<p className="hint trace-empty">{tr("No recorded runs yet.")}</p>
			) : (
				<ul className="trace-list">
					{runs.map((run) => {
						const isOpen = expandedId === run.traceId;
						const detail = details[run.traceId];
						const cost = formatTraceCost(run.cost);
						const usage =
							run.requests > 0
								? `${trPlural(run.requests, "{n} request", "{n} requests")} · out ${formatTraceTokens(run.output)}${cost ? ` · ${cost}` : ""}`
								: "";
						return (
							<li key={run.traceId} className="trace-row">
								<button
									type="button"
									className="trace-row-btn"
									aria-expanded={isOpen}
									onClick={() => toggleRow(run.traceId)}
								>
									<span className="trace-row-main">
										<span className="trace-row-bot">{botLabel(run.bot, botNames)}</span>
										<span className="trace-row-woke hint">{run.woke}</span>
									</span>
									<span className="trace-row-meta hint">
										<span
											className={
												run.outcome === "error"
													? "trace-outcome trace-outcome-error"
													: "trace-outcome"
											}
										>
											{formatTraceOutcome(run.outcome)}
										</span>
										<span>{formatTraceDuration(run.durationMs)}</span>
										{formatTraceTime(run.startedMs) ? (
											<span>{formatTraceTime(run.startedMs)}</span>
										) : null}
									</span>
								</button>
								{isOpen ? (
									<div className="trace-detail">
										{usage ? <p className="hint trace-usage">{usage}</p> : null}
										{detailLoading === run.traceId ? (
											<p className="hint trace-empty">{tr("Loading steps…")}</p>
										) : detailError && !detail ? (
											<Alert message={tr("Couldn't load steps.")} details={detailError} live />
										) : detail ? (
											<>
												<HandoffRow
													linkedFrom={detail.linkedFrom}
													linkedTo={detail.linkedTo}
													botNames={botNames}
													onOpenTrace={openTrace}
												/>
												{detail.steps.length === 0 ? (
													<p className="hint trace-empty">{tr("No step details recorded.")}</p>
												) : (
													<ol className="trace-steps">
														{(() => {
															const seen = new Map<string, number>();
															return detail.steps.map((step) => {
																const base = `${run.traceId}-${step.offsetMs}-${step.durationMs}-${step.depth}-${step.label}`;
																const n = seen.get(base) ?? 0;
																seen.set(base, n + 1);
																return (
																	<StepRow
																		key={`${base}-${n}`}
																		step={step}
																		totalMs={detail.durationMs}
																	/>
																);
															});
														})()}
													</ol>
												)}
											</>
										) : null}
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			)}

			{cursor ? (
				<div className="trace-more">
					<button
						type="button"
						className="ghost"
						disabled={loading || loadingMore}
						onClick={() =>
							void loadRuns({ bot: botFilter, errors: errorsOnly, cursor, append: true })
						}
					>
						{loadingMore ? tr("Loading…") : tr("Load older")}
					</button>
				</div>
			) : null}
		</div>
	);
}
