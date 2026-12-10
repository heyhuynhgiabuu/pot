// Settings › Computer's Secure access card (docs/secure-access-design.md S4 + QR sign-in): one Start/Stop control,
// plain copy per state, Copy, "Show QR code", and "Open on this computer" while on (from loopback), one-time QR
// sign-in code inline with auto-hide and visibility/unmount clearing, an urgent plain warning while exposed, and light
// polling while visible.
import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { api, type SecureAccessInfo } from "./api.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";
import {
	copySecureAddress,
	createSecureAccessController,
	isClientLoopback,
	type QrAnnouncement,
	type QrSvgData,
	SECURE_ACCESS_POLL_MS,
	type SecureAccessController,
	secureAccessView,
	stateAnnouncement,
} from "./secure-access.ts";

const DEFAULT_CLIENT = {
	get: api.secureAccess,
	on: api.secureAccessOn,
	off: api.secureAccessOff,
	handoff: api.secureAccessHandoff,
};

const ROW_LABEL = "Reach Pot from your other devices";

/** Presentational view of Secure access; exported so SSR tests can render every state directly. */
export function SecureAccessViewCard(props: {
	reply: SecureAccessInfo | undefined;
	busy?: boolean;
	qrBusy?: boolean;
	error?: string;
	copied?: boolean;
	tokenCopied?: boolean;
	loopback?: boolean;
	qrSvg?: QrSvgData;
	qrAnnouncement?: QrAnnouncement;
	startButtonRef?: React.RefObject<HTMLButtonElement | null>;
	stopButtonRef?: React.RefObject<HTMLButtonElement | null>;
	statusTextRef?: React.RefObject<HTMLElement | null>;
	showQrButtonRef?: React.RefObject<HTMLButtonElement | null>;
	hideQrButtonRef?: React.RefObject<HTMLButtonElement | null>;
	qrPanelRef?: React.RefObject<HTMLDivElement | null>;
	onStart?: () => void;
	onStop?: () => void;
	onCopy?: () => void;
	onOpenHere?: () => void;
	onShowQr?: () => void;
	onCopyToken?: () => void;
	onNewCode?: () => void;
	onHideQr?: () => void;
}) {
	const {
		reply,
		busy = false,
		qrBusy = false,
		error,
		copied = false,
		tokenCopied = false,
		loopback = true,
		qrAnnouncement,
		startButtonRef,
		stopButtonRef,
		statusTextRef,
		showQrButtonRef,
		hideQrButtonRef,
		qrPanelRef,
		onStart,
		onStop,
		onCopy,
		onOpenHere,
		onShowQr,
		onCopyToken,
		onNewCode,
		onHideQr,
	} = props;

	const view = reply === undefined ? undefined : secureAccessView(reply);
	const qrSvg = view?.state === "on" && view.address ? props.qrSvg : undefined;

	if (reply === undefined) {
		return (
			<SettingGroup id="secure-access" title={tr("Secure access")}>
				<span className="sr-only" role="status" aria-live="polite" data-secure-access-status="" />
				<SettingRow label={tr(ROW_LABEL)}>
					<div className="skeleton line" />
				</SettingRow>
				{error ? <Alert message={error} live /> : null}
			</SettingGroup>
		);
	}

	if (!view) return null;

	const setStatusTextRef = (node: HTMLElement | null): void => {
		if (statusTextRef) statusTextRef.current = node;
	};

	return (
		<SettingGroup id="secure-access" title={tr("Secure access")}>
			<span className="sr-only" role="status" aria-live="polite" data-secure-access-status="">
				{stateAnnouncement(view, qrAnnouncement)}
			</span>

			{view.isWarning ? (
				<div
					className="secure-access-warning"
					ref={view.action ? undefined : setStatusTextRef}
					tabIndex={view.action ? undefined : -1}
				>
					<span className="secure-access-warning-icon" aria-hidden="true">
						<Icon name="alert" size={16} />
					</span>
					<span>{view.copy}</span>
				</div>
			) : null}

			<SettingRow label={tr(ROW_LABEL)}>
				{view.action === "start" ? (
					<button
						key="start"
						ref={startButtonRef}
						type="button"
						className="primary small"
						disabled={busy}
						aria-busy={busy}
						onClick={onStart}
					>
						{tr("Start")}
					</button>
				) : view.action === "stop" ? (
					<button
						key="stop"
						ref={stopButtonRef}
						type="button"
						className="ghost small secure-access-stop"
						disabled={busy}
						aria-busy={busy}
						onClick={onStop}
					>
						{tr("Stop")}
					</button>
				) : (
					<span className="setting-value">{view.statusLabel}</span>
				)}
			</SettingRow>

			{!view.isWarning ? (
				<p
					className="hint secure-access-hint"
					ref={view.action ? undefined : setStatusTextRef}
					tabIndex={view.action ? undefined : -1}
				>
					{view.state === "on" && view.address ? (
						<>
							{view.copy} <span className="secure-access-address">{view.address}</span>
						</>
					) : (
						view.copy
					)}
				</p>
			) : null}

			{view.state === "on" && view.address ? (
				<>
					<div className="secure-access-actions">
						<button type="button" className="ghost small" disabled={busy} onClick={onCopy}>
							{copied ? tr("Copied") : tr("Copy")}
						</button>
						{!qrSvg ? (
							<button
								ref={showQrButtonRef}
								type="button"
								className="primary small"
								disabled={busy}
								aria-disabled={qrBusy || undefined}
								aria-busy={qrBusy}
								onClick={() => {
									if (!qrBusy) onShowQr?.();
								}}
							>
								{tr("Show QR code")}
							</button>
						) : null}
						{loopback ? (
							<button
								type="button"
								className="ghost small"
								disabled={busy || qrBusy}
								onClick={onOpenHere}
							>
								{tr("Open on this computer")}
							</button>
						) : null}
						<span className="sr-only" role="status">
							{copied ? tr("Copied secure address") : tokenCopied ? tr("Copied sign-in token") : ""}
						</span>
					</div>

					{qrSvg ? (
						<div ref={qrPanelRef} className="secure-access-qr">
							<div className="secure-access-qr-frame">
								<svg
									className="secure-access-qr-code"
									role="img"
									aria-label="One-time sign-in QR code"
									shapeRendering="crispEdges"
									viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
									width={qrSvg.sizePx}
									height={qrSvg.sizePx}
								>
									<rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="var(--qr-bg)" />
									<path d={qrSvg.d} fill="var(--qr-fg)" />
								</svg>
							</div>
							<div className="secure-access-qr-body">
								<p className="secure-access-qr-lead">Sign in on your phone</p>
								<p className="secure-access-qr-copy">
									Scan with your phone&apos;s camera. Make sure Tailscale is on and signed in to the
									same network.
								</p>
								<p className="secure-access-qr-note">
									Works once. Hides after 2 minutes. Paste the token if signing in from an installed
									app.
								</p>
								<div className="secure-access-qr-actions">
									<button
										type="button"
										className="ghost small"
										disabled={busy}
										aria-disabled={qrBusy || undefined}
										onClick={() => {
											if (!qrBusy) onCopyToken?.();
										}}
									>
										{tokenCopied ? tr("Copied") : tr("Copy token")}
									</button>
									<button
										type="button"
										className="ghost small"
										disabled={busy}
										aria-disabled={qrBusy || undefined}
										aria-busy={qrBusy}
										onClick={() => {
											if (!qrBusy) onNewCode?.();
										}}
									>
										New code
									</button>
									<button
										ref={hideQrButtonRef}
										type="button"
										className="ghost small"
										disabled={busy}
										onClick={onHideQr}
									>
										Hide
									</button>
								</div>
							</div>
						</div>
					) : null}
				</>
			) : null}

			{error ? <Alert message={error} live /> : null}
		</SettingGroup>
	);
}

/** The Secure access card in Settings › Computer: loads, polls while open and visible, and drives Start/Stop/Open/QR. */
export function SecureAccessGroup({
	onUnauthorized,
	forcedReply,
}: {
	onUnauthorized: () => void;
	/** Test-only override for server rendering; the live page never passes it. */
	forcedReply?: SecureAccessInfo;
}) {
	const [reply, setReply] = useState<SecureAccessInfo | undefined>(forcedReply);
	const [busy, setBusy] = useState(false);
	const [qrBusy, setQrBusy] = useState(false);
	const [qrSvg, setQrSvg] = useState<QrSvgData | undefined>();
	const [qrAnnouncement, setQrAnnouncement] = useState<QrAnnouncement>(undefined);
	const [error, setError] = useState<string | undefined>();
	const [copied, setCopied] = useState(false);
	const [tokenCopied, setTokenCopied] = useState(false);
	const loopback = isClientLoopback(
		typeof window === "undefined" ? undefined : window.location.hostname,
	);
	const controllerRef = useRef<SecureAccessController | null>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const tokenCopyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const startButtonRef = useRef<HTMLButtonElement | null>(null);
	const stopButtonRef = useRef<HTMLButtonElement | null>(null);
	const statusTextRef = useRef<HTMLElement | null>(null);
	const showQrButtonRef = useRef<HTMLButtonElement | null>(null);
	const hideQrButtonRef = useRef<HTMLButtonElement | null>(null);
	const qrPanelRef = useRef<HTMLDivElement | null>(null);
	const pendingToggleFocusRef = useRef(false);
	const focusHideOnShowRef = useRef(false);
	const restoreFocusOnClearRef = useRef(false);
	const mountedRef = useRef(true);
	const onUnauthorizedRef = useRef(onUnauthorized);
	onUnauthorizedRef.current = onUnauthorized;

	useEffect(() => {
		if (busy || !pendingToggleFocusRef.current) return;
		pendingToggleFocusRef.current = false;
		const active = typeof document === "undefined" ? null : document.activeElement;
		if (
			active !== null &&
			active !== document.body &&
			active !== startButtonRef.current &&
			active !== stopButtonRef.current
		) {
			return;
		}
		const action = reply ? secureAccessView(reply)?.action : undefined;
		if (action === "stop") {
			stopButtonRef.current?.focus();
		} else if (action === "start") {
			startButtonRef.current?.focus();
		} else if (reply && secureAccessView(reply)) {
			statusTextRef.current?.focus();
		}
	}, [busy, reply]);

	useEffect(() => {
		if (qrSvg) {
			restoreFocusOnClearRef.current = false;
			if (focusHideOnShowRef.current) {
				focusHideOnShowRef.current = false;
				hideQrButtonRef.current?.focus();
			}
			return;
		}
		if (!qrBusy) {
			focusHideOnShowRef.current = false;
		}
		if (restoreFocusOnClearRef.current) {
			restoreFocusOnClearRef.current = false;
			showQrButtonRef.current?.focus();
		}
	}, [qrSvg, qrBusy]);

	useEffect(() => {
		mountedRef.current = true;
		if (forcedReply !== undefined) {
			return () => {
				mountedRef.current = false;
			};
		}
		let live = true;
		const controller = createSecureAccessController(
			DEFAULT_CLIENT,
			{
				apply: (next) => {
					if (!live) return;
					setReply(next);
					if (next.state !== "on") {
						setQrSvg(undefined);
						setQrAnnouncement(undefined);
					}
				},
				busy: (active) => {
					if (live) setBusy(active);
				},
				qr: (svg, announcement) => {
					if (!live) return;
					if (
						!svg &&
						typeof document !== "undefined" &&
						qrPanelRef.current?.contains(document.activeElement)
					) {
						restoreFocusOnClearRef.current = true;
					}
					setQrSvg(svg);
					setQrAnnouncement(announcement);
					setTokenCopied(false);
					if (tokenCopyTimerRef.current !== undefined) {
						clearTimeout(tokenCopyTimerRef.current);
						tokenCopyTimerRef.current = undefined;
					}
				},
				qrBusy: (active) => {
					if (live) setQrBusy(active);
				},
				error: (message) => {
					if (live) setError(message);
				},
				handoff: (url) => {
					// Same-tab navigation: a popup opened after an await is blocked in Safari.
					if (live && typeof window !== "undefined") window.location.assign(url);
				},
				onUnauthorized: () => {
					if (live) onUnauthorizedRef.current();
				},
			},
			{
				loopback,
				isVisible: () =>
					typeof document === "undefined" ? true : document.visibilityState !== "hidden",
			},
		);
		controllerRef.current = controller;

		let timer: ReturnType<typeof setInterval> | undefined;
		const stopPolling = () => {
			if (timer !== undefined) {
				clearInterval(timer);
				timer = undefined;
			}
		};
		const startPolling = () => {
			if (timer !== undefined || typeof document === "undefined") return;
			if (document.visibilityState === "hidden") return;
			timer = setInterval(() => {
				void controller.load();
			}, SECURE_ACCESS_POLL_MS);
		};
		const onVisibility = () => {
			if (document.visibilityState === "hidden") {
				stopPolling();
				controller.hideQr();
			} else {
				void controller.load();
				startPolling();
			}
		};

		void controller.load();
		startPolling();
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", onVisibility);
		}

		return () => {
			live = false;
			mountedRef.current = false;
			controller.dispose();
			controllerRef.current = null;
			setQrSvg(undefined);
			setQrAnnouncement(undefined);
			stopPolling();
			if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
			if (tokenCopyTimerRef.current !== undefined) clearTimeout(tokenCopyTimerRef.current);
			if (typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", onVisibility);
			}
		};
	}, [forcedReply, loopback]);

	const handleCopy = (): void => {
		const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
		void copySecureAddress(
			clipboard,
			reply?.address,
			() => mountedRef.current,
			() => {
				setCopied(true);
				if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
				copyTimerRef.current = setTimeout(() => {
					if (mountedRef.current) setCopied(false);
				}, 2000);
			},
			(message) => setError(message),
		);
	};

	const handleStart = (): void => {
		focusHideOnShowRef.current = false;
		if (controllerRef.current) pendingToggleFocusRef.current = true;
		void controllerRef.current?.start();
	};

	const handleStop = (): void => {
		if (controllerRef.current) pendingToggleFocusRef.current = true;
		void controllerRef.current?.stop();
	};

	const handleShowQr = (): void => {
		focusHideOnShowRef.current = true;
		void controllerRef.current?.showQr();
	};

	const handleHideQr = (): void => {
		restoreFocusOnClearRef.current = true;
		controllerRef.current?.hideQr();
	};

	const handleCopyToken = (): void => {
		const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
		void controllerRef.current?.copyQrToken(
			clipboard,
			() => {
				if (!mountedRef.current) return;
				setTokenCopied(true);
				if (tokenCopyTimerRef.current !== undefined) clearTimeout(tokenCopyTimerRef.current);
				tokenCopyTimerRef.current = setTimeout(() => {
					if (mountedRef.current) setTokenCopied(false);
				}, 2000);
			},
			(message) => {
				if (mountedRef.current) setError(message);
			},
		);
	};

	return (
		<SecureAccessViewCard
			reply={reply}
			busy={busy}
			qrBusy={qrBusy}
			error={error}
			copied={copied}
			tokenCopied={tokenCopied}
			loopback={loopback}
			qrSvg={qrSvg}
			qrAnnouncement={qrAnnouncement}
			startButtonRef={startButtonRef}
			stopButtonRef={stopButtonRef}
			statusTextRef={statusTextRef}
			showQrButtonRef={showQrButtonRef}
			hideQrButtonRef={hideQrButtonRef}
			qrPanelRef={qrPanelRef}
			onStart={handleStart}
			onStop={handleStop}
			onCopy={handleCopy}
			onOpenHere={() => void controllerRef.current?.openOnThisComputer()}
			onShowQr={handleShowQr}
			onCopyToken={handleCopyToken}
			onNewCode={() => void controllerRef.current?.newQrCode()}
			onHideQr={handleHideQr}
		/>
	);
}
