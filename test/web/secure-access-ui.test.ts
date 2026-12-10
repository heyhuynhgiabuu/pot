// Secure access Settings UI (docs/secure-access-design.md S4): every state's copy and single action, the ordering
// guard, one-in-flight write lock, 401 sign-out, plain error sentences (never CLI text), and the Connect apps pointer.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
	ApiError,
	type ConnectorPresetInfo,
	type SecureAccessInfo,
	type SecureAccessState,
	UnauthorizedError,
} from "../../web/src/api.ts";
import {
	buildQrSvg,
	copySecureAddress,
	createSecureAccessController,
	isClientLoopback,
	plainSecureAccessError,
	QR_HIDE_MS,
	type QrAnnouncement,
	type QrSvgData,
	qrPixelSize,
	type SecureAccessClient,
	safeHandoffUrl,
	secureAccessView,
} from "../../web/src/secure-access.ts";
import { uiCss } from "../helpers/ui-css.ts";

const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);

type SsrApi = {
	renderCard(
		reply: SecureAccessInfo | undefined,
		props?: {
			busy?: boolean;
			qrBusy?: boolean;
			error?: string;
			loopback?: boolean;
			qrSvg?: QrSvgData;
			qrAnnouncement?: QrAnnouncement;
		},
	): string;
	renderConnectRow(withHandler: boolean): string;
	renderConnectDetail(withHandler: boolean): string;
};

async function withSsr(run: (ssr: SsrApi) => void | Promise<void>): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-sa-ssr-"));
	const out = path.join(dir, "bundle.cjs");
	const preset: ConnectorPresetInfo = {
		id: "notion",
		label: "Notion",
		description: "Pages and databases",
		developer: "Notion",
		category: "Productivity",
		website: "notion.so",
		icon: "notion",
		allowWrite: true,
		readOnlyGrant: false,
		state: "not-connected",
		connected: false,
	};
	const contents = `import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SecureAccessViewCard } from "./web/src/SecureAccessCard.tsx";
import { PresetRows, AppDetail } from "./web/src/ConnectApps.tsx";
const preset = ${JSON.stringify(preset)};
export function renderCard(reply, props = {}) {
	return renderToStaticMarkup(React.createElement(SecureAccessViewCard, { reply, ...props }));
}
export function renderConnectRow(withHandler) {
	return renderToStaticMarkup(
		React.createElement(PresetRows, {
			presets: [preset],
			outcomes: { notion: { outcome: "unavailable-here" } },
			loopback: true,
			onOpenSecureAccess: withHandler ? () => {} : undefined,
		})
	);
}
export function renderConnectDetail(withHandler) {
	return renderToStaticMarkup(
		React.createElement(AppDetail, {
			preset,
			view: { text: "App sign-in isn't available here. Open Pot through its secure address.", tone: "unavailable" },
			onConnect: async () => undefined,
			onDisconnect: async () => {},
			onUnauthorized: () => {},
			onOpenSecureAccess: withHandler ? () => {} : undefined,
		})
	);
}
`;
	try {
		await build({
			stdin: { contents, resolveDir: root, loader: "tsx", sourcefile: "sa-ssr.tsx" },
			outfile: out,
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			logLevel: "silent",
		});
		const ssr = require(out) as SsrApi;
		await run(ssr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test("secureAccessView: covers all 14 states with plain copy, no forbidden jargon, and at most one primary action", () => {
	const states: SecureAccessState[] = [
		"unavailable",
		"not-installed",
		"not-running",
		"signed-out",
		"needs-approval",
		"paused",
		"too-old",
		"https-off",
		"needs-permission",
		"address-in-use",
		"ready-off",
		"on",
		"exposed",
		"error",
	];
	for (const state of states) {
		const reply: SecureAccessInfo = {
			state,
			address: state === "on" ? "https://my-mac.tail1234.ts.net" : undefined,
			canTurnOff: state === "on" || state === "exposed",
		};
		const view = secureAccessView(reply);
		if (state === "unavailable") {
			assert.equal(view, undefined);
			continue;
		}
		assert.ok(view, `view for ${state}`);
		assert.doesNotMatch(
			view.copy,
			/\b(host|serve|tailnet|daemon|service|brew)\b/i,
			`${state} avoids jargon`,
		);
		assert.doesNotMatch(view.copy, /PI_BOT_|--bg|--yes/, `${state} avoids CLI/env text`);
		if (state !== "https-off") {
			assert.doesNotMatch(view.copy, /MagicDNS/i, `${state} does not mention MagicDNS`);
		}
		if (state !== "exposed") {
			assert.doesNotMatch(view.copy, /Funnel/i, `${state} does not mention Funnel`);
		}
		assert.doesNotMatch(view.copy, /https?:\/\//, `${state} copy contains no URL`);
		assert.doesNotMatch(
			view.copy,
			/\b[a-z0-9-]+\.(com|net|org|io|app)\b/i,
			`${state} copy shows no web address`,
		);
	}

	assert.equal(
		secureAccessView({ state: "not-running", canTurnOff: false })?.copy,
		"Tailscale isn't running. Open the Tailscale app and sign in, then try again. If you only installed the command-line tool, install the Tailscale app from Tailscale's website instead.",
	);

	assert.equal(secureAccessView({ state: "ready-off", canTurnOff: false })?.action, "start");
	assert.equal(secureAccessView({ state: "needs-permission", canTurnOff: false })?.action, "start");
	assert.equal(
		secureAccessView({ state: "on", address: "https://my-mac.ts.net", canTurnOff: true })?.action,
		"stop",
	);
	assert.equal(secureAccessView({ state: "exposed", canTurnOff: true })?.action, "stop");
	assert.equal(secureAccessView({ state: "exposed", canTurnOff: false })?.action, undefined);
});

test("SecureAccessViewCard (SSR): renders every state, actions, busy disabling, and never leaks tokens/CLI text", async () => {
	await withSsr((ssr) => {
		// Loading skeleton
		const loading = ssr.renderCard(undefined);
		assert.match(loading, /Secure access/);
		assert.match(loading, /skeleton/);

		// Unavailable hides the card
		assert.equal(ssr.renderCard({ state: "unavailable", canTurnOff: false }), "");

		// Non-actionable states
		for (const state of [
			"not-installed",
			"not-running",
			"signed-out",
			"needs-approval",
			"paused",
			"too-old",
			"https-off",
			"address-in-use",
			"error",
		] as const) {
			const html = ssr.renderCard({ state, canTurnOff: false });
			assert.doesNotMatch(html, /<button/, `${state} has no button`);
			assert.doesNotMatch(html, /https?:\/\//, `${state} has no URL`);
			assert.doesNotMatch(html, /<a[\s>]/, `${state} has no link`);
			assert.match(
				html,
				/<p class="hint secure-access-hint" tabindex="-1">/,
				`${state} status text is programmatically focusable`,
			);
			if (state === "not-running") {
				assert.match(html, /Open the Tailscale app and sign in/);
				assert.match(html, /Tailscale&#x27;s website/);
			}
		}

		// ready-off: Start
		const ready = ssr.renderCard({ state: "ready-off", canTurnOff: false });
		assert.match(ready, />Start</);
		assert.doesNotMatch(ready, />Stop</);
		assert.doesNotMatch(ready, /tabindex="-1"/);

		// ready-off busy: button disabled
		const readyBusy = ssr.renderCard({ state: "ready-off", canTurnOff: false }, { busy: true });
		assert.match(readyBusy, /disabled=""/);

		// needs-permission: Start stays enabled for retry
		const perm = ssr.renderCard({ state: "needs-permission", canTurnOff: false });
		assert.match(perm, />Start</);
		assert.doesNotMatch(perm, /tabindex="-1"/);

		// on: address, Copy, Open on this computer, Stop, no token
		const onHtml = ssr.renderCard({
			state: "on",
			address: "https://my-mac.tail1234.ts.net",
			canTurnOff: true,
		});
		assert.match(onHtml, /https:\/\/my-mac\.tail1234\.ts\.net/);
		assert.match(onHtml, />Copy</);
		assert.match(onHtml, />Open on this computer</);
		assert.match(onHtml, />Stop</);
		assert.doesNotMatch(onHtml, /\?token=/);
		assert.doesNotMatch(onHtml, /tabindex="-1"/);

		// exposed with canTurnOff: true -> warning + Stop, never Start, no duplicate role="status"
		const exposedStop = ssr.renderCard({ state: "exposed", canTurnOff: true });
		assert.match(exposedStop, /open to the whole internet/);
		assert.match(exposedStop, />Stop</);
		assert.doesNotMatch(exposedStop, />Start</);
		assert.doesNotMatch(exposedStop, /tabindex="-1"/);
		assert.equal((exposedStop.match(/role="status"/g) ?? []).length, 1);

		// Persistent live region updates per state
		assert.match(
			ready,
			/<span class="sr-only" role="status" aria-live="polite" data-secure-access-status="">Secure access: Off<\/span>/,
		);
		assert.match(
			onHtml,
			/<span class="sr-only" role="status" aria-live="polite" data-secure-access-status="">Secure access: On at https:\/\/my-mac\.tail1234\.ts\.net<\/span>/,
		);
		assert.match(
			exposedStop,
			/<span class="sr-only" role="status" aria-live="polite" data-secure-access-status="">Secure access: Exposed, this computer&#x27;s secure address is open to the whole internet<\/span>/,
		);

		// exposed with canTurnOff: false -> warning, no Stop, never Start
		const exposedNoStop = ssr.renderCard({ state: "exposed", canTurnOff: false });
		assert.match(exposedNoStop, /open to the whole internet/);
		assert.doesNotMatch(exposedNoStop, /<button/);
		assert.match(exposedNoStop, /<div class="secure-access-warning" tabindex="-1">/);

		// Error alert
		const errHtml = ssr.renderCard(
			{ state: "ready-off", canTurnOff: false },
			{ error: "Something went wrong talking to Tailscale. Try again." },
		);
		assert.match(errHtml, /Something went wrong talking to Tailscale\. Try again\./);
	});
});

test("controller: ordering guard prevents stale GET from overwriting newer GET or Start/Stop", async () => {
	const firstGet = deferred<SecureAccessInfo>();
	const secondGet = deferred<SecureAccessInfo>();
	const onCall = deferred<SecureAccessInfo>();
	let getCount = 0;

	const applied: SecureAccessInfo[] = [];
	const errors: (string | undefined)[] = [];
	const busyStates: boolean[] = [];

	const client: SecureAccessClient = {
		get: () => (++getCount === 1 ? firstGet.promise : secondGet.promise),
		on: () => onCall.promise,
		off: async () => ({ state: "ready-off", canTurnOff: false }),
		handoff: async () => ({ url: "https://my-mac.ts.net/signin?token=abc" }),
	};

	const controller = createSecureAccessController(client, {
		apply: (reply) => applied.push(reply),
		busy: (active) => busyStates.push(active),
		error: (msg) => errors.push(msg),
		handoff: () => {},
		onUnauthorized: () => {},
	});
	try {
		// Start two overlapping GETs: second resolves first, first resolves late
		const p1 = controller.load();
		const p2 = controller.load();
		secondGet.resolve({ state: "ready-off", canTurnOff: false });
		await p2;
		firstGet.resolve({ state: "not-running", canTurnOff: false });
		await p1;

		assert.deepEqual(applied, [{ state: "ready-off", canTurnOff: false }]);

		// A third GET starts, then Start runs and supersedes it
		const thirdGet = deferred<SecureAccessInfo>();
		client.get = () => thirdGet.promise;
		const p3 = controller.load();
		const pOn = controller.start();
		onCall.resolve({ state: "on", address: "https://my-mac.ts.net", canTurnOff: true });
		await pOn;
		thirdGet.resolve({ state: "ready-off", canTurnOff: false });
		await p3;

		assert.deepEqual(applied, [
			{ state: "ready-off", canTurnOff: false },
			{ state: "on", address: "https://my-mac.ts.net", canTurnOff: true },
		]);
		assert.deepEqual(busyStates, [true, false]);
		assert.ok(errors.every((e) => e === undefined));
	} finally {
		controller.dispose();
	}
});

test("controller: one action in flight at a time, 401 signs out, and failures never expose CLI text", async () => {
	const onCall = deferred<SecureAccessInfo>();
	let onCalls = 0;
	let offCalls = 0;
	let unauthorizedCount = 0;
	const errors: (string | undefined)[] = [];
	const handoffs: string[] = [];

	const client: SecureAccessClient = {
		get: async () => ({ state: "ready-off", canTurnOff: false }),
		on: () => {
			onCalls += 1;
			return onCall.promise;
		},
		off: async () => {
			offCalls += 1;
			return { state: "ready-off", canTurnOff: false };
		},
		handoff: async () => ({ url: "https://my-mac.ts.net/signin?token=one-time" }),
	};

	const controller = createSecureAccessController(client, {
		apply: () => {},
		busy: () => {},
		error: (msg) => errors.push(msg),
		handoff: (url) => handoffs.push(url),
		onUnauthorized: () => {
			unauthorizedCount += 1;
		},
	});
	try {
		// While start() is in flight, a second start() or stop() is ignored
		const pOn = controller.start();
		await controller.start();
		await controller.stop();
		assert.equal(onCalls, 1);
		assert.equal(offCalls, 0);
		onCall.resolve({ state: "on", address: "https://my-mac.ts.net", canTurnOff: true });
		await pOn;

		// Handoff delivers URL after `on` state is applied
		await controller.openOnThisComputer();
		assert.deepEqual(handoffs, ["https://my-mac.ts.net/signin?token=one-time"]);

		// 401 signs out once even across overlapping 401s
		const u1 = deferred<SecureAccessInfo>();
		const u2 = deferred<SecureAccessInfo>();
		let uCount = 0;
		client.get = () => (++uCount === 1 ? u1.promise : u2.promise);
		const pu1 = controller.load();
		const pu2 = controller.load();
		u1.reject(new UnauthorizedError());
		u2.reject(new UnauthorizedError());
		await Promise.all([pu1, pu2]);
		assert.equal(unauthorizedCount, 1);

		// Failure with raw CLI-like message is sanitized to one plain sentence
		client.on = async () => {
			throw new Error("tailscale serve --bg failed: Access denied: serve config denied");
		};
		await controller.start();
		const lastErr = errors[errors.length - 1];
		assert.equal(lastErr, "Something went wrong talking to Tailscale. Try again.");
		assert.doesNotMatch(lastErr ?? "", /tailscale serve|--bg/);

		// 403 and 409 map to plain sentences
		assert.equal(
			plainSecureAccessError(new ApiError(403, "raw"), "handoff"),
			"This can only be done from this computer's own address.",
		);
		assert.equal(
			plainSecureAccessError(new ApiError(409, "raw"), "handoff"),
			"Secure access is off. Turn it on first.",
		);
	} finally {
		controller.dispose();
	}
});

test("Connect apps pointer (SSR): unavailable-here copy renders Open Secure access button", async () => {
	await withSsr((ssr) => {
		const rowHtml = ssr.renderConnectRow(true);
		assert.match(rowHtml, /App sign-in isn&#x27;t available here\./);
		assert.match(rowHtml, />Open Secure access</);

		const detailHtml = ssr.renderConnectDetail(true);
		assert.match(detailHtml, /App sign-in isn&#x27;t available here\./);
		assert.match(detailHtml, />Open Secure access</);
	});
});

test("CSS rules: Secure access styles use semantic tokens only, no bold, --qr-bg/--qr-fg fixed in both themes, and 44px touch targets", () => {
	const css = uiCss();
	const block =
		/button\.ghost\.secure-access-stop[\s\S]*?\.secure-access-qr-actions\s*\{[^}]*\}/.exec(
			css,
		)?.[0];
	assert.ok(block, "secure-access CSS rules exist");
	assert.doesNotMatch(block, /#[0-9a-f]{3,8}/i, "no hex values in secure-access CSS");
	assert.doesNotMatch(block, /font-weight:\s*(600|700|bold)/i, "no bold in secure-access CSS");
	assert.match(
		css,
		/@media\s*\(hover:\s*none\),\s*\(max-width:\s*767px\)\s*\{[\s\S]*?\.setting-control button,[\s\S]*?\.secure-access-actions button,\s*\.secure-access-qr-actions button\s*\{[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px/,
	);
	assert.match(css, /\.secure-access-qr-frame\s*\{[\s\S]*?border:\s*1px solid var\(--line\)/);
	assert.match(css, /\.secure-access-qr-frame\s*\{[\s\S]*?border-radius:\s*var\(--radius-field\)/);

	const rootBlock = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	const darkBlock = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
	const fallbackBlock =
		/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{([^}]*)\}/.exec(
			css,
		)?.[1] ?? "";
	assert.match(rootBlock, /--qr-bg:\s*#ffffff;/);
	assert.match(rootBlock, /--qr-fg:\s*#000000;/);
	assert.doesNotMatch(darkBlock, /--qr-bg|--qr-fg/);
	assert.doesNotMatch(fallbackBlock, /--qr-bg|--qr-fg/);
});

test("SecureAccessCard wiring: same-tab location.assign for handoff, distinct keys for Start/Stop, visibility/unmount clearing, focus management, and derived QrSvgData only in React state", () => {
	const cardSrc = readFileSync(path.join(root, "web/src/SecureAccessCard.tsx"), "utf8");
	assert.match(cardSrc, /window\.location\.assign\(url\)/);
	assert.doesNotMatch(cardSrc, /window\.open/);
	assert.match(cardSrc, /key="start"/);
	assert.match(cardSrc, /key="stop"/);
	assert.match(cardSrc, /startButtonRef/);
	assert.match(cardSrc, /stopButtonRef/);
	assert.match(cardSrc, /statusTextRef/);
	assert.match(cardSrc, /statusTextRef\.current\?\.focus\(\)/);
	assert.match(cardSrc, /pendingToggleFocusRef/);
	assert.match(cardSrc, /visibilityState === "hidden"[\s\S]*?controller\.hideQr\(\)/);
	assert.match(cardSrc, /controller\.dispose\(\)/);
	assert.match(cardSrc, /setQrSvg\(undefined\)/);
	assert.doesNotMatch(cardSrc, /\bqrUrl\b/);
	assert.doesNotMatch(cardSrc, /\bbuildQrSvg\b/);
	assert.match(cardSrc, /document\.visibilityState !== "hidden"/);
	assert.match(cardSrc, /qrPanelRef\.current\?\.contains\(document\.activeElement\)/);
});

test("safeHandoffUrl: accepts exact origin /signin?token=<non-empty> only, rejects missing/empty/extra/duplicate/hash", () => {
	const expected = "https://expected.net";
	assert.equal(
		safeHandoffUrl("https://expected.net/signin?token=abc", expected),
		"https://expected.net/signin?token=abc",
	);
	assert.equal(
		safeHandoffUrl("https://expected.net/signin?token=abc+1", expected),
		"https://expected.net/signin?token=abc%201",
	);
	const bad = [
		"javascript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"http://expected.net/signin?token=abc",
		"https://other.net/signin?token=abc",
		"https://expected.net:8443/signin?token=abc",
		"https://user:pass@expected.net/signin?token=abc",
		"https://expected.net/other?token=abc",
		"https://expected.net/signin",
		"https://expected.net/signin?token=",
		"https://expected.net/signin?other=abc",
		"https://expected.net/signin?token=abc&extra=1",
		"https://expected.net/signin?token=abc&token=def",
		"",
		"/signin?token=abc",
		"https://expected.net/signin?token=abc#",
		"https://expected.net/signin?token=abc#frag",
		"https://expected.evil.net/signin?token=abc",
		"https://expected.net@evil.com/signin?token=abc",
	];
	for (const url of bad) {
		assert.equal(safeHandoffUrl(url, expected), undefined, `rejects ${url}`);
	}
});

test("controller: rejected handoff URL opens nothing and shows plain handoff error", async () => {
	const handoffs: string[] = [];
	const errors: (string | undefined)[] = [];
	const controller = createSecureAccessController(
		{
			get: async () => ({ state: "on", address: "https://my-mac.ts.net", canTurnOff: true }),
			on: async () => ({ state: "on", address: "https://my-mac.ts.net", canTurnOff: true }),
			off: async () => ({ state: "ready-off", canTurnOff: false }),
			handoff: async () => ({ url: "javascript:alert(1)" }),
		},
		{
			apply: () => {},
			busy: () => {},
			error: (msg) => errors.push(msg),
			handoff: (url) => handoffs.push(url),
			onUnauthorized: () => {},
		},
	);
	try {
		await controller.load();
		await controller.openOnThisComputer();
		assert.deepEqual(handoffs, []);
		assert.equal(errors[errors.length - 1], "Couldn't open the secure address. Try again.");
	} finally {
		controller.dispose();
	}
});

test("copySecureAddress: handles missing or rejected clipboard, and ignores resolution after unmount", async () => {
	const errors: string[] = [];
	let copied = 0;

	// Absent writeText
	await copySecureAddress(
		undefined,
		"https://my-mac.ts.net",
		() => true,
		() => {
			copied += 1;
		},
		(msg) => errors.push(msg),
	);
	assert.equal(copied, 0);
	assert.deepEqual(errors, ["Couldn't copy the address."]);

	// Rejected writeText
	await copySecureAddress(
		{ writeText: async () => Promise.reject(new Error("denied")) },
		"https://my-mac.ts.net",
		() => true,
		() => {
			copied += 1;
		},
		(msg) => errors.push(msg),
	);
	assert.equal(copied, 0);
	assert.deepEqual(errors, ["Couldn't copy the address.", "Couldn't copy the address."]);

	// Unmounted before resolve
	let mounted = true;
	const pending = deferred<void>();
	const p = copySecureAddress(
		{ writeText: () => pending.promise },
		"https://my-mac.ts.net",
		() => mounted,
		() => {
			copied += 1;
		},
		(msg) => errors.push(msg),
	);
	mounted = false;
	pending.resolve();
	await p;
	assert.equal(copied, 0);
	assert.equal(errors.length, 2);
});

test("isClientLoopback: accepts localhost, 127.0.0.1, [::1], and ::1; rejects ts.net and empty", () => {
	for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "[::1]", "::1"]) {
		assert.equal(isClientLoopback(host), true, `${host} is loopback`);
	}
	for (const host of ["my-mac.tail1234.ts.net", "example.com", "", undefined]) {
		assert.equal(isClientLoopback(host), false, `${String(host)} is not loopback`);
	}
});

test("qrPixelSize and buildQrSvg: integer module pixels >= 3 and safeHandoffUrl gating", () => {
	for (const viewBoxSize of [29, 37, 45, 49, 53, 57, 61, 65, 77, 81]) {
		const { pixelsPerModule, sizePx } = qrPixelSize(viewBoxSize);
		assert.equal(Number.isInteger(pixelsPerModule), true);
		assert.ok(pixelsPerModule >= 3, `vBS=${viewBoxSize} module px >= 3`);
		assert.equal(sizePx, viewBoxSize * pixelsPerModule);
	}

	const expected = "https://my-mac.tail1234.ts.net";
	const qr = buildQrSvg(`${expected}/signin?token=one-time-secret-token-value`, expected);
	assert.ok(qr, "valid handoff URL produces QR SVG data");
	assert.equal(Number.isInteger(qr.pixelsPerModule), true);
	assert.ok(qr.pixelsPerModule >= 3);
	assert.equal(qr.sizePx, qr.viewBoxSize * qr.pixelsPerModule);
	assert.match(qr.d, /^M \d+ \d+ h \d+ v 1 h -\d+ z/);

	assert.equal(buildQrSvg("https://evil.example/signin?token=abc", expected), undefined);
	assert.equal(buildQrSvg(`${expected}/signin`, expected), undefined);
});

test("SecureAccessViewCard QR (SSR): Show QR code, QR SVG integer module px, no leaked token, non-loopback notice, and copy rules", async () => {
	const address = "https://my-mac.tail1234.ts.net";
	const secretToken = "very-secret-one-time-token-XYZ123";
	const handoffUrl = `${address}/signin?token=${secretToken}`;

	await withSsr((ssr) => {
		// Initial load on `on` (loopback): Show QR code button visible, no QR panel yet
		const initialOn = ssr.renderCard(
			{ state: "on", address, canTurnOff: true },
			{ loopback: true },
		);
		assert.match(initialOn, />Show QR code</);
		assert.match(initialOn, />Copy</);
		assert.match(initialOn, />Open on this computer</);
		assert.doesNotMatch(initialOn, /One-time sign-in QR code/);
		assert.equal((initialOn.match(/role="status"/g) ?? []).length, 2);

		// QR shown: inline SVG with integer module px, no token/token= anywhere in markup, single live region updated
		const qrSvg = buildQrSvg(handoffUrl, address);
		assert.ok(qrSvg, "buildQrSvg produces derived SVG data");
		const qrShown = ssr.renderCard(
			{ state: "on", address, canTurnOff: true },
			{ loopback: true, qrSvg, qrAnnouncement: "shown" },
		);
		assert.doesNotMatch(qrShown, /token=/, "SSR markup never contains token=");
		assert.doesNotMatch(qrShown, new RegExp(secretToken), "SSR markup never contains the token");
		assert.doesNotMatch(qrShown, />Show QR code</);
		assert.match(qrShown, />Copy token</);
		assert.match(qrShown, />New code</);
		assert.match(qrShown, />Hide</);
		assert.match(qrShown, /Sign in on your phone/);
		assert.match(
			qrShown,
			/Scan with your phone&#x27;s camera\. Make sure Tailscale is on and signed in to the same network\./,
		);
		assert.match(qrShown, /Works once\. Hides after 2 minutes\./);
		assert.equal((qrShown.match(/role="status"/g) ?? []).length, 2, "no extra role=status");
		assert.match(
			qrShown,
			/<span class="sr-only" role="status" aria-live="polite" data-secure-access-status="">Sign-in QR code shown<\/span>/,
		);

		// Verify SVG attributes and integer pixelsPerModule
		const svgMatch =
			/<svg class="secure-access-qr-code" role="img" aria-label="One-time sign-in QR code" shape-rendering="crispEdges" viewBox="0 0 (\d+) \1" width="(\d+)" height="\2"><rect width="\1" height="\1" fill="var\(--qr-bg\)"><\/rect><path d="([^"]+)" fill="var\(--qr-fg\)"><\/path><\/svg>/.exec(
				qrShown,
			);
		assert.ok(svgMatch, "QR SVG has required attributes, bg rect, and path");
		const viewBoxSize = Number(svgMatch[1]);
		const widthPx = Number(svgMatch[2]);
		assert.equal(widthPx % viewBoxSize, 0, "SVG width is an exact multiple of viewBoxSize");
		assert.ok(widthPx / viewBoxSize >= 3, "pixels per module is >= 3");

		// QR hidden announcement
		const qrHidden = ssr.renderCard(
			{ state: "on", address, canTurnOff: true },
			{ loopback: true, qrAnnouncement: "hidden" },
		);
		assert.equal((qrHidden.match(/role="status"/g) ?? []).length, 2, "no extra role=status");
		assert.match(
			qrHidden,
			/<span class="sr-only" role="status" aria-live="polite" data-secure-access-status="">Sign-in QR code hidden<\/span>/,
		);

		// Non-loopback (e.g. ts.net): hides Open on this computer, keeps Copy, Stop, Show QR code, and QR panel
		const nonLoopback = ssr.renderCard(
			{ state: "on", address, canTurnOff: true },
			{ loopback: false },
		);
		assert.match(nonLoopback, />Copy</);
		assert.match(nonLoopback, />Stop</);
		assert.match(nonLoopback, />Show QR code</);
		assert.doesNotMatch(nonLoopback, />Open on this computer</);
		assert.doesNotMatch(nonLoopback, /Open Pot on this computer to sign in another device\./);

		const nonLoopbackQr = ssr.renderCard(
			{ state: "on", address, canTurnOff: true },
			{ loopback: false, qrSvg },
		);
		assert.match(nonLoopbackQr, /One-time sign-in QR code/);
		assert.match(nonLoopbackQr, />Copy token</);
		assert.doesNotMatch(nonLoopbackQr, />Open on this computer</);

		// Copy rules on QR panel and non-loopback copy (strip the device's own address first)
		const textOnly = qrShown
			.replaceAll(address, "")
			.replace(/<[^>]*>/g, " ")
			.replace(/&#x27;/g, "'");
		const remoteText = nonLoopback
			.replaceAll(address, "")
			.replace(/<[^>]*>/g, " ")
			.replace(/&#x27;/g, "'");
		for (const sample of [textOnly, remoteText]) {
			assert.doesNotMatch(sample, /\b(host|serve|tailnet|daemon|service|brew)\b/i);
			assert.doesNotMatch(
				sample,
				/\b(slug|allowlist|egress|hosts?|conversation id|livedoc|tool calls?|inherited)\b/i,
			);
			assert.doesNotMatch(sample, /https?:\/\//);
			assert.doesNotMatch(sample, /\b[a-z0-9-]+\.(com|net|org|io|app)\b/i);
		}
	});
});

test("controller QR lifecycle: start->on auto-mints once, load->on does not mint, clear rules, late handoff discarded, and 120s timer", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const address = "https://my-mac.ts.net";
	let handoffCount = 0;
	const qrEvents: Array<{ svg: QrSvgData | undefined; announcement: QrAnnouncement }> = [];
	const lastQr = () => qrEvents[qrEvents.length - 1];
	const errors: Array<string | undefined> = [];
	const svgFor = (tok: string) => buildQrSvg(`${address}/signin?token=${tok}`, address);

	const client: SecureAccessClient = {
		get: async () => ({ state: "on", address, canTurnOff: true }),
		on: async () => ({ state: "on", address, canTurnOff: true }),
		off: async () => ({ state: "ready-off", canTurnOff: false }),
		handoff: async () => {
			handoffCount += 1;
			return { url: `${address}/signin?token=tok-${handoffCount}` };
		},
	};

	const controller = createSecureAccessController(
		client,
		{
			apply: () => {},
			busy: () => {},
			error: (msg) => errors.push(msg),
			handoff: () => {},
			onUnauthorized: () => {},
			qr: (svg, announcement) => qrEvents.push({ svg, announcement }),
		},
		{ loopback: true },
	);
	let remoteController: ReturnType<typeof createSecureAccessController> | undefined;

	try {
		// 1. load() landing on `on` does NOT call handoff
		await controller.load();
		assert.equal(handoffCount, 0);
		assert.deepEqual(qrEvents, []);

		// 2. start() -> `on` triggers exactly one handoff and shows the derived QR SVG
		await controller.start();
		assert.equal(handoffCount, 1);
		assert.deepEqual(lastQr(), {
			svg: svgFor("tok-1"),
			announcement: "shown",
		});

		// 3. 120 s timer clears QR and announces hidden
		t.mock.timers.tick(QR_HIDE_MS - 1);
		assert.deepEqual(lastQr()?.svg, svgFor("tok-1"));
		t.mock.timers.tick(1);
		assert.deepEqual(lastQr(), { svg: undefined, announcement: "hidden" });

		// 4. showQr() shows QR, New code resets the 120 s timer
		await controller.showQr();
		assert.equal(handoffCount, 2);
		assert.deepEqual(lastQr(), {
			svg: svgFor("tok-2"),
			announcement: "shown",
		});
		t.mock.timers.tick(60_000);
		await controller.newQrCode();
		assert.equal(handoffCount, 3);
		assert.deepEqual(lastQr(), {
			svg: svgFor("tok-3"),
			announcement: "shown",
		});
		// 60 s later (120 s since old code, only 60 s since New code): still visible
		t.mock.timers.tick(60_000);
		assert.deepEqual(lastQr()?.svg, svgFor("tok-3"));
		// Another 60 s: cleared
		t.mock.timers.tick(60_000);
		assert.deepEqual(lastQr(), { svg: undefined, announcement: "hidden" });

		// 5. hideQr() clears it immediately
		await controller.showQr();
		assert.deepEqual(lastQr()?.svg, svgFor("tok-4"));
		controller.hideQr();
		assert.deepEqual(lastQr(), { svg: undefined, announcement: "hidden" });

		// 6. stop() clears it
		await controller.showQr();
		assert.deepEqual(lastQr()?.svg, svgFor("tok-5"));
		await controller.stop();
		assert.deepEqual(lastQr(), { svg: undefined, announcement: undefined });

		// 7. Leaving `on` via poll clears it
		await controller.start();
		assert.deepEqual(lastQr()?.svg, svgFor("tok-6"));
		client.get = async () => ({ state: "exposed", canTurnOff: true });
		await controller.load();
		assert.deepEqual(lastQr(), { svg: undefined, announcement: undefined });

		// 8. Late handoff response after Hide is discarded (monotonic sequence counter)
		client.get = async () => ({ state: "on", address, canTurnOff: true });
		await controller.load();
		const slowHandoff = deferred<{ url: string }>();
		client.handoff = () => slowHandoff.promise;
		const pendingShow = controller.showQr();
		controller.hideQr();
		const countBeforeLate = qrEvents.length;
		slowHandoff.resolve({ url: `${address}/signin?token=late-token` });
		await pendingShow;
		assert.equal(qrEvents.length, countBeforeLate, "late handoff after Hide is discarded");

		// 9. Late handoff response after Stop is discarded
		const slowHandoff2 = deferred<{ url: string }>();
		client.handoff = () => slowHandoff2.promise;
		const pendingShow2 = controller.showQr();
		await controller.stop();
		const countBeforeLateStop = qrEvents.length;
		slowHandoff2.resolve({ url: `${address}/signin?token=late-after-stop` });
		await pendingShow2;
		assert.equal(qrEvents.length, countBeforeLateStop, "late handoff after Stop is discarded");

		// 10. Double-click in-flight lock on showQr
		client.get = async () => ({ state: "on", address, canTurnOff: true });
		await controller.load();
		let lockedCalls = 0;
		const locked = deferred<{ url: string }>();
		client.handoff = () => {
			lockedCalls += 1;
			return locked.promise;
		};
		const c1 = controller.showQr();
		const c2 = controller.showQr();
		assert.equal(lockedCalls, 1, "double click only triggers one handoff");
		locked.resolve({ url: `${address}/signin?token=locked-ok` });
		await Promise.all([c1, c2]);

		// 11. Handoff error shows plain QR error and clears QR
		client.handoff = async () => {
			throw new Error("boom");
		};
		await controller.newQrCode();
		assert.equal(lastQr()?.svg, undefined);
		assert.equal(errors[errors.length - 1], "Couldn't create a sign-in code. Try again.");

		// 12. dispose() clears QR and timer
		client.handoff = async () => ({ url: `${address}/signin?token=before-dispose` });
		await controller.showQr();
		assert.deepEqual(lastQr()?.svg, svgFor("before-dispose"));
		controller.dispose();
		assert.equal(lastQr()?.svg, undefined);

		// 13. Non-loopback start -> on does NOT mint QR
		let remoteHandoffs = 0;
		remoteController = createSecureAccessController(
			{
				get: async () => ({ state: "ready-off", canTurnOff: false }),
				on: async () => ({ state: "on", address, canTurnOff: true }),
				off: async () => ({ state: "ready-off", canTurnOff: false }),
				handoff: async () => {
					remoteHandoffs += 1;
					return { url: `${address}/signin?token=nope` };
				},
			},
			{
				apply: () => {},
				busy: () => {},
				error: () => {},
				handoff: () => {},
				onUnauthorized: () => {},
			},
			{ loopback: false },
		);
		await remoteController.start();
		assert.equal(remoteHandoffs, 0, "off-loopback start never calls handoff");
	} finally {
		controller.dispose();
		remoteController?.dispose();
		t.mock.timers.reset();
	}
});

test("controller QR bug 1: isVisible false while on() or handoff() is pending prevents handoff and QR", async () => {
	const address = "https://my-mac.ts.net";
	const onCall = deferred<SecureAccessInfo>();
	let visible = true;
	let handoffCalls = 0;
	const qrEvents: Array<{ svg: QrSvgData | undefined; announcement: QrAnnouncement }> = [];

	const client: SecureAccessClient = {
		get: async () => ({ state: "ready-off", canTurnOff: false }),
		on: () => onCall.promise,
		off: async () => ({ state: "ready-off", canTurnOff: false }),
		handoff: async () => {
			handoffCalls += 1;
			return { url: `${address}/signin?token=should-not-mint` };
		},
	};

	const controller = createSecureAccessController(
		client,
		{
			apply: () => {},
			busy: () => {},
			error: () => {},
			handoff: () => {},
			onUnauthorized: () => {},
			qr: (svg, announcement) => qrEvents.push({ svg, announcement }),
		},
		{
			loopback: true,
			isVisible: () => visible,
		},
	);
	try {
		const pStart = controller.start();
		visible = false;
		onCall.resolve({ state: "on", address, canTurnOff: true });
		await pStart;
		assert.equal(handoffCalls, 0, "handoff never called when hidden before on() resolves");
		assert.deepEqual(qrEvents, [], "no QR shown when hidden");

		// Also if isVisible flips false while handoff() itself is pending
		visible = true;
		const pendingHandoff = deferred<{ url: string }>();
		client.handoff = () => {
			handoffCalls += 1;
			return pendingHandoff.promise;
		};
		const pShow = controller.showQr();
		visible = false;
		pendingHandoff.resolve({ url: `${address}/signin?token=discard-me` });
		await pShow;
		assert.equal(handoffCalls, 1);
		assert.deepEqual(qrEvents, [], "late handoff discarded when tab became hidden");
	} finally {
		controller.dispose();
	}
});

test("controller QR bug 2: clearQr does not notify owner.qr when no QR was shown", async () => {
	const address = "https://my-mac.ts.net";
	const qrEvents: Array<{ value: unknown; announcement: QrAnnouncement }> = [];
	const errors: Array<string | undefined> = [];

	const client: SecureAccessClient = {
		get: async () => ({ state: "on", address, canTurnOff: true }),
		on: async () => ({ state: "on", address, canTurnOff: true }),
		off: async () => ({ state: "ready-off", canTurnOff: false }),
		handoff: async () => {
			throw new Error("boom");
		},
	};

	const controller = createSecureAccessController(
		client,
		{
			apply: () => {},
			busy: () => {},
			error: (msg) => errors.push(msg),
			handoff: () => {},
			onUnauthorized: () => {},
			qr: (value, announcement) => qrEvents.push({ value, announcement }),
		},
		{ loopback: true },
	);
	try {
		await controller.load();
		controller.hideQr();
		assert.deepEqual(qrEvents, [], "hideQr before any QR was shown does not notify owner.qr");

		await controller.showQr();
		assert.deepEqual(qrEvents, [], "failed showQr when no QR was shown does not notify owner.qr");
		assert.equal(errors[errors.length - 1], "Couldn't create a sign-in code. Try again.");
	} finally {
		controller.dispose();
	}
});

test("controller QR edge cases: 401 signs out, invalid/oversized URL errors, address change clears QR, openOnThisComputer ignored while mintQr in flight", async () => {
	const address = "https://my-mac.ts.net";
	const qrEvents: Array<{ value: unknown; announcement: QrAnnouncement }> = [];
	const errors: Array<string | undefined> = [];
	const handoffs: string[] = [];
	let unauthorizedCount = 0;

	let handoffImpl = async (): Promise<{ url: string }> => ({
		url: `${address}/signin?token=ok-1`,
	});
	let getImpl = async (): Promise<SecureAccessInfo> => ({
		state: "on",
		address,
		canTurnOff: true,
	});

	const controller = createSecureAccessController(
		{
			get: () => getImpl(),
			on: async () => ({ state: "on", address, canTurnOff: true }),
			off: async () => ({ state: "ready-off", canTurnOff: false }),
			handoff: () => handoffImpl(),
		},
		{
			apply: () => {},
			busy: () => {},
			error: (msg) => errors.push(msg),
			handoff: (url) => handoffs.push(url),
			onUnauthorized: () => {
				unauthorizedCount += 1;
			},
			qr: (value, announcement) => qrEvents.push({ value, announcement }),
		},
		{ loopback: true },
	);
	try {
		await controller.load();

		// 1. applyReply clears QR when `on` address changes
		await controller.showQr();
		assert.ok(qrEvents[qrEvents.length - 1]?.value, "QR is shown");
		const nextAddress = "https://renamed-mac.ts.net";
		getImpl = async () => ({ state: "on", address: nextAddress, canTurnOff: true });
		await controller.load();
		assert.deepEqual(qrEvents[qrEvents.length - 1], { value: undefined, announcement: undefined });

		// 2. mintQr getting invalid URL shows error copy and no QR
		handoffImpl = async () => ({ url: "https://evil.example/signin?token=bad" });
		await controller.showQr();
		assert.equal(errors[errors.length - 1], "Couldn't create a sign-in code. Try again.");
		assert.equal(qrEvents[qrEvents.length - 1]?.value, undefined);

		// 3. mintQr getting URL over 362 bytes shows error copy and clears existing QR
		handoffImpl = async () => ({ url: `${nextAddress}/signin?token=ok-2` });
		await controller.showQr();
		assert.ok(qrEvents[qrEvents.length - 1]?.value, "valid QR shown");
		const over362 = `${nextAddress}/signin?token=${"a".repeat(360)}`;
		assert.ok(Buffer.byteLength(over362) > 362);
		handoffImpl = async () => ({ url: over362 });
		await controller.newQrCode();
		assert.equal(errors[errors.length - 1], "Couldn't create a sign-in code. Try again.");
		assert.deepEqual(qrEvents[qrEvents.length - 1], { value: undefined, announcement: "hidden" });

		// 4. openOnThisComputer while mintQr is in flight is ignored
		let handoffCalls = 0;
		const pendingMint = deferred<{ url: string }>();
		handoffImpl = () => {
			handoffCalls += 1;
			return pendingMint.promise;
		};
		const pMint = controller.showQr();
		await controller.openOnThisComputer();
		assert.equal(
			handoffCalls,
			1,
			"openOnThisComputer did not fire a second handoff while mintQr in flight",
		);
		assert.deepEqual(handoffs, []);
		pendingMint.resolve({ url: `${nextAddress}/signin?token=ok-3` });
		await pMint;
		assert.ok(qrEvents[qrEvents.length - 1]?.value, "mintQr completed");

		// 5. mintQr getting 401 signs out and clears QR without error copy
		errors.length = 0;
		handoffImpl = async () => {
			throw new UnauthorizedError();
		};
		await controller.newQrCode();
		assert.equal(unauthorizedCount, 1);
		assert.equal(qrEvents[qrEvents.length - 1]?.value, undefined);
		assert.ok(
			errors.every((e) => e === undefined),
			"401 does not set plain error copy",
		);
	} finally {
		controller.dispose();
	}
});

test("controller remote QR & Copy token: works off-loopback, copies bare token synchronously, clears on Hide/Stop/dispose", async () => {
	const address = "https://my-mac.ts.net";
	const rawToken = "secret-one-time-token-42";
	const qrEvents: Array<{ value: QrSvgData | undefined; announcement: QrAnnouncement }> = [];
	const errors: Array<string | undefined> = [];

	const controller = createSecureAccessController(
		{
			get: async () => ({ state: "on", address, canTurnOff: true }),
			on: async () => ({ state: "on", address, canTurnOff: true }),
			off: async () => ({ state: "ready-off", canTurnOff: false }),
			handoff: async () => ({ url: `${address}/signin?token=${rawToken}` }),
		},
		{
			apply: () => {},
			busy: () => {},
			error: (msg) => errors.push(msg),
			handoff: () => {},
			onUnauthorized: () => {},
			qr: (value, announcement) => qrEvents.push({ value, announcement }),
		},
		{ loopback: false },
	);
	try {
		await controller.load();
		await controller.showQr();
		const shown = qrEvents[qrEvents.length - 1]?.value;
		assert.ok(shown, "remote ts.net controller mints QR");
		assert.equal(JSON.stringify(shown).includes(rawToken), false, "token never enters QrSvgData");

		// Copy token calls clipboard.writeText synchronously with the bare token only.
		let written: string | undefined;
		let copiedCount = 0;
		const copyPromise = controller.copyQrToken(
			{
				writeText(data: string) {
					written = data;
					return Promise.resolve();
				},
			},
			() => {
				copiedCount += 1;
			},
			(msg) => errors.push(msg),
		);
		assert.equal(written, rawToken, "clipboard.writeText invoked synchronously before await");
		await copyPromise;
		assert.equal(copiedCount, 1);

		// Hide clears the closure token so subsequent copyQrToken is a no-op.
		controller.hideQr();
		written = undefined;
		await controller.copyQrToken(
			{
				writeText(data: string) {
					written = data;
					return Promise.resolve();
				},
			},
			() => {
				copiedCount += 1;
			},
			(msg) => errors.push(msg),
		);
		assert.equal(written, undefined, "token cleared on Hide");
		assert.equal(copiedCount, 1);
	} finally {
		controller.dispose();
	}
});
