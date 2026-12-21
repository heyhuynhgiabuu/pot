// Standalone progressive-enhancement script for the 401 sign-in pages (updates status via textContent only).
import { isPasskeyBrowserSupported, signInWithPasskey } from "./passkey-signin.ts";

function messageFor(
	code: "unsupported" | "none" | "rate_limited" | "cancelled" | "failed",
): string {
	switch (code) {
		case "none":
			return "No passkey is registered for this address yet. Sign in with a link or token first, then add one in Settings.";
		case "rate_limited":
			return "Too many sign-in attempts. Wait a minute and try again.";
		case "unsupported":
			return "Passkeys are not available on this address or browser. Open Pot over HTTPS or localhost, or use a sign-in token.";
		case "cancelled":
			return "";
		default:
			return "Passkey sign-in failed. Try again or paste a sign-in token.";
	}
}

function init(): void {
	const box = document.getElementById("passkey-box");
	const button = document.getElementById("passkey-btn");
	const status = document.getElementById("passkey-status");
	if (!(box instanceof HTMLElement) || !(button instanceof HTMLButtonElement)) return;
	if (!isPasskeyBrowserSupported()) return;

	box.hidden = false;
	let busy = false;
	button.addEventListener("click", () => {
		if (busy) return;
		busy = true;
		button.setAttribute("aria-disabled", "true");
		button.setAttribute("aria-busy", "true");
		if (status) status.textContent = "";
		void signInWithPasskey().then((result) => {
			if (result.ok) {
				window.location.replace("/");
				return;
			}
			busy = false;
			button.removeAttribute("aria-disabled");
			button.removeAttribute("aria-busy");
			if (status) status.textContent = messageFor(result.code);
		});
	});
}

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", init);
} else {
	init();
}
