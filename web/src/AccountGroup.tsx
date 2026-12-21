// Settings › General › Account (M11): "Sign out everywhere" ends this browser's session and every other phone's or
// computer's, and (when `onUnauthorized` is supplied) lists signed-in devices so a single lost phone can be revoked
// without signing out the desktop. The confirm follows DeleteBot.tsx: Modal, focus on Cancel, Esc cancels.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Alert } from "./Alert.tsx";
import { ApiError, api, type SessionInfo, UnauthorizedError } from "./api.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { fullDate, whenWords } from "./permission-words.ts";
import { SettingGroup, SettingRow } from "./SettingRows.tsx";
import { buildQrSvg, type QrSvgData, safeHandoffUrl } from "./secure-access.ts";

const HANDOFF_AUTO_HIDE_MS = 120_000;
const COPY_FEEDBACK_MS = 2_000;

function deviceLabel(raw: string): string {
	switch (raw) {
		case "Pot for macOS":
			return tr("Pot for macOS");
		case "Safari on iPhone":
			return tr("Safari on iPhone");
		case "Safari on iPad":
			return tr("Safari on iPad");
		case "Safari on macOS":
			return tr("Safari on macOS");
		case "Safari":
			return tr("Safari");
		case "Chrome on iPhone":
			return tr("Chrome on iPhone");
		case "Chrome on iPad":
			return tr("Chrome on iPad");
		case "Chrome on Android":
			return tr("Chrome on Android");
		case "Chrome on macOS":
			return tr("Chrome on macOS");
		case "Chrome on Windows":
			return tr("Chrome on Windows");
		case "Chrome on Linux":
			return tr("Chrome on Linux");
		case "Chrome":
			return tr("Chrome");
		case "Edge on iPhone":
			return tr("Edge on iPhone");
		case "Edge on iPad":
			return tr("Edge on iPad");
		case "Edge on Android":
			return tr("Edge on Android");
		case "Edge on macOS":
			return tr("Edge on macOS");
		case "Edge on Windows":
			return tr("Edge on Windows");
		case "Edge on Linux":
			return tr("Edge on Linux");
		case "Edge":
			return tr("Edge");
		case "Firefox on iPhone":
			return tr("Firefox on iPhone");
		case "Firefox on iPad":
			return tr("Firefox on iPad");
		case "Firefox on Android":
			return tr("Firefox on Android");
		case "Firefox on macOS":
			return tr("Firefox on macOS");
		case "Firefox on Windows":
			return tr("Firefox on Windows");
		case "Firefox on Linux":
			return tr("Firefox on Linux");
		case "Firefox":
			return tr("Firefox");
		case "Android Browser":
			return tr("Android Browser");
		default:
			return tr("Browser");
	}
}

/** The Account group: Sign out everywhere (with confirm dialog) plus per-device session revocation when connected. */
export function AccountGroup({
	onSignOutEverywhere,
	onUnauthorized,
	externalUrl,
}: {
	/** Resolves to an error message when the sign-out failed and this browser is still signed in. */
	onSignOutEverywhere: () => Promise<string | undefined>;
	/** When supplied, loads and manages individual signed-in devices. */
	onUnauthorized?: () => void;
	/** Configured external HTTPS origin for Tailscale-free device sign-in handoff. */
	externalUrl?: string;
}) {
	const [confirming, setConfirming] = useState(false);
	return (
		<SettingGroup id="account" title={tr("Account")}>
			<SettingRow label={tr("Sign out everywhere")}>
				<button type="button" className="ghost small" onClick={() => setConfirming(true)}>
					{tr("Sign out")}
				</button>
			</SettingRow>
			<p className="hint">{tr("Signs out this browser and every other phone or computer.")}</p>
			{onUnauthorized !== undefined ? <SignedInDevices onUnauthorized={onUnauthorized} /> : null}
			{onUnauthorized !== undefined && externalUrl ? (
				<ExternalDeviceSignIn externalUrl={externalUrl} onUnauthorized={onUnauthorized} />
			) : null}
			{confirming ? (
				<SignOutEverywhereDialog
					onSignOutEverywhere={onSignOutEverywhere}
					onCancel={() => setConfirming(false)}
				/>
			) : null}
		</SettingGroup>
	);
}

function SignedInDevices({ onUnauthorized }: { onUnauthorized: () => void }) {
	const [sessions, setSessions] = useState<SessionInfo[] | undefined>();
	const [loadError, setLoadError] = useState(false);
	const [revokeError, setRevokeError] = useState(false);
	const [revokingId, setRevokingId] = useState<string | undefined>();
	const [reloadToken, setReloadToken] = useState(0);
	const unauthorizedRef = useRef(onUnauthorized);
	unauthorizedRef.current = onUnauthorized;
	const mountedRef = useRef(true);
	const revokingRef = useRef(false);
	const idPrefix = useId();

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		let active = true;
		setLoadError(false);
		void reloadToken;
		void api.listSessions().then(
			(data) => {
				if (active) setSessions(data.sessions);
			},
			(error) => {
				if (!active) return;
				if (error instanceof UnauthorizedError) {
					unauthorizedRef.current();
					return;
				}
				setLoadError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [reloadToken]);

	const revoke = (id: string): void => {
		if (revokingRef.current) return;
		revokingRef.current = true;
		setRevokingId(id);
		setRevokeError(false);
		void api.revokeSession(id).then(
			(result) => {
				if (result.signedOut) {
					revokingRef.current = false;
					unauthorizedRef.current();
					return;
				}
				revokingRef.current = false;
				if (!mountedRef.current) return;
				setRevokingId(undefined);
				setSessions((prev) => prev?.filter((item) => item.id !== id));
			},
			(error) => {
				if (error instanceof UnauthorizedError) {
					revokingRef.current = false;
					unauthorizedRef.current();
					return;
				}
				revokingRef.current = false;
				if (!mountedRef.current) return;
				setRevokingId(undefined);
				if (error instanceof ApiError && error.status === 404) {
					setSessions((prev) => prev?.filter((item) => item.id !== id));
					return;
				}
				setRevokeError(true);
			},
		);
	};

	const now = Date.now();
	return (
		<div className="account-devices">
			<h3 className="account-devices-title">{tr("Signed-in devices")}</h3>
			{loadError ? (
				<Alert
					message={tr("Could not load signed-in devices.")}
					action={{ label: tr("Retry"), onClick: () => setReloadToken((n) => n + 1) }}
					live
				/>
			) : null}
			{revokeError ? (
				<Alert message={tr("Could not sign out that device. Try again.")} live />
			) : null}
			{sessions === undefined && !loadError ? (
				<p className="hint">{tr("Checking…")}</p>
			) : sessions && sessions.length === 0 ? (
				<p className="hint">{tr("No active devices found.")}</p>
			) : sessions ? (
				<ul className="account-device-list">
					{sessions.map((session, index) => {
						const subId = `${idPrefix}-sub-${index}`;
						return (
							<li key={session.id} className="account-device-row">
								<div className="account-device-meta">
									<span className="account-device-name">{deviceLabel(session.label)}</span>
									<span
										id={subId}
										className="account-device-sub"
										title={fullDate(session.lastSeenAt)}
									>
										{tr("Last active: {when}", { when: whenWords(session.lastSeenAt, now) })}
									</span>
								</div>
								<div className="setting-control">
									{session.current ? (
										<span className="session-current-badge">{tr("This device")}</span>
									) : (
										<button
											type="button"
											className="ghost small"
											aria-label={tr("Sign out {device}", { device: deviceLabel(session.label) })}
											aria-describedby={subId}
											disabled={revokingId !== undefined}
											onClick={() => revoke(session.id)}
										>
											{tr("Sign out")}
										</button>
									)}
								</div>
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}

/** One-time QR + link/token handoff over `PI_BOT_EXTERNAL_URL` (works without Tailscale). */
export function ExternalDeviceSignIn({
	externalUrl,
	onUnauthorized,
}: {
	externalUrl: string;
	onUnauthorized: () => void;
}) {
	const [qrSvg, setQrSvg] = useState<QrSvgData | undefined>(undefined);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const [copiedKind, setCopiedKind] = useState<"link" | "token" | undefined>();
	const [announcement, setAnnouncement] = useState("");
	const linkRef = useRef<string | undefined>(undefined);
	const tokenRef = useRef<string | undefined>(undefined);
	const inFlightRef = useRef(false);
	const seqRef = useRef(0);
	const showBtnRef = useRef<HTMLButtonElement>(null);
	const hideBtnRef = useRef<HTMLButtonElement>(null);
	const qrPanelRef = useRef<HTMLDivElement>(null);
	const focusHideOnShowRef = useRef(false);
	const restoreFocusOnClearRef = useRef(false);
	const hideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const mountedRef = useRef(true);
	const prevExternalUrlRef = useRef(externalUrl);
	const unauthorizedRef = useRef(onUnauthorized);
	unauthorizedRef.current = onUnauthorized;

	const clearTimers = useCallback((): void => {
		if (hideTimerRef.current !== undefined) {
			clearTimeout(hideTimerRef.current);
			hideTimerRef.current = undefined;
		}
		if (copyTimerRef.current !== undefined) {
			clearTimeout(copyTimerRef.current);
			copyTimerRef.current = undefined;
		}
	}, []);

	const clearQr = useCallback(
		(announceHidden: boolean): void => {
			if (
				typeof document !== "undefined" &&
				(qrPanelRef.current?.contains(document.activeElement) ||
					document.activeElement === hideBtnRef.current)
			) {
				restoreFocusOnClearRef.current = true;
			}
			seqRef.current += 1;
			inFlightRef.current = false;
			clearTimers();
			linkRef.current = undefined;
			tokenRef.current = undefined;
			if (!mountedRef.current) return;
			setQrSvg(undefined);
			setCopiedKind(undefined);
			setBusy(false);
			if (announceHidden) setAnnouncement(tr("Sign-in QR code hidden"));
		},
		[clearTimers],
	);

	useEffect(() => {
		if (prevExternalUrlRef.current !== externalUrl) {
			prevExternalUrlRef.current = externalUrl;
			clearQr(false);
		}
	}, [externalUrl, clearQr]);

	useEffect(() => {
		if (qrSvg) {
			restoreFocusOnClearRef.current = false;
			if (focusHideOnShowRef.current) {
				focusHideOnShowRef.current = false;
				hideBtnRef.current?.focus();
			}
			return;
		}
		if (!busy) focusHideOnShowRef.current = false;
		if (restoreFocusOnClearRef.current) {
			restoreFocusOnClearRef.current = false;
			showBtnRef.current?.focus();
		}
	}, [qrSvg, busy]);

	useEffect(() => {
		mountedRef.current = true;
		const onVisibility = (): void => {
			if (document.hidden) clearQr(false);
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			mountedRef.current = false;
			document.removeEventListener("visibilitychange", onVisibility);
			seqRef.current += 1;
			inFlightRef.current = false;
			clearTimers();
			linkRef.current = undefined;
			tokenRef.current = undefined;
		};
	}, [clearQr, clearTimers]);

	const requestCode = (): void => {
		if (inFlightRef.current || (typeof document !== "undefined" && document.hidden)) return;
		inFlightRef.current = true;
		const requestSeq = seqRef.current + 1;
		seqRef.current = requestSeq;
		focusHideOnShowRef.current = true;
		setBusy(true);
		setError(undefined);
		setCopiedKind(undefined);
		void api.sessionHandoff().then(
			(reply) => {
				if (!mountedRef.current || seqRef.current !== requestSeq) return;
				inFlightRef.current = false;
				if (typeof document !== "undefined" && document.hidden) {
					clearQr(false);
					return;
				}
				const safeUrl = safeHandoffUrl(reply.url, externalUrl);
				const svg = safeUrl ? buildQrSvg(safeUrl, externalUrl) : undefined;
				const token = safeUrl ? new URL(safeUrl).searchParams.get("token") : null;
				if (!safeUrl || !svg || !token) {
					clearQr(false);
					setError(tr("Could not create a sign-in code. Try again."));
					return;
				}
				linkRef.current = safeUrl;
				tokenRef.current = token;
				setQrSvg(svg);
				setBusy(false);
				setAnnouncement(tr("Sign-in QR code shown"));
				if (hideTimerRef.current !== undefined) clearTimeout(hideTimerRef.current);
				hideTimerRef.current = setTimeout(() => clearQr(true), HANDOFF_AUTO_HIDE_MS);
			},
			(err) => {
				if (!mountedRef.current || seqRef.current !== requestSeq) return;
				clearQr(false);
				if (err instanceof UnauthorizedError) {
					unauthorizedRef.current();
					return;
				}
				setError(tr("Could not create a sign-in code. Try again."));
			},
		);
	};

	const copyValue = (kind: "link" | "token"): void => {
		if (inFlightRef.current) return;
		const seq = seqRef.current;
		const value = kind === "link" ? linkRef.current : tokenRef.current;
		if (!value) return;
		if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
			setError(tr("Could not copy. Try again."));
			return;
		}
		let write: Promise<void>;
		try {
			write = navigator.clipboard.writeText(value);
		} catch {
			setError(tr("Could not copy. Try again."));
			return;
		}
		void write.then(
			() => {
				const current = kind === "link" ? linkRef.current : tokenRef.current;
				if (!mountedRef.current || seqRef.current !== seq || current !== value) return;
				setError(undefined);
				setCopiedKind(kind);
				setAnnouncement(kind === "link" ? tr("Copied sign-in link") : tr("Copied sign-in token"));
				if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
				copyTimerRef.current = setTimeout(() => {
					if (mountedRef.current && seqRef.current === seq) setCopiedKind(undefined);
				}, COPY_FEEDBACK_MS);
			},
			() => {
				const current = kind === "link" ? linkRef.current : tokenRef.current;
				if (!mountedRef.current || seqRef.current !== seq || current !== value) return;
				setError(tr("Could not copy. Try again."));
			},
		);
	};

	return (
		<div className="account-devices">
			<span className="sr-only" role="status" aria-live="polite">
				{announcement}
			</span>
			<SettingRow label={tr("Sign in another device")}>
				{qrSvg ? (
					<button
						ref={hideBtnRef}
						type="button"
						className="ghost small"
						onClick={() => clearQr(true)}
					>
						{tr("Hide")}
					</button>
				) : (
					<button
						ref={showBtnRef}
						type="button"
						className="primary small"
						aria-disabled={busy || undefined}
						aria-busy={busy}
						onClick={requestCode}
					>
						{tr("Show QR code")}
					</button>
				)}
			</SettingRow>
			{error ? <Alert message={error} live /> : null}
			{qrSvg ? (
				<div className="secure-access-qr" ref={qrPanelRef}>
					<div className="secure-access-qr-frame">
						<svg
							className="secure-access-qr-code"
							viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
							width={qrSvg.sizePx}
							height={qrSvg.sizePx}
							shapeRendering="crispEdges"
							role="img"
							aria-label={tr("Sign-in QR code for another device")}
						>
							<rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="var(--qr-bg)" />
							<path d={qrSvg.d} fill="var(--qr-fg)" />
						</svg>
					</div>
					<div className="secure-access-qr-body">
						<p className="secure-access-qr-lead">{externalUrl}</p>
						<p className="secure-access-qr-note">
							{tr(
								"Scan with your phone camera, or copy the token into an installed web app. Valid once for 10 minutes; hides from this screen after 2 minutes.",
							)}
						</p>
						<div className="secure-access-qr-actions">
							<button
								type="button"
								className="ghost small"
								aria-disabled={busy || undefined}
								onClick={() => copyValue("link")}
							>
								{copiedKind === "link" ? tr("Copied") : tr("Copy link")}
							</button>
							<button
								type="button"
								className="ghost small"
								aria-disabled={busy || undefined}
								onClick={() => copyValue("token")}
							>
								{copiedKind === "token" ? tr("Copied") : tr("Copy token")}
							</button>
							<button
								type="button"
								className="ghost small"
								aria-disabled={busy || undefined}
								onClick={requestCode}
							>
								{tr("New code")}
							</button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}

/** The confirm dialog: Cancel has the focus; a failure keeps it open with the reason. On success the app leaves for the signed-out screen. */
export function SignOutEverywhereDialog(props: {
	onSignOutEverywhere: () => Promise<string | undefined>;
	onCancel: () => void;
}) {
	const { onSignOutEverywhere, onCancel } = props;
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);

	// Disabled buttons drop the focus, so it goes back to Cancel once the dialog works again after a failure.
	useEffect(() => {
		if (!busy) cancel.current?.focus();
	}, [busy]);

	const run = (): void => {
		setBusy(true);
		setFailed(false);
		void onSignOutEverywhere().then((message) => {
			setBusy(false);
			setFailed(message !== undefined);
		});
	};
	return (
		<Modal
			labelledBy="sign-out-all-title"
			describedBy="sign-out-all-text"
			onClose={onCancel}
			canClose={!busy}
		>
			<div className="modal-head">
				<h2 id="sign-out-all-title">{tr("Sign out on every device?")}</h2>
			</div>
			<p id="sign-out-all-text">
				{tr(
					"This browser and every other phone or computer are signed out. To get back in, run pot login on the computer that runs Pot to get a new sign-in link.",
				)}
			</p>
			{failed ? <Alert message={tr("Could not sign out everywhere. Try again.")} live /> : null}
			<div className="modal-actions">
				<button type="button" className="ghost" ref={cancel} disabled={busy} onClick={onCancel}>
					{tr("Cancel")}
				</button>
				<button type="button" className="danger" disabled={busy} onClick={run}>
					{tr("Sign out everywhere")}
				</button>
			</div>
		</Modal>
	);
}
