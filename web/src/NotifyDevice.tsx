// Settings › General's "Notifications on this device" row (M7c, docs/m7-design.md): the device's own state in words, one
// button that turns web push on for this browser and one that turns it off, and the honest sentences about who sees what.
// `enablePush` asks the browser's permission, so it is called from the click and nowhere else; `getStatus` never prompts
// (App.tsx reads it once and keeps it, so the bot page's hint agrees with this row).
import { useState } from "react";
import { Alert } from "./Alert.tsx";
import { tr } from "./i18n.ts";
import { pushEnvHere } from "./notify-device.ts";
import { deviceState, PUSH_SERVICE_NOTE, SECURE_NOTE, SUBJECT_NOTE } from "./notify-words.ts";
import { disablePush, enablePush, type PushEnv, type PushStatus, savePushWanted } from "./push.ts";
import { SettingRow } from "./SettingRows.tsx";

/** Is this an iPhone/iPad Safari tab where the app must be added to the Home Screen before push works? */
function iosInstallNeeded(): boolean {
	if (typeof window === "undefined") return false;
	const standalone =
		typeof window.matchMedia === "function" &&
		window.matchMedia("(display-mode: standalone)").matches;
	return /iPhone|iPad|iPod/.test(navigator.userAgent) && !standalone;
}

/** Is the page on a secure address (https, localhost)? Everything but a browser render says yes (nothing to warn about). */
function pageSecure(): boolean {
	return typeof window === "undefined" ? true : window.isSecureContext !== false;
}

/**
 * The notifications row: the device's state, the one button that changes it, and the sentences about the push service,
 * HTTPS and the server's contact address. `status` is App.tsx's reading of `getStatus()`; `onChange` shows the new one.
 * `forceState` draws a status without a browser (the server render in the tests; the page never sets it).
 */
export function NotificationsRow(props: {
	/** `undefined` = App has not read it yet (the row says "Checking…" and offers nothing). */
	status: PushStatus | undefined;
	onChange?: (next: PushStatus) => void;
	forceState?: { iosInstall: boolean; secure: boolean };
}) {
	const { status, onChange, forceState } = props;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	const words = deviceState(
		status,
		forceState ?? { iosInstall: iosInstallNeeded(), secure: pageSecure() },
	);

	const turn = (run: (env: PushEnv) => Promise<PushStatus>): void => {
		const env = pushEnvHere();
		if (busy || !env) return;
		// The permission prompt happens inside this click (a browser refuses it anywhere else): `enablePush` calls
		// `Notification.requestPermission()` first thing.
		setBusy(true);
		setError(undefined);
		void run(env)
			.then(
				(next) => {
					savePushWanted(next === "on");
					onChange?.(next);
				},
				(cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
			)
			.finally(() => setBusy(false));
	};

	return (
		<>
			<SettingRow label={tr("Notifications on this device")}>
				<span className="setting-value">{tr(words.state)}</span>
				{words.action === "enable" ? (
					<button
						type="button"
						className="ghost small"
						aria-busy={busy}
						onClick={() => turn(enablePush)}
					>
						{tr("Enable")}
					</button>
				) : null}
				{words.action === "disable" ? (
					<button
						type="button"
						className="ghost small"
						aria-busy={busy}
						onClick={() => turn(disablePush)}
					>
						{tr("Disable")}
					</button>
				) : null}
			</SettingRow>
			{words.why ? <p className="hint">{tr(words.why)}</p> : null}
			<details className="notify-details">
				<summary>{tr("Why it might not arrive")}</summary>
				<div className="notify-details-body">
					<p className="hint">{tr(PUSH_SERVICE_NOTE)}</p>
					<p className="hint">{tr(SECURE_NOTE)}</p>
					<p className="hint">{tr(SUBJECT_NOTE)}</p>
				</div>
			</details>
			{error ? (
				<Alert
					message={tr("Couldn't change the notifications on this device.")}
					details={error}
					live
				/>
			) : null}
		</>
	);
}
