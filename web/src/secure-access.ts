// Pure state, copy and request controller for Settings › Computer's Secure access card (docs/secure-access-design.md S4).
import {
	ApiError,
	type SecureAccessInfo,
	type SecureAccessState,
	UnauthorizedError,
} from "./api.ts";
import { encodeQr, qrSvgPath } from "./qr.ts";

/** How often the card polls while Settings › Computer is open and visible. */
export const SECURE_ACCESS_POLL_MS = 10_000;
/** How long a one-time QR sign-in code remains visible before hiding automatically. */
export const QR_HIDE_MS = 120_000;
/** Target rendered width/height in CSS pixels for the QR SVG (rounded to whole module pixels). */
export const QR_TARGET_PX = 196;
/** Minimum whole CSS pixels per QR module so crispEdges remains reliably decodable at 1x DPR. */
export const QR_MIN_MODULE_PX = 3;

/** Whether `hostname` is this computer's own loopback address. */
export function isClientLoopback(hostname: string | undefined): boolean {
	if (!hostname) return false;
	const bare = hostname.toLowerCase();
	return bare === "localhost" || bare === "127.0.0.1" || bare === "[::1]" || bare === "::1";
}

/** What the Secure access card renders for one server reply (`undefined` = hidden). */
export type SecureAccessView = {
	state: Exclude<SecureAccessState, "unavailable">;
	statusLabel: string;
	copy: string;
	action?: "start" | "stop";
	address?: string;
	isWarning?: true;
};

/** Map a server reply to the plain-English copy, status label and single primary action for Settings › Computer. */
export function secureAccessView(reply: SecureAccessInfo): SecureAccessView | undefined {
	switch (reply.state) {
		case "unavailable":
			return undefined;
		case "not-installed":
			return {
				state: reply.state,
				statusLabel: "Not installed",
				copy: "Tailscale isn't installed on this computer. Install it from Tailscale's website and sign in, then come back.",
			};
		case "not-running":
			return {
				state: reply.state,
				statusLabel: "Not running",
				copy: "Tailscale isn't running. Open the Tailscale app and sign in, then try again. If you only installed the command-line tool, install the Tailscale app from Tailscale's website instead.",
			};
		case "signed-out":
			return {
				state: reply.state,
				statusLabel: "Signed out",
				copy: "Open Tailscale and sign in, then come back.",
			};
		case "needs-approval":
			return {
				state: reply.state,
				statusLabel: "Needs approval",
				copy: "Tailscale is waiting for this device to be approved. Approve it in the Tailscale admin console.",
			};
		case "paused":
			return {
				state: reply.state,
				statusLabel: "Paused",
				copy: "Tailscale is paused. Resume it, then try again.",
			};
		case "too-old":
			return {
				state: reply.state,
				statusLabel: "Update needed",
				copy: "Pot needs a newer Tailscale (1.52 or later). Update Tailscale, then come back.",
			};
		case "https-off":
			return {
				state: reply.state,
				statusLabel: "HTTPS off",
				copy: "HTTPS is off for your Tailscale network. Turn on HTTPS and MagicDNS in the Tailscale admin console, then try again.",
			};
		case "needs-permission":
			return {
				state: reply.state,
				statusLabel: "Needs permission",
				copy: "Tailscale doesn't let Pot change this on this computer. The person who set up Pot can allow it, then try again.",
				action: "start",
			};
		case "address-in-use":
			return {
				state: reply.state,
				statusLabel: "Address in use",
				copy: "Something else already uses this computer's secure address. Turn that off in Tailscale first.",
			};
		case "ready-off":
			return {
				state: reply.state,
				statusLabel: "Off",
				copy: "Ready. Turn on to reach Pot at a secure address on your Tailscale network.",
				action: "start",
			};
		case "on":
			return {
				state: reply.state,
				statusLabel: "On",
				copy: "On. Open Pot at",
				action: "stop",
				address: reply.address,
			};
		case "exposed":
			return {
				state: reply.state,
				statusLabel: "Exposed",
				copy: "This computer's secure address is open to the whole internet. Pot didn't do that; turn Funnel off in Tailscale.",
				action: reply.canTurnOff ? "stop" : undefined,
				isWarning: true,
			};
		case "error":
			return {
				state: reply.state,
				statusLabel: "Error",
				copy: "Something went wrong talking to Tailscale. Try again.",
			};
	}
}

/** One plain sentence for any failed request, never raw CLI output or server internals. */
export function plainSecureAccessError(
	cause: unknown,
	kind: "load" | "action" | "handoff" | "qr",
): string {
	if (kind === "qr") return "Couldn't create a sign-in code. Try again.";
	if (cause instanceof ApiError) {
		if (cause.status === 403) return "This can only be done from this computer's own address.";
		if (cause.status === 409) return "Secure access is off. Turn it on first.";
	}
	if (kind === "load") return "Couldn't check secure access. Try again.";
	if (kind === "handoff") return "Couldn't open the secure address. Try again.";
	return "Something went wrong talking to Tailscale. Try again.";
}

/**
 * Validate a hand-off link returned by `POST /api/secure-access/handoff` before opening it:
 * must be `https:`, match the expected device address's origin, target `/signin`, carry
 * no userinfo, no `#` (even a lone trailing `#`), and exactly one non-empty `token` query
 * parameter with no other parameters. Returns the normalised URL or `undefined` if rejected.
 */
export function safeHandoffUrl(
	url: string,
	expectedAddress: string | undefined,
): string | undefined {
	if (!url || !expectedAddress || url.includes("#")) return undefined;
	let parsed: URL;
	let expected: URL;
	try {
		parsed = new URL(url);
		expected = new URL(expectedAddress);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" || expected.protocol !== "https:") return undefined;
	if (parsed.origin !== expected.origin) return undefined;
	if (parsed.pathname !== "/signin") return undefined;
	if (parsed.username !== "" || parsed.password !== "") return undefined;
	const entries = [...parsed.searchParams.entries()];
	if (entries.length !== 1) return undefined;
	const [key, value] = entries[0] as [string, string];
	if (key !== "token" || value === "") return undefined;
	return `${expected.origin}/signin?token=${encodeURIComponent(value)}`;
}

/** SVG geometry and whole-pixel dimensions for one QR code. */
export type QrSvgData = {
	viewBoxSize: number;
	d: string;
	pixelsPerModule: number;
	sizePx: number;
};

/** Compute whole CSS pixels per module (min 3) and exact SVG width/height for `viewBoxSize`. */
export function qrPixelSize(
	viewBoxSize: number,
	targetPx = QR_TARGET_PX,
): { pixelsPerModule: number; sizePx: number } {
	const pixelsPerModule = Math.max(QR_MIN_MODULE_PX, Math.floor(targetPx / viewBoxSize));
	return {
		pixelsPerModule,
		sizePx: viewBoxSize * pixelsPerModule,
	};
}

/** Validate `url` with `safeHandoffUrl` and encode it into a single-path QR SVG with quiet zone 4. */
export function buildQrSvg(
	url: string,
	expectedAddress: string | undefined,
	targetPx = QR_TARGET_PX,
): QrSvgData | undefined {
	const safe = safeHandoffUrl(url, expectedAddress);
	if (!safe) return undefined;
	try {
		const matrix = encodeQr(safe);
		const { viewBoxSize, d } = qrSvgPath(matrix, 4);
		const { pixelsPerModule, sizePx } = qrPixelSize(viewBoxSize, targetPx);
		return { viewBoxSize, d, pixelsPerModule, sizePx };
	} catch {
		return undefined;
	}
}

export type QrAnnouncement = "shown" | "hidden" | undefined;

/** Persistent polite live-region summary for the current state (reused for QR shown/hidden announcements). */
export function stateAnnouncement(
	view: SecureAccessView | undefined,
	qrAnnouncement?: QrAnnouncement,
): string {
	if (!view) return "";
	if (view.state === "on") {
		if (qrAnnouncement === "shown") return "Sign-in QR code shown";
		if (qrAnnouncement === "hidden") return "Sign-in QR code hidden";
		if (view.address) return `Secure access: On at ${view.address}`;
	}
	if (view.state === "exposed") {
		return "Secure access: Exposed, this computer's secure address is open to the whole internet";
	}
	return `Secure access: ${view.statusLabel}`;
}

/** Copy the secure address while mounted; reports a plain sentence if clipboard is unavailable or rejects. */
export async function copySecureAddress(
	clipboard: { writeText?(data: string): Promise<void> } | undefined,
	address: string | undefined,
	isMounted: () => boolean,
	onCopied: () => void,
	onError: (message: string) => void,
): Promise<void> {
	if (!address) return;
	if (!clipboard?.writeText) {
		if (isMounted()) onError("Couldn't copy the address.");
		return;
	}
	try {
		await clipboard.writeText(address);
		if (isMounted()) onCopied();
	} catch {
		if (isMounted()) onError("Couldn't copy the address.");
	}
}

/** The four API calls the controller drives (`api.ts` in the browser; a fake in tests). */
export type SecureAccessClient = {
	get(): Promise<SecureAccessInfo>;
	on(): Promise<SecureAccessInfo>;
	off(): Promise<SecureAccessInfo>;
	handoff(): Promise<{ url: string }>;
};

/** What the controller reports back to the card (or a test's log). */
export type SecureAccessOwner = {
	apply(reply: SecureAccessInfo): void;
	busy(active: boolean): void;
	error(message: string | undefined): void;
	handoff(url: string): void;
	onUnauthorized(): void;
	qr?(svg: QrSvgData | undefined, announcement?: QrAnnouncement): void;
	qrBusy?(active: boolean): void;
};

/**
 * Coordinates reads, Start/Stop/Open requests, and one-time QR sign-in codes:
 *  - sequence-numbered reads so a stale reply cannot overwrite a newer one (same rule as ConnectApps's loader);
 *  - one action in flight at a time, disabling buttons while it runs;
 *  - monotonic QR sequence counter so a late handoff after Hide/Stop/unmount is discarded, plus an in-flight lock;
 *  - visibility gating so a Start or Show QR code never mints or renders a QR while the tab is hidden;
 *  - automatic 120 s timer to clear the QR code, reset by New code;
 *  - a 401 signs out like the rest of Settings; every other failure shows one plain sentence.
 */
export type SecureAccessController = {
	load(): Promise<void>;
	start(): Promise<void>;
	stop(): Promise<void>;
	openOnThisComputer(): Promise<void>;
	showQr(): Promise<void>;
	newQrCode(): Promise<void>;
	hideQr(): void;
	/** Copy the currently shown QR code's bare one-time token synchronously inside a click handler. */
	copyQrToken(
		clipboard: { writeText?(data: string): Promise<void> } | undefined,
		onCopied: () => void,
		onError: (message: string) => void,
	): Promise<void>;
	dispose(): void;
};

export type SecureAccessControllerOptions = {
	loopback?: boolean;
	qrHideMs?: number;
	isVisible?: () => boolean;
};

/** Create the controller for one mounted Secure access card. */
export function createSecureAccessController(
	client: SecureAccessClient,
	owner: SecureAccessOwner,
	options?: SecureAccessControllerOptions,
): SecureAccessController {
	let newest = 0;
	let inFlight = false;
	let signedOut = false;
	let expectedAddress: string | undefined;
	let currentState: SecureAccessState | undefined;
	let qrSeq = 0;
	let qrInFlightSeq = 0;
	let qrShown = false;
	let currentQrToken: string | undefined;
	let qrTimer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	const loopback = options?.loopback ?? true;
	const qrHideMs = options?.qrHideMs ?? QR_HIDE_MS;
	const isVisible = options?.isVisible ?? (() => true);

	const clearQrTimer = (): void => {
		if (qrTimer !== undefined) {
			clearTimeout(qrTimer);
			qrTimer = undefined;
		}
	};

	const clearQr = (announce: boolean): void => {
		qrSeq += 1;
		qrInFlightSeq = 0;
		currentQrToken = undefined;
		clearQrTimer();
		const wasShown = qrShown;
		qrShown = false;
		if (!disposed) owner.qrBusy?.(false);
		if (wasShown) {
			owner.qr?.(undefined, announce ? "hidden" : undefined);
		}
	};

	const hideQr = (): void => {
		clearQr(true);
	};

	const signOut = (): void => {
		if (signedOut) return;
		signedOut = true;
		clearQr(false);
		owner.onUnauthorized();
	};

	const applyReply = (reply: SecureAccessInfo): void => {
		const prevState = currentState;
		const prevAddress = expectedAddress;
		currentState = reply.state;
		expectedAddress = reply.state === "on" ? reply.address : undefined;
		if (
			reply.state !== "on" ||
			!reply.address ||
			(prevState === "on" && reply.address !== prevAddress)
		) {
			clearQr(false);
		}
		owner.apply(reply);
	};

	const mintQr = async (): Promise<void> => {
		if (disposed || currentState !== "on" || !expectedAddress) return;
		if (!isVisible()) return;
		if (inFlight) return;
		if (qrInFlightSeq !== 0 && qrInFlightSeq === qrSeq) return;
		const mine = ++qrSeq;
		qrInFlightSeq = mine;
		owner.qrBusy?.(true);
		owner.error(undefined);
		try {
			const { url } = await client.handoff();
			if (disposed || mine !== qrSeq) return;
			if (!isVisible()) {
				clearQr(false);
				return;
			}
			const safe = safeHandoffUrl(url, expectedAddress);
			const svg = safe ? buildQrSvg(safe, expectedAddress) : undefined;
			const token = safe ? (new URL(safe).searchParams.get("token") ?? undefined) : undefined;
			if (!svg || !token) {
				clearQr(true);
				owner.error(plainSecureAccessError(undefined, "qr"));
				return;
			}
			clearQrTimer();
			qrShown = true;
			currentQrToken = token;
			qrTimer = setTimeout(() => {
				if (!disposed && mine === qrSeq) {
					hideQr();
				}
			}, qrHideMs);
			owner.qr?.(svg, "shown");
		} catch (cause) {
			if (disposed || mine !== qrSeq) return;
			if (cause instanceof UnauthorizedError) {
				signOut();
			} else {
				clearQr(true);
				owner.error(plainSecureAccessError(cause, "qr"));
			}
		} finally {
			if (qrInFlightSeq === mine) {
				qrInFlightSeq = 0;
				if (!disposed) owner.qrBusy?.(false);
			}
		}
	};

	const copyQrToken = async (
		clipboard: { writeText?(data: string): Promise<void> } | undefined,
		onCopied: () => void,
		onError: (message: string) => void,
	): Promise<void> => {
		const token = currentQrToken;
		if (disposed || !token) return;
		if (!clipboard?.writeText) {
			onError("Couldn't copy the token.");
			return;
		}
		try {
			// Called synchronously before any await so Safari keeps transient user activation.
			await clipboard.writeText(token);
			if (!disposed && currentQrToken === token) onCopied();
		} catch {
			if (!disposed) onError("Couldn't copy the token.");
		}
	};

	const load = async (): Promise<void> => {
		if (inFlight || disposed) return;
		const mine = ++newest;
		try {
			const reply = await client.get();
			if (!disposed && mine === newest) {
				owner.error(undefined);
				applyReply(reply);
			}
		} catch (cause) {
			if (disposed) return;
			if (cause instanceof UnauthorizedError) signOut();
			else if (mine === newest) owner.error(plainSecureAccessError(cause, "load"));
		}
	};

	const runToggle = async (
		run: () => Promise<SecureAccessInfo>,
		autoQr: boolean,
	): Promise<void> => {
		if (inFlight || disposed) return;
		inFlight = true;
		clearQr(false);
		owner.busy(true);
		owner.error(undefined);
		// Bump before and after the call so an earlier poll cannot overwrite the state we just wrote.
		newest += 1;
		let shouldAutoQr = false;
		try {
			const reply = await run();
			if (disposed) return;
			newest += 1;
			applyReply(reply);
			shouldAutoQr = autoQr && reply.state === "on" && loopback;
		} catch (cause) {
			if (disposed) return;
			if (cause instanceof UnauthorizedError) signOut();
			else owner.error(plainSecureAccessError(cause, "action"));
		} finally {
			inFlight = false;
			if (!disposed) owner.busy(false);
		}
		if (shouldAutoQr) {
			await mintQr();
		}
	};

	const openOnThisComputer = async (): Promise<void> => {
		if (inFlight || disposed) return;
		if (qrInFlightSeq !== 0 && qrInFlightSeq === qrSeq) return;
		inFlight = true;
		owner.busy(true);
		owner.error(undefined);
		try {
			const { url } = await client.handoff();
			if (disposed) return;
			const safe = safeHandoffUrl(url, expectedAddress);
			if (!safe) owner.error(plainSecureAccessError(undefined, "handoff"));
			else owner.handoff(safe);
		} catch (cause) {
			if (disposed) return;
			if (cause instanceof UnauthorizedError) signOut();
			else owner.error(plainSecureAccessError(cause, "handoff"));
		} finally {
			inFlight = false;
			if (!disposed) owner.busy(false);
		}
	};

	const dispose = (): void => {
		disposed = true;
		clearQr(false);
	};

	return {
		load,
		start: () => runToggle(client.on, true),
		stop: () => runToggle(client.off, false),
		openOnThisComputer,
		showQr: mintQr,
		newQrCode: mintQr,
		hideQr,
		copyQrToken,
		dispose,
	};
}
