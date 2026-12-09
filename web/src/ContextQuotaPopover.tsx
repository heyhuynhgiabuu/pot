// Lazy-loaded Composer popover showing honest Context Window, provider Quota/Spend, and Computer status (Pot UI v5 Slice 3).
import { type RefObject, useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type BotContextInfo, UnauthorizedError } from "./api.ts";
import { contextBarGeometry, contextHeadline, formatTokenCount } from "./context-words.ts";
import { dateLocale, tr, trPlural } from "./i18n.ts";

const POLL_MS = 2000;

function makeRequestId(): string {
	return `compact-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function levelFor(pct: number, reached?: boolean, warned?: boolean): "ok" | "warn" | "bad" {
	if (reached || pct >= 90) return "bad";
	if (warned || pct >= 70) return "warn";
	return "ok";
}

function formatUsd(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

function formatResetDate(resetsOn: string): string {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(resetsOn)) return resetsOn;
	const date = new Date(`${resetsOn}T00:00:00Z`);
	if (Number.isNaN(date.getTime())) return resetsOn;
	return date.toLocaleDateString(dateLocale(), {
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	});
}

function formatCountdown(resetAt: number, nowMs: number): string {
	if (resetAt <= nowMs) return tr("Resets soon");
	const mins = Math.ceil((resetAt - nowMs) / 60_000);
	if (mins < 60) return tr("Resets in {m}m", { m: mins });
	if (mins < 24 * 60) {
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return m > 0 ? tr("Resets in {h}h {m}m", { h, m }) : tr("Resets in {h}h", { h });
	}
	const d = Math.floor(mins / (24 * 60));
	const h = Math.floor((mins % (24 * 60)) / 60);
	return h > 0 ? tr("Resets in {d}d {h}h", { d, h }) : tr("Resets in {d}d", { d });
}

function QuotaBar(props: { pct: number; level: "ok" | "warn" | "bad" }) {
	const width = Math.min(200, Math.max(0, Math.round((props.pct / 100) * 200)));
	return (
		<svg
			className="quota-bar"
			data-level={props.level}
			viewBox="0 0 200 6"
			preserveAspectRatio="none"
			aria-hidden="true"
		>
			<rect className="quota-bar-track" x="0" y="0" width="200" height="6" rx="3" />
			{width > 0 ? (
				<rect className="quota-bar-fill" x="0" y="0" width={width} height="6" rx="3" />
			) : null}
		</svg>
	);
}

function windowLabel(label: "5h" | "weekly" | "requests" | "tokens"): string {
	switch (label) {
		case "5h":
			return tr("5-hour limit");
		case "weekly":
			return tr("Weekly limit");
		case "requests":
			return tr("Requests limit");
		case "tokens":
			return tr("Tokens limit");
	}
}

function computerStatusLabel(status: NonNullable<BotContextInfo["computerStatus"]>): string {
	switch (status) {
		case "awake":
			return tr("Awake");
		case "asleep":
			return tr("Asleep");
		case "none":
			return tr("On this computer");
	}
}

/** Lazy disclosure popover for Context Window, provider Quota/Spend, and Computer status. */
export function ContextQuotaPopover(props: {
	slug: string;
	info: BotContextInfo | undefined;
	anchorRef: RefObject<HTMLButtonElement | null>;
	onUpdated: (info: BotContextInfo) => void;
	onClose: (restoreFocus: boolean) => void;
	onUnauthorized: () => void;
}) {
	const { slug, info, anchorRef, onUpdated, onClose, onUnauthorized } = props;
	const panelRef = useRef<HTMLElement>(null);
	const [loading, setLoading] = useState(!info);
	const [error, setError] = useState<string | undefined>();
	const [submitting, setSubmitting] = useState(false);
	const [actionError, setActionError] = useState<string | undefined>();
	const [finished, setFinished] = useState(false);
	const wasCompacting = useRef(false);

	// Refresh context/quota/computer status when the popover opens.
	useEffect(() => {
		let alive = true;
		setError(undefined);
		void api
			.botContext(slug)
			.then((fresh) => {
				if (alive) onUpdated(fresh);
			})
			.catch((cause: unknown) => {
				if (!alive) return;
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [slug, onUpdated, onUnauthorized]);

	// Escape closes and restores focus to the trigger ring; outside pointerdown dismisses without stealing focus.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			onClose(true);
		};
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
			onClose(false);
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("pointerdown", onPointerDown, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("pointerdown", onPointerDown, true);
		};
	}, [anchorRef, onClose]);

	useEffect(() => {
		if (info?.compacting) {
			wasCompacting.current = true;
			setFinished(false);
		} else if (wasCompacting.current && info && !info.compactionError) {
			wasCompacting.current = false;
			setFinished(true);
		}
	}, [info]);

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

	const geom = info ? contextBarGeometry(info) : undefined;
	const busy = submitting || Boolean(info?.compacting);
	const modelLabel = info?.model ? `${info.model.provider}/${info.model.modelId}` : tr("No model");
	const hasQuotaWindows =
		info?.billing === "plan" && info.quota !== undefined && info.quota.windows.length > 0;
	const planTitle =
		info?.planLabel || info?.providerLabel || info?.model?.provider || tr("Plan usage");
	const nowMs = Date.now();

	return (
		<section
			ref={panelRef}
			id="context-quota-popover"
			className="context-quota-popover"
			aria-label={tr("Context and usage")}
		>
			{loading && !info ? (
				<p className="quiet cq-loading">{tr("Checking chat length…")}</p>
			) : error && !info ? (
				<Alert message={tr("Couldn't load chat length.")} details={error} live />
			) : info ? (
				<>
					<div className="cq-section">
						<div className="cq-head">
							<span className="cq-title">{tr("Context window")}</span>
							{geom ? (
								<span className="cq-pct tnum">{tr("{pct}% used", { pct: geom.pct })}</span>
							) : null}
						</div>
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
									<line
										className="context-bar-tick"
										x1={geom.autoX}
										y1="0"
										x2={geom.autoX}
										y2="8"
									/>
								) : null}
							</svg>
						) : null}
						<p className="cq-headline">{contextHeadline(info)}</p>
						<div className="cq-meta quiet">
							<span className="cq-model">{modelLabel}</span>
							<span>
								{trPlural(info.messages, "{n} message in context", "{n} messages in context")}
							</span>
						</div>
						{info.canCompact || busy ? (
							<div className="cq-actions">
								<button
									type="button"
									className="ghost small"
									disabled={busy || !info.canCompact}
									onClick={() => void compactNow()}
								>
									{tr("Compact now")}
								</button>
								{busy ? (
									<span className="quiet cq-hint">{tr("Summarizing earlier messages…")}</span>
								) : null}
							</div>
						) : null}
						{finished ? (
							<p className="quiet cq-status" role="status">
								{tr("Summarized. Earlier messages stay in your chat history.")}
							</p>
						) : null}
						{actionError ? <Alert message={actionError} live /> : null}
						{info.compactionError ? <Alert message={info.compactionError} live /> : null}
					</div>

					{info.billing === "plan" ? (
						<div className="cq-section cq-divider">
							<div className="cq-head">
								<span className="cq-title">{planTitle}</span>
							</div>
							{hasQuotaWindows && info.quota ? (
								<div className="cq-windows">
									{info.quota.windows.map((win) => {
										const left = Math.max(0, Math.round(100 - win.usedPercent));
										return (
											<div className="cq-row" key={win.label}>
												<div className="cq-row-head">
													<span>{windowLabel(win.label)}</span>
													<span className="tnum">{tr("{pct}% left", { pct: left })}</span>
												</div>
												<QuotaBar pct={win.usedPercent} level={levelFor(win.usedPercent)} />
												{win.resetAt !== undefined ? (
													<span className="cq-sub quiet">
														{formatCountdown(win.resetAt, nowMs)}
													</span>
												) : null}
											</div>
										);
									})}
								</div>
							) : (
								<div className="cq-plan-usage">
									<p className="cq-plan-badge">{tr("Included in your plan")}</p>
									{info.planUsage && info.planUsage.calls > 0 ? (
										<p className="cq-sub quiet">
											{tr("{tokens} tokens · {calls} calls this week", {
												tokens: formatTokenCount(info.planUsage.tokens),
												calls: info.planUsage.calls,
											})}
										</p>
									) : null}
									<p className="cq-sub quiet">
										{tr("Limits appear once observed from responses.")}
									</p>
								</div>
							)}
						</div>
					) : info.billing === "api" && info.spend ? (
						<div className="cq-section cq-divider">
							<div className="cq-head">
								<span className="cq-title">{tr("API spend")}</span>
							</div>
							<div className="cq-windows">
								<div className="cq-row">
									<div className="cq-row-head">
										<span>{tr("Bot weekly spend")}</span>
										<span className="tnum">
											{info.spend.botWeekly.weeklyUsd !== null
												? tr("{spent} of {limit}", {
														spent: formatUsd(info.spend.botWeekly.spent),
														limit: formatUsd(info.spend.botWeekly.weeklyUsd),
													})
												: tr("{spent} this week · No limit", {
														spent: formatUsd(info.spend.botWeekly.spent),
													})}
										</span>
									</div>
									{info.spend.botWeekly.weeklyUsd !== null && info.spend.botWeekly.weeklyUsd > 0 ? (
										<QuotaBar
											pct={(info.spend.botWeekly.spent / info.spend.botWeekly.weeklyUsd) * 100}
											level={levelFor(
												(info.spend.botWeekly.spent / info.spend.botWeekly.weeklyUsd) * 100,
												info.spend.botWeekly.reached,
												info.spend.botWeekly.warned,
											)}
										/>
									) : null}
									<span className="cq-sub quiet">
										{tr("Resets {date}", {
											date: formatResetDate(info.spend.botWeekly.resetsOn),
										})}
									</span>
								</div>
								<div className="cq-row">
									<div className="cq-row-head">
										<span>{tr("Workspace monthly spend")}</span>
										<span className="tnum">
											{info.spend.monthly.monthlyUsd !== null
												? tr("{spent} of {limit}", {
														spent: formatUsd(info.spend.monthly.spent),
														limit: formatUsd(info.spend.monthly.monthlyUsd),
													})
												: tr("{spent} this month · No limit", {
														spent: formatUsd(info.spend.monthly.spent),
													})}
										</span>
									</div>
									{info.spend.monthly.monthlyUsd !== null && info.spend.monthly.monthlyUsd > 0 ? (
										<QuotaBar
											pct={(info.spend.monthly.spent / info.spend.monthly.monthlyUsd) * 100}
											level={levelFor(
												(info.spend.monthly.spent / info.spend.monthly.monthlyUsd) * 100,
												info.spend.monthly.reached,
												info.spend.monthly.warned,
											)}
										/>
									) : null}
									<span className="cq-sub quiet">
										{tr("Resets {date}", {
											date: formatResetDate(info.spend.monthly.resetsOn),
										})}
									</span>
								</div>
							</div>
						</div>
					) : null}

					<div className="cq-foot cq-divider">
						<span className="cq-computer quiet">
							{info.computerStatus
								? `${tr("Bot's computer")}: ${computerStatusLabel(info.computerStatus)}`
								: ""}
						</span>
						<button
							type="button"
							className="link cq-usage-link"
							onClick={() => {
								onClose(false);
								window.location.hash = "#/settings/usage";
							}}
						>
							{tr("Usage settings")} ›
						</button>
					</div>
				</>
			) : null}
		</section>
	);
}
