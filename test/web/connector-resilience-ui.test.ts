// UI SSR tests for BotConnectorsSection Retry button (Slice A):
// verifies the compact Retry button renders ONLY for `state === "unavailable"` (and shows disabled "Retrying…" while in
// flight), and never renders for `"ready"`, `"reconnect"`, `"needs-credential"`, or `"needs-setup"`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import type { BotInfo, ConnectorServerInfo, ConnectorStatusInfo } from "../../web/src/api.ts";

const root = path.resolve(import.meta.dirname, "../..");

const ENTRY = `
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { BotConnectorsSection } from "./web/src/BotConnectors.tsx";
import { setLocaleForTest } from "./web/src/i18n.ts";
import { VI_MESSAGES } from "./web/src/i18n-vi.ts";
const noop = () => {};
export function renderBotConnectors(props, lang = "en") {
	try {
		setLocaleForTest(lang, lang === "vi" ? VI_MESSAGES : undefined);
		return renderToString(createElement(BotConnectorsSection, { botName: "Pi", onChanged: noop, onUnauthorized: noop, ...props }));
	} finally {
		setLocaleForTest("en");
	}
}
`;

type Ssr = {
	renderBotConnectors(props: Record<string, unknown>, lang?: "en" | "vi"): string;
};

async function withSsr(use: (ssr: Ssr) => void): Promise<void> {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-connector-resilience-ssr-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		await build({
			stdin: { contents: ENTRY, resolveDir: root, loader: "ts", sourcefile: "resilience-ssr.ts" },
			bundle: true,
			platform: "node",
			format: "cjs",
			jsx: "automatic",
			outfile,
			logLevel: "silent",
		});
		use(createRequire(import.meta.url)(outfile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const clean = (html: string): string => html.replaceAll("<!-- -->", "");

function makeBot(servers: readonly string[]): BotInfo {
	return {
		slug: "pi",
		name: "Pi",
		role: "Main bot",
		busy: false,
		failed: false,
		lastActivityAt: 0,
		preview: "",
		hosts: [],
		hostsSource: "global",
		sandboxed: false,
		primary: true,
		pinned: false,
		pinnedAt: null,
		hidden: false,
		nextRun: null,
		connectors: servers.map((server) => ({
			server,
			account: "default",
			tools: {},
			status: "unavailable",
		})),
	};
}

function makeServer(name: string): ConnectorServerInfo {
	return {
		name,
		origin: `https://${name}.example.com`,
		requiresCredential: false,
		kind: null,
	};
}

test("BotConnectorsSection shows Retry only for state === unavailable and Retrying… when in flight (SSR)", async () => {
	await withSsr((ssr) => {
		const states: ConnectorStatusInfo["state"][] = [
			"unavailable",
			"ready",
			"reconnect",
			"needs-credential",
			"needs-setup",
		];
		const servers = states.map((state) => makeServer(`srv-${state}`));
		const statuses: ConnectorStatusInfo[] = states.map((state) => ({
			server: `srv-${state}`,
			account: "default",
			state,
			...(state === "unavailable" ? { detail: "connection refused" } : {}),
		}));
		const bot = makeBot(servers.map((s) => s.name));

		const html = clean(
			ssr.renderBotConnectors({
				bot,
				initial: { servers, statuses, catalogs: {} },
			}),
		);

		const blockFor = (serverName: string): string => {
			const start = html.indexOf(`data-server="${serverName}"`);
			assert.ok(start >= 0, `missing block for ${serverName}`);
			const next = html.indexOf('data-server="', start + 1);
			return next >= 0 ? html.slice(start, next) : html.slice(start);
		};

		const unavailableBlock = blockFor("srv-unavailable");
		assert.match(
			unavailableBlock,
			/<button type="button" class="ghost small">Retry<\/button>/,
			"unavailable connector renders compact Retry button",
		);
		assert.match(unavailableBlock, /connection refused/);

		for (const state of ["ready", "reconnect", "needs-credential", "needs-setup"] as const) {
			const block = blockFor(`srv-${state}`);
			assert.doesNotMatch(block, />Retry</, `state "${state}" must not render a Retry button`);
			assert.doesNotMatch(block, />Retrying…</, `state "${state}" must not render Retrying…`);
		}

		// In-flight retrying state: disabled button with "Retrying…".
		const retryingHtml = clean(
			ssr.renderBotConnectors({
				bot: makeBot(["srv-unavailable"]),
				initial: {
					servers: [makeServer("srv-unavailable")],
					statuses: [
						{
							server: "srv-unavailable",
							account: "default",
							state: "unavailable",
							detail: "connection refused",
						},
					],
					catalogs: {},
					retrying: { "srv-unavailable": true },
				},
			}),
		);
		assert.match(
			retryingHtml,
			/<button type="button" class="ghost small" disabled="">Retrying…<\/button>/,
		);

		// Vietnamese locale check.
		const viIdle = clean(
			ssr.renderBotConnectors(
				{
					bot: makeBot(["srv-unavailable"]),
					initial: {
						servers: [makeServer("srv-unavailable")],
						statuses: [{ server: "srv-unavailable", account: "default", state: "unavailable" }],
						catalogs: {},
					},
				},
				"vi",
			),
		);
		assert.match(viIdle, />Thử lại</);

		const viRetrying = clean(
			ssr.renderBotConnectors(
				{
					bot: makeBot(["srv-unavailable"]),
					initial: {
						servers: [makeServer("srv-unavailable")],
						statuses: [{ server: "srv-unavailable", account: "default", state: "unavailable" }],
						catalogs: {},
						retrying: { "srv-unavailable": true },
					},
				},
				"vi",
			),
		);
		assert.match(viRetrying, /disabled="">Đang thử lại…</);
	});
});
