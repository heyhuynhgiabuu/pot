import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { readAppearance, subscribeAppearance } from "./appearance.ts";
import { initHostBridge } from "./host-bridge.ts";
import { bootLocale } from "./i18n.ts";
import { bootImport, browserImportNav, browserImportStorage } from "./import-link.ts";
import {
	callbackPresetId,
	finishOAuthCallbackDetail,
	OAUTH_CALLBACK_TEXT,
	type OAuthCallbackNav,
	rememberReturn,
} from "./oauth-callback.ts";
import { registerServiceWorker } from "./register-sw.ts";

declare const __PI_BOT_DEV__: boolean;

// A published link's "Add to my Pi Bot" lands on `/import#t=…` from another site (docs/share-plan.md D5, slice S5). The
// fragment is taken out of the URL before anything renders and kept in this tab's sessionStorage; the page then hops
// SAME-SITE to `/`, which is what makes the browser send the SameSite=Strict session cookie again (a cross-site
// navigation drops it, so `/import` itself is answered without one). The app on `/` picks the payload up and opens the
// ordinary import dialog; nothing is created until Add bot is pressed there.
// The provider's redirect back after an app sign-in lands on `/api/connectors/oauth/callback/<app>` (docs/app-catalog-design.md
// §5): cross-site again, so no cookie reached the server. The shell strips the query, posts it to `finish` (same-site, so
// the cookie is back) and shows one sentence; a finished sign-in goes on to the app page.
const callbackNav: OAuthCallbackNav = {
	pathname: window.location.pathname,
	search: window.location.search,
	replace: (url) => window.history.replaceState(null, "", url),
	post: (url, body) =>
		fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body }),
};
const loadViMessages = async () => (await import("./i18n-vi.ts")).VI_MESSAGES;

if (callbackPresetId(callbackNav.pathname) !== undefined) {
	const root = document.getElementById("root");
	void Promise.all([
		bootLocale(loadViMessages).catch(() => undefined),
		finishOAuthCallbackDetail(callbackNav),
	]).then(([, detail]) => {
		// Connected, cancelled and timed out go back to the app, which opens that app's page and says which (§7).
		const presetId = callbackPresetId(callbackNav.pathname) as string;
		const outcome = detail?.outcome;
		if (rememberReturn(browserImportStorage(), presetId, outcome, detail?.account)) {
			window.location.replace("/");
			return;
		}
		const line = document.createElement("p");
		line.textContent = OAUTH_CALLBACK_TEXT[outcome ?? "failed"];
		const back = document.createElement("a");
		back.href = "/";
		back.textContent = "Back to Pot";
		root?.replaceChildren(line, back);
	});
} else {
	const boot = bootImport(browserImportNav(), browserImportStorage());
	if (boot.hop !== undefined) {
		// Replaces this history entry, so Back never returns to a URL that carried the payload.
		window.location.replace(boot.hop);
	} else {
		const root = document.getElementById("root");
		if (!root) throw new Error("missing #root");
		void bootLocale(loadViMessages)
			.catch(() => undefined)
			.then(() => {
				createRoot(root).render(<App />);
				initHostBridge({
					readTheme: () => readAppearance().theme,
					subscribeTheme: subscribeAppearance,
				});
				if (!__PI_BOT_DEV__) {
					registerServiceWorker(navigator, window.isSecureContext, (run) => {
						if (document.readyState === "complete") run();
						else window.addEventListener("load", run, { once: true });
					});
				}
			});
	}
}
