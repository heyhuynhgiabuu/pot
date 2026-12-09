// Lazy Context Compaction panel inside a bot's Settings page (docs/tech-layer-design.md Slice 2).
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotContextInfo, UnauthorizedError } from "./api.ts";
import { contextBarGeometry, contextHeadline, lastSummarizedText } from "./context-words.ts";
import { tr, trPlural } from "./i18n.ts";

const POLL_MS = 2000;

function makeRequestId(): string {
	return `compact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Opened panel body for "Chat length": honest context bar, metadata, and manual "Compact now". */
export function ContextPanel(props: {
	slug: string;
	info: BotContextInfo | undefined;
	loading: boolean;
	error: string | undefined;
	onUpdated: (info: BotContextInfo) => void;
	onUnauthorized: () => void;
}) {
	const { slug, info, loading, error, onUpdated, onUnauthorized } = props;
	const [submitting, setSubmitting] = useState(false);
	const [actionError, setActionError] = useState<string | undefined>();
	const [finished, setFinished] = useState(false);
	const wasCompacting = useRef(false);

	// Track transition from compacting -> idle to announce completion cleanly.
	useEffect(() => {
		if (info?.compacting) {
			wasCompacting.current = true;
			setFinished(false);
		} else if (wasCompacting.current && info && !info.compactionError) {
			wasCompacting.current = false;
			setFinished(true);
		}
	}, [info]);

	// Poll every 2s while compacting and the fold is open.
	useEffect(() => {
		if (!info?.compacting) return;
		let alive = true;
		const timer = setInterval(() => {
			void api
				.botContext(slug)
				.then((fresh) => {
					if (alive) onUpdated(fresh);
				})
				.catch((cause: unknown) => {
					if (!alive) return;
					if (cause instanceof UnauthorizedError) onUnauthorized();
				});
		}, POLL_MS);
		return () => {
			alive = false;
			clearInterval(timer);
		};
	}, [slug, info?.compacting, onUpdated, onUnauthorized]);

	const compactNow = async (): Promise<void> => {
		setSubmitting(true);
		setActionError(undefined);
		setFinished(false);
		try {
			const reply = await api.compactBot(slug, makeRequestId());
			if (reply.status === "started" || reply.status === "running") {
				wasCompacting.current = true;
			}
			const fresh = await api.botContext(slug);
			onUpdated(fresh);
			if (reply.status === "done" && !fresh.compacting && !fresh.compactionError) {
				setFinished(true);
			}
		} catch (cause) {
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSubmitting(false);
		}
	};

	if (loading && !info) {
		return <p className="quiet context-loading">{tr("Checking chat length…")}</p>;
	}
	if (error && !info) {
		return <Alert message={tr("Couldn't load chat length.")} details={error} live />;
	}
	if (!info) return null;

	const geom = contextBarGeometry(info);
	const headline = contextHeadline(info);
	const modelLabel = info.model ? `${info.model.provider}/${info.model.modelId}` : tr("No model");
	const msgLabel = trPlural(info.messages, "{n} message in context", "{n} messages in context");
	const busy = submitting || info.compacting;
	const disabled = busy || !info.canCompact;

	return (
		<div className="context-panel">
			{geom ? (
				<svg
					className="context-bar"
					viewBox="0 0 200 8"
					preserveAspectRatio="none"
					role="img"
					aria-label={tr("{pct}% of model context used", { pct: geom.pct })}
				>
					<rect className="context-bar-track" x="0" y="0" width="200" height="8" rx="4" />
					{geom.fillWidth > 0 ? (
						<rect
							className="context-bar-fill"
							x="0"
							y="0"
							width={geom.fillWidth}
							height="8"
							rx="4"
						/>
					) : null}
					{geom.autoX !== undefined ? (
						<line className="context-bar-tick" x1={geom.autoX} y1="0" x2={geom.autoX} y2="8" />
					) : null}
				</svg>
			) : null}
			<p className="context-headline">{headline}</p>
			<div className="context-meta quiet">
				<span>{modelLabel}</span>
				<span>{msgLabel}</span>
				<span>{lastSummarizedText(info.lastCompactedAt)}</span>
			</div>
			<div className="context-actions">
				<button
					type="button"
					className="ghost"
					disabled={disabled}
					onClick={() => void compactNow()}
				>
					{tr("Compact now")}
				</button>
				<span className="quiet context-hint">
					{busy
						? tr("Summarizing earlier messages…")
						: !info.canCompact
							? tr("Not enough earlier messages yet.")
							: tr("Summarizes older messages to make room.")}
				</span>
			</div>
			{finished ? (
				<p className="quiet context-status" role="status">
					{tr("Summarized. Earlier messages stay in your chat history.")}
				</p>
			) : null}
			{actionError ? <Alert message={actionError} live /> : null}
			{info.compactionError ? <Alert message={info.compactionError} live /> : null}
		</div>
	);
}
