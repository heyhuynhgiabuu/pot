// Jobs S5: one card per job, background work in the bot pane, and an expandable read-only transcript.

import { useEffect, useId, useRef, useState } from "react";
import type { RunReceipt } from "../../src/core/run-receipt.ts";
import { Alert } from "./Alert.tsx";
import {
	type ApprovalInfo,
	api,
	type JobInfo,
	type JobTranscript,
	newRequestId,
	UnauthorizedError,
} from "./api.ts";
import { approvalCardId } from "./approvals.ts";
import { dateLocale, tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { activeJob } from "./job-poll.ts";
import { Markdown } from "./markdown.tsx";
import type { Loaded } from "./Panels.tsx";
import { type EntryDto, type LiveDto, mergeEntries } from "./state.ts";
import { openJobStream, type StreamStatus } from "./stream.ts";
import { useNow } from "./Timeline.tsx";
import { codemodeResultSteps, formatDuration } from "./turns.ts";
import { dollars } from "./usage-words.ts";
import { useJobReceipt } from "./useJobs.ts";

const STATUS: Record<JobInfo["status"], string> = {
	queued: "Queued",
	running: "Running",
	"needs-you": "Needs you",
	done: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

/** A routine or job's receipt, collapsed by default. */
export function RunReceiptDetails({ receipt }: { receipt: RunReceipt }) {
	return (
		<details className="work-receipt">
			<summary>{tr("Work receipt")}</summary>
			<ReceiptBody receipt={receipt} heading="h5" />
		</details>
	);
}

type DetailHeading = "h4" | "h5";

function ReceiptBody({
	receipt,
	heading: Heading,
}: {
	receipt: RunReceipt;
	heading: DetailHeading;
}) {
	const { commands, approvals, web, durationMs, costUsd, costKnown } = receipt;
	return (
		<div className="receipt-body">
			{receipt.review ? (
				<p>
					<strong>{tr("Self-check")}</strong> · {receipt.review}
				</p>
			) : null}
			<dl className="receipt-totals">
				<div>
					<dt>{tr("Run time")}</dt>
					<dd>{durationMs ? formatDuration(durationMs) : "0s"}</dd>
				</div>
				<div>
					<dt>{tr("Model cost")}</dt>
					<dd>
						{costKnown
							? dollars(costUsd)
							: costUsd
								? tr("{cost} recorded", { cost: dollars(costUsd) })
								: tr("Unavailable")}
					</dd>
				</div>
			</dl>
			{commands.length ? (
				<section>
					<Heading>{tr("Commands")}</Heading>
					<ul>
						{commands.map(({ name, preview }, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: each occurrence is distinct and the receipt order is fixed
							<li key={index}>
								<strong>{name}</strong> <code>{preview}</code>
							</li>
						))}
					</ul>
				</section>
			) : null}
			{approvals.length ? (
				<section>
					<Heading>{tr("Approvals")}</Heading>
					<ul>
						{approvals.map(({ id, kind, askedAt, status, decidedAt }) => (
							<li key={id}>
								<strong>
									{kind === "egress"
										? tr("Website send")
										: kind === "tool"
											? tr("Connected app")
											: kind}
								</strong>
								{` · ${tr("Asked")} `}
								{shortTime(askedAt)}
								{" · "}
								{status === "pending" ? tr("Waiting for you") : `${status} ${shortTime(decidedAt)}`}
							</li>
						))}
					</ul>
				</section>
			) : null}
			{web.length ? (
				<section>
					<Heading>{tr("Web fetches")}</Heading>
					<ul>
						{web.map(({ host, count }) => (
							<li key={host}>
								{host} <span className="quiet">× {count}</span>
							</li>
						))}
					</ul>
				</section>
			) : null}
		</div>
	);
}

function shortTime(at: number): string {
	return new Date(at).toLocaleTimeString(dateLocale(), { hour: "numeric", minute: "2-digit" });
}

type JobAddress = { slug: string; id: string; onUnauthorized: () => void };

function JobReceipt(props: JobAddress & { active: boolean; heading: DetailHeading }) {
	const state = useJobReceipt(props.slug, props.id, props.active, props.onUnauthorized);
	return (
		<>
			{state.error ? (
				<Alert message={state.error} action={{ label: tr("Retry"), onClick: state.reload }} />
			) : null}
			{state.data ? <ReceiptBody receipt={state.data} heading={props.heading} /> : null}
			{state.loading ? <p className="quiet">{tr("Loading receipt…")}</p> : null}
		</>
	);
}

function parseEventCursor(eventId: string): number {
	return /^\d{1,15}$/.test(eventId) ? Number(eventId) : 0;
}

function advanceCursor(current: number, entries: readonly EntryDto[], eventId: string): number {
	const lastId = entries.at(-1)?.id ?? 0;
	return Math.max(current, lastId, parseEventCursor(eventId));
}

function Transcript({ slug, id, isActive, onUnauthorized }: JobAddress & { isActive: boolean }) {
	const [entries, setEntries] = useState<EntryDto[]>([]);
	const [nextBefore, setNextBefore] = useState<number>();
	const [hasLoaded, setHasLoaded] = useState(false);
	const [live, setLive] = useState<LiveDto>();
	const [streamStatus, setStreamStatus] = useState<StreamStatus>();
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string>();
	const cursorRef = useRef(0);
	const gapGenRef = useRef(0);
	const hasLoadedRef = useRef(false);
	const isActiveRef = useRef(isActive);
	isActiveRef.current = isActive;

	useEffect(() => {
		let mounted = true;
		const fetchPage = async (opts?: { replaceOnGap?: boolean; keepError?: boolean }) => {
			const startGen = gapGenRef.current;
			try {
				const data = await api.jobTranscript(slug, id);
				if (!mounted || gapGenRef.current !== startGen) return;
				setEntries((old) => {
					const merged = mergeEntries(old, data.entries);
					cursorRef.current = Math.max(cursorRef.current, merged.at(-1)?.id ?? 0);
					return merged;
				});
				setNextBefore((old) => (opts?.replaceOnGap ? data.nextBefore : (old ?? data.nextBefore)));
				hasLoadedRef.current = true;
				setHasLoaded(true);
				if (!opts?.replaceOnGap && !opts?.keepError) setError(undefined);
			} catch (reason) {
				if (!mounted || gapGenRef.current !== startGen) return;
				if (reason instanceof UnauthorizedError) onUnauthorized();
				else setError(reason instanceof Error ? reason.message : String(reason));
			} finally {
				if (mounted && gapGenRef.current === startGen) setLoading(false);
			}
		};

		if (!isActive) {
			setLive(undefined);
			setStreamStatus(undefined);
			setLoading(true);
			void fetchPage();
			return () => {
				mounted = false;
			};
		}

		setLoading(true);
		let gotSnapshot = false;
		let initialFailures = 0;
		const stop = openJobStream(slug, id, {
			cursor: () => cursorRef.current,
			shouldReconnect: () => isActiveRef.current,
			onSnapshot: (event, eventId) => {
				if (!mounted) return;
				gotSnapshot = true;
				initialFailures = 0;
				if (event.gap) {
					gapGenRef.current += 1;
					setEntries(() => {
						const merged = mergeEntries([], event.entries);
						cursorRef.current = advanceCursor(0, merged, eventId);
						return merged;
					});
					setNextBefore(event.nextBefore);
					setLive(event.live);
					hasLoadedRef.current = true;
					setHasLoaded(true);
					setLoading(true);
					setError(undefined);
					void fetchPage({ replaceOnGap: true });
					return;
				}
				setEntries((old) => {
					const merged = mergeEntries(old, event.entries);
					cursorRef.current = advanceCursor(cursorRef.current, merged, eventId);
					return merged;
				});
				setNextBefore((old) => (old !== undefined ? old : event.nextBefore));
				setLive(event.live);
				hasLoadedRef.current = true;
				setHasLoaded(true);
				setLoading(false);
				setError(undefined);
			},
			onUpdate: (event, eventId) => {
				if (!mounted) return;
				setEntries((old) => {
					const merged = mergeEntries(old, event.entries);
					cursorRef.current = advanceCursor(cursorRef.current, merged, eventId);
					return merged;
				});
				setLive(event.live);
			},
			onStatus: (status) => {
				if (!mounted) return;
				setStreamStatus(status);
				if (status === "reconnecting" && !gotSnapshot) {
					initialFailures += 1;
					if (initialFailures >= 2 && !hasLoadedRef.current) {
						setError(tr("Live transcript is unavailable. Showing latest messages."));
						void fetchPage({ keepError: true });
					}
				}
			},
			onUnauthorized: () => {
				if (mounted) onUnauthorized();
			},
		});
		return () => {
			mounted = false;
			stop();
		};
	}, [slug, id, isActive, onUnauthorized]);

	const load = async (before?: number) => {
		const startGen = gapGenRef.current;
		setError(undefined);
		setLoading(true);
		try {
			const next = await api.jobTranscript(slug, id, before);
			if (gapGenRef.current !== startGen) return;
			setEntries((old) => {
				const merged = mergeEntries(old, next.entries);
				cursorRef.current = Math.max(cursorRef.current, merged.at(-1)?.id ?? 0);
				return merged;
			});
			setNextBefore((old) => (before === undefined ? (old ?? next.nextBefore) : next.nextBefore));
			hasLoadedRef.current = true;
			setHasLoaded(true);
		} catch (reason) {
			if (gapGenRef.current !== startGen) return;
			if (reason instanceof UnauthorizedError) onUnauthorized();
			else setError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			if (gapGenRef.current === startGen) setLoading(false);
		}
	};

	const streamLabel =
		streamStatus === "live"
			? tr("Live")
			: streamStatus === "reconnecting"
				? tr("Reconnecting…")
				: streamStatus === "connecting"
					? tr("Connecting…")
					: undefined;

	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: the capped transcript must be keyboard-scrollable.
		<section className="job-transcript" aria-label={tr("Job transcript")} tabIndex={0}>
			<div className="job-actions">
				{streamLabel ? (
					<span className="job-live-status" data-status={streamStatus} role="status">
						{streamLabel}
					</span>
				) : null}
				{nextBefore ? (
					<button
						type="button"
						className="ghost small"
						disabled={loading}
						onClick={() => void load(nextBefore)}
					>
						{tr("Load older")}
					</button>
				) : null}
				{!isActive && hasLoaded ? (
					<button
						type="button"
						className="ghost small"
						disabled={loading}
						onClick={() => void load()}
					>
						{tr("Refresh transcript")}
					</button>
				) : null}
			</div>
			{error ? <Alert message={error} /> : null}
			{loading && !hasLoaded ? <p className="quiet">{tr("Loading transcript…")}</p> : null}
			{hasLoaded ? (
				<JobTranscriptEntries entries={entries} live={isActive ? live : undefined} />
			) : (
				<ol />
			)}
		</section>
	);
}

/** Render the visible lines of a job transcript page (plus live partial/tool rows while active). */
export function JobTranscriptEntries({
	entries,
	live,
}: Pick<JobTranscript, "entries"> & { live?: LiveDto }) {
	const rows = entries.flatMap((entry) => {
		const id = String(entry.id);
		if (entry.kind === "user" || entry.kind === "assistant")
			return entry.text
				? [
						{
							id,
							label: entry.kind === "assistant" ? tr("Bot") : tr("Instructions"),
							text: entry.text,
						},
					]
				: [];
		if (entry.kind !== "tool") return [];
		if (entry.name !== "codemode") return [{ id, label: entry.name, text: entry.text }];
		return codemodeResultSteps(entry).map((step) => ({
			id: step.key,
			label: step.title,
			text: [step.detail, step.explanation?.text].filter(Boolean).join(" · "),
		}));
	});
	const liveRows: { id: string; label: string; text: string }[] = [];
	if (live?.busy) {
		for (const tool of live.tools) {
			if (tool.name === "codemode") continue;
			liveRows.push({
				id: `live-tool-${tool.callId}`,
				label: tool.name,
				text: tool.status,
			});
		}
		for (const call of live.nested ?? []) {
			liveRows.push({
				id: `live-nested-${call.id}`,
				label: call.app,
				text: [call.verb, call.object, call.subject, call.status].filter(Boolean).join(" · "),
			});
		}
		if (live.partial) {
			liveRows.push({
				id: "live-partial",
				label: tr("Bot"),
				text: live.partial,
			});
		}
	}
	return (
		<>
			{!rows.length && !liveRows.length ? <p className="quiet">{tr("No messages yet.")}</p> : null}
			<ol>
				{rows.map((row) => (
					<li key={row.id}>
						<strong>{row.label}</strong>
						<p>{row.text}</p>
					</li>
				))}
				{liveRows.map((row) => (
					<li key={row.id} className="job-transcript-live">
						<strong>{row.label}</strong>
						<p>{row.text}</p>
					</li>
				))}
			</ol>
		</>
	);
}

/** One inline card, or an expanded history row for a run without a visible chat card. */
export function JobCard(props: {
	slug: string;
	id?: string;
	entry?: number;
	title: string;
	status: string;
	summary: string;
	job?: JobInfo;
	lookup?: boolean;
	nested?: boolean;
	approvalTarget?: string;
	onJumpToApproval?: () => void;
	onRefresh?: () => void;
	onUnauthorized: () => void;
}) {
	const { slug, id, entry, onRefresh, onUnauthorized, approvalTarget, onJumpToApproval } = props;
	const heading = useId();
	const messageLabel = useId();
	const Title = props.nested ? "h4" : "h3";
	const Detail = props.nested ? "h5" : "h4";
	const [loaded, setLoaded] = useState<JobInfo>();
	const [stopped, setStopped] = useState<JobInfo>();
	const [form, setForm] = useState(false);
	const followToggle = useRef<HTMLButtonElement>(null);
	const [message, setMessage] = useState("");
	const request = useRef<string | undefined>(undefined);
	const [receipt, setReceipt] = useState(false);
	const [transcript, setTranscript] = useState(false);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const lookup = props.lookup;
	useEffect(() => {
		if (!id || !lookup) return;
		let mounted = true;
		void api.job(slug, id).then(
			(job) => {
				if (mounted) setLoaded(job);
			},
			(reason: unknown) => {
				if (mounted && reason instanceof UnauthorizedError) onUnauthorized();
			},
		);
		return () => {
			mounted = false;
		};
	}, [id, lookup, onUnauthorized, slug]);
	const current = props.job ?? loaded;
	const job = stopped && (!current || activeJob(current.status)) ? stopped : current;
	const fetchedStatus = job?.status ?? props.status;
	const status =
		activeJob(fetchedStatus) && !activeJob(props.status) ? props.status : fetchedStatus;
	const isActive = activeJob(status);
	const now = useNow(isActive);
	const start = job?.startedAt || job?.createdAt;
	const shown =
		job?.summary || props.summary || (status === "cancelled" ? tr("Job cancelled.") : "");
	const jobAddress = id ? { slug, id, onUnauthorized } : undefined;
	const closeFollowUp = () => {
		setForm(false);
		requestAnimationFrame(() => followToggle.current?.focus());
	};
	const act = async (work: () => Promise<void>) => {
		setNotice("");
		setError("");
		setBusy(true);
		try {
			await work();
			onRefresh?.();
		} catch (reason) {
			if (reason instanceof UnauthorizedError) onUnauthorized();
			else setError(reason instanceof Error ? reason.message : String(reason));
		} finally {
			setBusy(false);
		}
	};
	return (
		<article
			className="job-card"
			aria-labelledby={heading}
			id={entry ? `job-card-${entry}` : undefined}
			tabIndex={entry ? -1 : undefined}
		>
			<header className="job-card-head">
				<span className="job-card-icon" aria-hidden="true">
					<Icon name="clock" size={20} />
				</span>
				<div>
					<Title id={heading}>{job?.title ?? props.title}</Title>
					<div className="job-card-meta">
						<JobStatus status={status} />
						{start ? (
							<span>
								{tr("{duration} elapsed", {
									duration: formatDuration((job?.endedAt || now) - start),
								})}
							</span>
						) : null}
						{job?.model ? (
							<span className="job-model" title={`${job.model.provider}/${job.model.modelId}`}>
								{job.model.modelId}
							</span>
						) : null}
					</div>
				</div>
			</header>
			{shown ? (
				<div className="job-summary">
					<Markdown text={shown} />
				</div>
			) : null}
			{status === "needs-you" ? (
				approvalTarget ? (
					<button
						type="button"
						className="ghost small job-approval-jump"
						aria-controls={approvalTarget}
						onClick={() => {
							onJumpToApproval?.();
							requestAnimationFrame(() => {
								const target = document.getElementById(approvalTarget);
								target?.scrollIntoView({ block: "center" });
								target?.focus({ preventScroll: true });
							});
						}}
					>
						{tr("View approval")}
					</button>
				) : (
					<p className="job-summary">{tr("Waiting for your approval in this chat.")}</p>
				)
			) : null}
			{job?.checkIns.length ? (
				<section className="job-checkins" aria-label={tr("Check-ins")}>
					<Detail>{tr("Check-ins")}</Detail>
					<ol>
						{job.checkIns.map(({ at, note }) => (
							<li key={at}>
								<time dateTime={new Date(at).toISOString()}>{shortTime(at)}</time>
								<span>{note}</span>
							</li>
						))}
					</ol>
				</section>
			) : null}
			{jobAddress && job ? (
				<>
					<div className="job-actions">
						{isActive ? (
							<button
								type="button"
								className="ghost small job-stop"
								disabled={busy}
								onClick={() =>
									void act(async () => {
										setStopped(await api.stopJob(slug, job.id));
										setForm(false);
									})
								}
							>
								{tr("Stop")}
							</button>
						) : null}
						{status === "running" ? (
							<button
								type="button"
								className="ghost small"
								aria-expanded={form}
								disabled={busy}
								ref={followToggle}
								onClick={() => setForm(!form)}
							>
								{tr("Follow up")}
							</button>
						) : null}
						{job.hasTranscript ? (
							<button
								type="button"
								className="ghost small"
								aria-expanded={transcript}
								onClick={() => setTranscript(!transcript)}
							>
								{transcript ? tr("Close transcript") : tr("Open transcript")}
							</button>
						) : null}
					</div>
					{form && status === "running" ? (
						<form
							className="job-follow-up"
							onSubmit={(event) => {
								event.preventDefault();
								if (busy || !message.trim()) return;
								request.current ??= newRequestId();
								const requestId = request.current;
								void act(async () => {
									await api.followUpJob(slug, job.id, message, requestId);
									setMessage("");
									request.current = undefined;
									closeFollowUp();
									setNotice(tr("Follow-up sent."));
								});
							}}
						>
							<label htmlFor={messageLabel}>{tr("Follow-up instructions")}</label>
							<textarea
								id={messageLabel}
								required
								maxLength={16000}
								rows={3}
								disabled={busy}
								value={message}
								onChange={(event) => {
									request.current = undefined;
									setMessage(event.currentTarget.value);
								}}
							/>
							<div className="job-actions">
								<button className="primary small" type="submit" disabled={busy || !message.trim()}>
									{tr("Send follow-up")}
								</button>
								<button
									className="ghost small"
									type="button"
									disabled={busy}
									onClick={closeFollowUp}
								>
									{tr("Cancel")}
								</button>
							</div>
						</form>
					) : null}
					{transcript ? <Transcript {...jobAddress} isActive={isActive} /> : null}
					<details
						className="work-receipt"
						onToggle={(event) => setReceipt(event.currentTarget.open)}
					>
						<summary>{tr("Work receipt")}</summary>
						{receipt ? <JobReceipt {...jobAddress} active={isActive} heading={Detail} /> : null}
					</details>
				</>
			) : null}
			{notice ? <p role="status">{notice}</p> : null}
			{error ? <Alert message={error} live /> : null}
		</article>
	);
}

function JobStatus({ status }: { status: string }) {
	const label = STATUS[status as JobInfo["status"]];
	return (
		<span className="job-status" data-status={status}>
			{label ? tr(label) : status}
		</span>
	);
}

/** The selected bot's active jobs and up to fifty recent ones. */
export function JobsPanel(props: {
	slug: string;
	state: Loaded<JobInfo[]>;
	chatCards?: ReadonlyMap<string, number>;
	pending?: readonly ApprovalInfo[];
	onJobsChanged?: () => void;
	onJumpToApproval?: () => void;
	onOpenJob?: (id: number) => void;
	onUnauthorized: () => void;
}) {
	const { slug, state, onOpenJob, onUnauthorized } = props;
	const jobs = state.data;
	const active = jobs?.filter((job) => activeJob(job.status)) ?? [];
	const recent = jobs?.filter((job) => !activeJob(job.status)).slice(0, 50) ?? [];
	const group = (label: string, rows: JobInfo[]) =>
		rows.length ? (
			<div className="jobs-group">
				<h3>{label}</h3>
				<ul>
					{rows.map((job) => {
						const entry = props.chatCards?.get(job.id);
						const approval = props.pending?.find(
							(card) => card.bot === slug && card.jobId === job.id && card.status === "pending",
						);
						const row = (
							<span className="jobs-row">
								<strong>{job.title}</strong>
								<JobStatus status={job.status} />
							</span>
						);
						return (
							<li key={job.id}>
								{entry && !job.quiet && onOpenJob ? (
									<button type="button" className="jobs-link" onClick={() => onOpenJob(entry)}>
										{row}
									</button>
								) : (
									<details>
										<summary>{row}</summary>
										<JobCard
											slug={slug}
											id={job.id}
											job={job}
											nested
											title={job.title}
											status={job.status}
											summary={job.summary}
											onUnauthorized={onUnauthorized}
											approvalTarget={approval && approvalCardId(approval)}
											onJumpToApproval={props.onJumpToApproval}
											onRefresh={props.onJobsChanged ?? state.reload}
										/>
									</details>
								)}
							</li>
						);
					})}
				</ul>
			</div>
		) : null;
	return (
		<section className="jobs-panel" aria-label={tr("Jobs")}>
			{state.error ? <Alert message={tr("Couldn't load jobs.")} details={state.error} /> : null}
			{!jobs && state.loading ? <p className="quiet">{tr("Loading jobs…")}</p> : null}
			{jobs?.length === 0 ? <p className="quiet">{tr("No background jobs yet.")}</p> : null}
			{group(tr("Active"), active)}
			{group(tr("Recent"), recent)}
		</section>
	);
}
