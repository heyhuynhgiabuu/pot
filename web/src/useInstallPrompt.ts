// PWA beforeinstallprompt capture hook for the sidebar account menu.
import { useEffect, useRef } from "react";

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
