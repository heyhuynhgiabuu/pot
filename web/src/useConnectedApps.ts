// Connected apps pill icons initialized from startup status and synced with the dialog.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, UnauthorizedError } from "./api.ts";
import {
	CONNECTED_APPS_START,
	type ConnectedAppsAction,
	type ConnectedAppsSnapshot,
	type ConnectedAppsState,
	clearRememberedServers,
	connectedAppsReducer,
	loadRememberedServers,
	saveRememberedServers,
} from "./connected-app-icons.ts";

/** Manage the sidebar Connect apps pill icons across startup fetch, dialog updates, and sign-out. */
export function useConnectedApps(
	signedOut: "expired" | "logout" | undefined,
	expired: () => void,
): {
	connectedApps: ConnectedAppsState;
	onConnectedChange: (snapshot: ConnectedAppsSnapshot) => void;
} {
	// The connected apps shown on the sidebar's "Connect apps" pill: initialized from the cheap catalog/statuses read
	// on startup (plus any remembered hand-added server names still configured, no per-server MCP probes), and lifted from
	// ConnectAppsDialog once it loads or changes anything.
	const [connectedApps, setConnectedApps] = useState<ConnectedAppsState>(CONNECTED_APPS_START);
	const connectedAppsRef = useRef(connectedApps);
	connectedAppsRef.current = connectedApps;

	const applyConnectedApps = useCallback((action: ConnectedAppsAction): void => {
		const current = connectedAppsRef.current;
		const next = connectedAppsReducer(current, action);
		if (next !== current) {
			connectedAppsRef.current = next;
			setConnectedApps(next);
		}
		if (action.type === "dialog" || (action.type === "startup" && next !== current))
			saveRememberedServers(next.icons);
		else if (action.type === "sign-out") clearRememberedServers();
	}, []);

	const onConnectedChange = useCallback(
		(snapshot: ConnectedAppsSnapshot) =>
			applyConnectedApps({
				type: "dialog",
				snapshot,
				rememberedServerKeys: connectedAppsRef.current.lifted ? undefined : loadRememberedServers(),
			}),
		[applyConnectedApps],
	);

	useEffect(() => {
		if (signedOut) {
			applyConnectedApps({ type: "sign-out" });
			return;
		}
		let stopped = false;
		api
			.connectorServers()
			.then((answer) => {
				if (!stopped)
					applyConnectedApps({
						type: "startup",
						presets: answer.presets,
						statuses: answer.statuses,
						servers: answer.servers,
						rememberedServerKeys: loadRememberedServers(),
					});
			})
			.catch((cause: unknown) => {
				if (!stopped && cause instanceof UnauthorizedError) expired();
			});
		return () => {
			stopped = true;
		};
	}, [signedOut, expired, applyConnectedApps]);

	return { connectedApps, onConnectedChange };
}
