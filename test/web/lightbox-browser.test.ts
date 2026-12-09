// Mounted-DOM viewport-fit test for the image Lightbox in real headless Chrome with the real built app.css:
// verifies large images (1200x1200 square, 600x1600 portrait, 2400x900 landscape) fit 100% inside .lightbox-stage
// and the viewport without vertical or horizontal overflow at both 1280x800 desktop and 390x844 phone.
// Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildUiCss } from "../../scripts/build-ui.ts";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Chat } from "./web/src/Chat.tsx";
import { AvatarsContext, PrimaryContext } from "./web/src/icons.tsx";
import { closeLightbox, openLightbox, stepLightbox } from "./web/src/lightbox-state.ts";
import { Sidebar } from "./web/src/Sidebar.tsx";

const noop = () => {};
const bot = {
	slug: "pi",
	name: "Pot",
	role: "Main assistant",
	busy: false,
	failed: false,
	lastActivityAt: 1000,
	preview: "Ready",
	hosts: [],
	hostsSource: "bot",
	sandboxed: true,
	primary: true,
	pinned: false,
	pinnedAt: null,
	hidden: false,
	nextRun: null,
};
const handle = {
	chat: { entries: [], live: { busy: false, tools: [] }, cursor: 0, needsRefetch: false, loaded: true, nextBefore: undefined },
	status: "live",
	error: undefined,
	loadingOlder: false,
	loadOlder: async () => {},
	refresh: async () => {},
	react: async () => {},
};
const avatars = new Map([["pi", { shape: "circle", color: 0 }]]);

function Harness({ isMobile }) {
	return createElement(
		PrimaryContext.Provider,
		{ value: "pi" },
		createElement(
			AvatarsContext.Provider,
			{ value: avatars },
			createElement(
				"div",
				{ className: "app" },
				isMobile
					? null
					: createElement(Sidebar, {
							bots: [bot],
							rooms: [],
							selected: "pi",
							rail: false,
							width: 240,
							busyOf: () => false,
							seen: { pi: 1000 },
							now: 5000,
							onSelect: noop,
							onNewBot: noop,
							onConnectApps: noop,
							onLogout: noop,
						}),
				createElement(
					"main",
					{ className: "main" },
					createElement(
						"div",
						{ className: "workspace" },
						createElement(Chat, {
							bot,
							bots: [bot],
							handle,
							onUnauthorized: noop,
							onOpenSites: noop,
						}),
					),
				),
			),
		),
	);
}

const wait = async (predicate, timeoutMs = 6000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const CASES = [
	{ name: "square", path: "square.png", width: 1200, height: 1200 },
	{ name: "portrait", path: "portrait.png", width: 600, height: 1600 },
	{ name: "landscape", path: "landscape.png", width: 2400, height: 900 },
];

async function measureCase(expected) {
	const loaded = await wait(() => {
		const img = document.querySelector(".lightbox-img");
		return (
			img !== null &&
			img.complete &&
			img.naturalWidth === expected.width &&
			img.naturalHeight === expected.height
		);
	});
	await settle();
	const stage = document.querySelector(".lightbox-stage");
	const img = document.querySelector(".lightbox-img");
	const stageRect = stage.getBoundingClientRect();
	const imgRect = img.getBoundingClientRect();
	const vw = window.innerWidth;
	const vh = window.innerHeight;
	const sw = document.documentElement.scrollWidth;
	const fits =
		loaded &&
		imgRect.width > 0 &&
		imgRect.height > 0 &&
		imgRect.top >= stageRect.top - 1 &&
		imgRect.left >= stageRect.left - 1 &&
		imgRect.bottom <= stageRect.bottom + 1 &&
		imgRect.right <= stageRect.right + 1 &&
		imgRect.bottom <= vh &&
		sw <= vw;
	return {
		name: expected.name,
		fits,
		loaded,
		vw,
		vh,
		sw,
		stage: [Math.round(stageRect.left), Math.round(stageRect.top), Math.round(stageRect.right), Math.round(stageRect.bottom)],
		img: [Math.round(imgRect.left), Math.round(imgRect.top), Math.round(imgRect.right), Math.round(imgRect.bottom)],
		size: [Math.round(imgRect.width), Math.round(imgRect.height)],
	};
}

const out = [];
const note = (value) => out.push(value);

void (async () => {
	try {
		const isMobile = window.frameElement?.id === "mobile";
		const label = isMobile ? "mobile" : "desktop";
		const rootEl = document.querySelector("#root");
		flushSync(() => createRoot(rootEl).render(createElement(Harness, { isMobile })));

		// Single 1200x1200 image (no filmstrip)
		flushSync(() => openLightbox("pi", "square.png"));
		const single = await measureCase(CASES[0]);
		note(label + "_single=" + JSON.stringify(single));

		// Multi-image filmstrip: square (1200x1200), portrait (600x1600), landscape (2400x900)
		flushSync(() => openLightbox("pi", "square.png", CASES.map((c) => c.path)));
		for (let i = 0; i < CASES.length; i++) {
			if (i > 0) flushSync(() => stepLightbox(1));
			const res = await measureCase(CASES[i]);
			note(label + "_" + CASES[i].name + "=" + JSON.stringify(res));
		}
		flushSync(() => closeLightbox());
	} catch (error) {
		note("ERROR=" + String(error?.stack ?? error).slice(0, 400));
	}
	document.body.dataset.report = out.join(" | ");
})();
`;

function svgImage(width: number, height: number, fill: string): Buffer {
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${fill}"/></svg>`,
	);
}

test("Lightbox (browser DOM): large square, portrait, and landscape images fit inside .lightbox-stage and viewport at 1280x800 and 390x844", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-lightbox-browser-"));
	let server: http.Server | undefined;
	try {
		const jsPath = path.join(dir, "fixture.js");
		const cssPath = path.join(dir, "app.css");
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			format: "esm",
			jsx: "automatic",
			outfile: jsPath,
			logLevel: "silent",
		});
		await buildUiCss(cssPath);
		const jsBytes = readFileSync(jsPath);
		const cssBytes = readFileSync(cssPath);
		const images = new Map<string, Buffer>([
			["square.png", svgImage(1200, 1200, "#2563eb")],
			["portrait.png", svgImage(600, 1600, "#16a34a")],
			["landscape.png", svgImage(2400, 900, "#dc2626")],
		]);

		const frameHtml =
			'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
		const indexHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Lightbox Viewport Fit</title></head><body>
<iframe id="desktop" width="1280" height="800" src="/frame.html"></iframe>
<iframe id="mobile" width="390" height="844" src="/frame.html"></iframe>
<script>
const wait = setInterval(() => {
	const d = document.getElementById("desktop").contentDocument?.body?.dataset.report;
	const m = document.getElementById("mobile").contentDocument?.body?.dataset.report;
	if (d && m) { clearInterval(wait); document.body.dataset.report = d + " || " + m; }
}, 50);
</script></body></html>`;

		server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname === "/") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(indexHtml);
				return;
			}
			if (url.pathname === "/frame.html") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(frameHtml);
				return;
			}
			if (url.pathname === "/app.css") {
				res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
				res.end(cssBytes);
				return;
			}
			if (url.pathname === "/fixture.js") {
				res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
				res.end(jsBytes);
				return;
			}
			if (url.pathname === "/api/bots/pi/library/file") {
				const img = images.get(url.searchParams.get("path") ?? "");
				if (img) {
					res.writeHead(200, { "Content-Type": "image/svg+xml" });
					res.end(img);
					return;
				}
			}
			res.writeHead(404);
			res.end("Not found");
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("server bind failed");

		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${addr.port}/`,
			workDir: dir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=12000", "--window-size=1400,1000"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = (stdout.match(/data-report="([^"]*)"/)?.[1] ?? "")
			.replaceAll("&quot;", '"')
			.replaceAll("&#x27;", "'");
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		for (const viewport of ["desktop", "mobile"]) {
			for (const kind of ["single", "square", "portrait", "landscape"]) {
				const key = `${viewport}_${kind}`;
				const match = report.match(new RegExp(`${key}=(\\{[^|]+\\})`));
				assert.ok(match?.[1], `missing report for ${key}`);
				const data = JSON.parse(match[1]) as {
					fits: boolean;
					loaded: boolean;
					vw: number;
					vh: number;
					sw: number;
					stage: [number, number, number, number];
					img: [number, number, number, number];
					size: [number, number];
				};
				assert.equal(data.loaded, true, `${key} loaded at natural dimensions`);
				assert.equal(data.fits, true, `${key} fits inside stage and viewport: ${match[1]}`);
				assert.ok(data.size[0] > 0 && data.size[1] > 0, `${key} non-zero size: ${match[1]}`);
				assert.ok(data.img[1] >= data.stage[1] - 1, `${key} img.top >= stage.top - 1`);
				assert.ok(data.img[0] >= data.stage[0] - 1, `${key} img.left >= stage.left - 1`);
				assert.ok(data.img[3] <= data.stage[3] + 1, `${key} img.bottom <= stage.bottom + 1`);
				assert.ok(data.img[2] <= data.stage[2] + 1, `${key} img.right <= stage.right + 1`);
				assert.ok(data.img[3] <= data.vh, `${key} img.bottom <= window.innerHeight`);
				assert.ok(data.sw <= data.vw, `${key} scrollWidth <= innerWidth`);
			}
		}
	} finally {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		const cleanupWarning = await removeTempDir(dir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
