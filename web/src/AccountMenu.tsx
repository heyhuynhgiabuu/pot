// Settings Wave 1: this week's ledger usage and installation from the sidebar account menu.
import { useEffect, useRef } from "react";
import { api } from "./api.ts";
import { BotMenuPortal } from "./BotMenu.tsx";
import { dollars, formatTokens } from "./format.ts";
import { tr } from "./i18n.ts";
import { Modal } from "./Modal.tsx";
import { accountItems } from "./sidebar.ts";
import { useLoad } from "./useLoad.ts";

/** The account menu asks for the current ledger week whenever it opens. */
export function AccountMenu({
	onUnauthorized,
	...props
}: Omit<Parameters<typeof BotMenuPortal>[0], "items" | "label"> & {
	onUnauthorized?: () => void;
}) {
	const { data, error } = useLoad(api.usageReport, () => onUnauthorized?.());
	let hint = tr("Loading…");
	if (data) {
		const tokens = tr("{count} tokens", { count: formatTokens(data.total.tokens) });
		hint = data.total.costKnown
			? tr("{tokens} · {cost} in API spend", { tokens, cost: dollars(data.apiCost) })
			: tokens;
	} else if (error) hint = tr("Usage unavailable");
	return <BotMenuPortal {...props} label={tr("Account")} items={accountItems(hint)} />;
}

type InstallEvent = Event & { prompt(): Promise<unknown> };

/** Keep the browser's install prompt for a direct user action. Returns false if manual steps are needed. */
export function useInstallPrompt() {
	const deferred = useRef<InstallEvent | undefined>(undefined);
	useEffect(() => {
		const hold = (event: Event) => {
			event.preventDefault();
			deferred.current = event as InstallEvent;
		};
		const clear = () => {
			deferred.current = undefined;
		};
		window.addEventListener("beforeinstallprompt", hold);
		window.addEventListener("appinstalled", clear);
		return () => {
			window.removeEventListener("beforeinstallprompt", hold);
			window.removeEventListener("appinstalled", clear);
		};
	}, []);
	return async (): Promise<boolean> => {
		const event = deferred.current;
		deferred.current = undefined;
		if (!event) return false;
		try {
			await event.prompt();
			return true;
		} catch {
			return false;
		}
	};
}

/** Manual installation instructions for browsers that do not expose an install prompt. */
export function InstallAppHelp({ opener, onClose }: { opener?: HTMLElement; onClose: () => void }) {
	const installed =
		matchMedia("(display-mode: standalone)").matches ||
		(navigator as Navigator & { standalone?: boolean }).standalone === true;
	return (
		<Modal className="modal" labelledBy="install-app-title" opener={opener} onClose={onClose}>
			<h2 id="install-app-title">{tr("Install app")}</h2>
			{installed ? (
				<p>{tr("You're already using Pot as an app.")}</p>
			) : (
				<p>
					{tr(
						"Look for Install app in your browser's menu. On iPhone or iPad, open Share in Safari and choose Add to Home Screen.",
					)}
				</p>
			)}
			<div className="modal-actions">
				<button type="button" className="primary" onClick={onClose}>
					{tr("Done")}
				</button>
			</div>
		</Modal>
	);
}
