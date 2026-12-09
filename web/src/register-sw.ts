// Registers the service worker (M7a). Only where the browser has one and the page is a secure context (https, localhost).
/** Registers `/sw.js` after the page has loaded; resolves to whether a registration was attempted. */
export function registerServiceWorker(
	nav: { serviceWorker?: { register(url: string): Promise<unknown> } },
	secure: boolean,
	onLoad: (run: () => void) => void,
): boolean {
	if (!secure || !nav.serviceWorker) return false;
	const worker = nav.serviceWorker;
	// Never worth an error screen: without a worker the app is just not installable or offline-aware.
	onLoad(() => void worker.register("/sw.js").catch(() => {}));
	return true;
}
