// Real-browser React 19 reconciler test for lazy timeline card boundaries, LazyBoundary unmount reset, and
// useChatScroll waiting on suspended/failed lazy JobCard targets. Skipped when Chrome is not installed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { dumpDom, findChromeOrSkip, removeTempDir } from "../helpers/chrome-dom.ts";

const root = path.resolve(import.meta.dirname, "../..");

const entry = `
import { createElement as h, Suspense, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TimelineCardBoundary } from "./web/src/Chat.tsx";
import { LazyBoundary, lazyScreen } from "./web/src/LazyBoundary.tsx";
import { useChatScroll } from "./web/src/useChatScroll.ts";

const wait = async (predicate, timeoutMs = 2000) => {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return false;
};

function MountedPing({ onMount }) {
	useEffect(() => {
		onMount();
	}, [onMount]);
	return null;
}

function makeFlakyScreen(label) {
	let tries = 0;
	let resets = 0;
	const [Screen, rawReset] = lazyScreen(() => {
		tries += 1;
		if (tries === 1) return Promise.reject(new Error("chunk 404"));
		return Promise.resolve(() => h("div", { className: "loaded-card" }, label + ":" + tries));
	});
	const reset = () => {
		resets += 1;
		rawReset();
	};
	return { Screen, reset, stats: () => ({ tries, resets }) };
}

function SiblingHarness({ flaky }) {
	const [retryGen, setRetryGen] = useState(0);
	const onRetry = useCallback(() => setRetryGen((g) => g + 1), []);
	return h(
		"div",
		{ id: "siblings" },
		h(
			TimelineCardBoundary,
			{ key: "a", resetKey: "pi", retryGen, onReset: flaky.reset, onRetry },
			h(Suspense, { fallback: null }, h(flaky.Screen, {})),
		),
		h(
			TimelineCardBoundary,
			{ key: "b", resetKey: "pi", retryGen, onReset: flaky.reset, onRetry },
			h(Suspense, { fallback: null }, h(flaky.Screen, {})),
		),
	);
}

function ResetKeyHarness({ flaky, setSlugRef }) {
	const [slug, setSlug] = useState("pi");
	setSlugRef.current = setSlug;
	return h(
		"div",
		{ id: "reset-key" },
		h(
			TimelineCardBoundary,
			{ resetKey: slug, onReset: flaky.reset },
			h(Suspense, { fallback: null }, h(flaky.Screen, {})),
		),
	);
}

function RemountCardHarness({ flaky, setSlugRef }) {
	const [slug, setSlug] = useState("pi");
	setSlugRef.current = setSlug;
	return h(
		"div",
		{ id: "remount-card" },
		h(
			TimelineCardBoundary,
			{ key: slug, resetKey: slug, onReset: flaky.reset },
			h(Suspense, { fallback: null }, h(flaky.Screen, {})),
		),
	);
}

function RemountLazyHarness({ flaky, setSlugRef }) {
	const [slug, setSlug] = useState("pi");
	setSlugRef.current = setSlug;
	return h(
		"div",
		{ id: "remount-lazy" },
		h(
			LazyBoundary,
			{ key: slug, title: "Delete template", active: true, onReset: flaky.reset, onClose: () => {} },
			h(Suspense, { fallback: null }, h(flaky.Screen, {})),
		),
	);
}

function JumpHarness({ mode, id, nonce, stats }) {
	const [tick, setTick] = useState(0);
	const [failed, setFailed] = useState(false);
	const [openEntry, setOpenEntry] = useState({ id, nonce });
	const [Screen] = useState(() => {
		const [Comp] = lazyScreen(() =>
			mode === "reject"
				? Promise.reject(new Error("job chunk failed"))
				: new Promise((resolve) =>
						setTimeout(
							() =>
								resolve(() =>
									h("article", { id: "job-card-" + id, tabIndex: -1 }, "Job " + id),
								),
							150,
						),
					),
		);
		return Comp;
	});
	const onMount = useCallback(() => setTick((n) => n + 1), []);
	const onError = useCallback(() => setFailed(true), []);
	const { scroller } = useChatScroll({
		entriesLength: 1,
		firstKey: id,
		newestEntryId: id,
		lastOwnEntry: undefined,
		liveSig: "0/0/0/false",
		loaded: true,
		needsRefetch: false,
		nextBefore: undefined,
		loadingOlder: false,
		error: undefined,
		loadOlder: async () => {
			stats.loadOlder += 1;
		},
		openEntry,
		pendingTarget: !failed,
		pendingTargetFailed: failed,
		targetVersion: tick,
		onEntryNotFound: () => {
			stats.notFound += 1;
		},
		onEntryLoadFailed: () => {
			stats.loadFailed += 1;
		},
		onEntryTooFar: () => {
			stats.tooFar += 1;
		},
		onEntrySettled: (n) => {
			stats.settled.push(n);
			setOpenEntry((curr) => (curr?.nonce === n ? undefined : curr));
		},
		openCard: undefined,
	});
	return h(
		"div",
		{ ref: scroller },
		h(
			TimelineCardBoundary,
			{ resetKey: "pi", onReset: () => {}, onError },
			h(Suspense, { fallback: null }, h(Screen, {}), h(MountedPing, { onMount })),
		),
	);
}

void (async () => {
	const results = {};
	try {
		const container = document.querySelector("#root");

		// 1. Two siblings share one lazyScreen: Retry on card 1 calls onReset once and recovers BOTH.
		{
			const flaky = makeFlakyScreen("sib");
			const r = createRoot(container);
			r.render(h(SiblingHarness, { flaky }));
			const bothFailed = await wait(
				() => container.querySelectorAll('#siblings .note[role="alert"]').length === 2,
			);
			const noDialog = container.querySelectorAll("dialog").length === 0;
			container.querySelector('#siblings .note button')?.click();
			const bothLoaded = await wait(
				() => container.querySelectorAll("#siblings .loaded-card").length === 2,
			);
			const st = flaky.stats();
			results.siblings = { bothFailed, noDialog, bothLoaded, resets: st.resets, tries: st.tries };
			r.unmount();
		}

		// 2. Mounted resetKey change recovers automatically without user clicking Retry.
		{
			const flaky = makeFlakyScreen("rk");
			const setSlugRef = { current: null };
			const r = createRoot(container);
			r.render(h(ResetKeyHarness, { flaky, setSlugRef }));
			const failed = await wait(() => container.querySelector('#reset-key .note[role="alert"]') !== null);
			setSlugRef.current("scout");
			const recovered = await wait(() => container.querySelector("#reset-key .loaded-card") !== null);
			const st = flaky.stats();
			results.resetKey = { failed, recovered, resets: st.resets, tries: st.tries };
			r.unmount();
		}

		// 3a. Unmount/remount (key={slug}) resets TimelineCardBoundary's rejected lazyScreen.
		{
			const flaky = makeFlakyScreen("rc");
			const setSlugRef = { current: null };
			const r = createRoot(container);
			r.render(h(RemountCardHarness, { flaky, setSlugRef }));
			const failed = await wait(() => container.querySelector('#remount-card .note[role="alert"]') !== null);
			setSlugRef.current("scout");
			const recovered = await wait(() => container.querySelector("#remount-card .loaded-card") !== null);
			const st = flaky.stats();
			results.remountCard = { failed, recovered, resets: st.resets, tries: st.tries };
			r.unmount();
		}

		// 3b. Unmount/remount (key={slug}) resets LazyBoundary's rejected lazyScreen.
		{
			const flaky = makeFlakyScreen("rl");
			const setSlugRef = { current: null };
			const r = createRoot(container);
			r.render(h(RemountLazyHarness, { flaky, setSlugRef }));
			const failed = await wait(() => container.querySelector("#remount-lazy dialog") !== null);
			setSlugRef.current("scout");
			const recovered = await wait(() => container.querySelector("#remount-lazy .loaded-card") !== null);
			const st = flaky.stats();
			results.remountLazy = { failed, recovered, resets: st.resets, tries: st.tries };
			r.unmount();
		}

		// 4a. Delayed lazy JobCard: useChatScroll waits, focuses #job-card-42, never fires not-found or loadOlder.
		{
			const stats = { notFound: 0, loadOlder: 0, loadFailed: 0, tooFar: 0, settled: [] };
			const r = createRoot(container);
			r.render(h(JumpHarness, { mode: "delay", id: 42, nonce: 1, stats }));
			const settled = await wait(
				() => document.activeElement?.id === "job-card-42" && stats.settled.includes(1),
			);
			results.jumpDelay = { settled, ...stats };
			r.unmount();
		}

		// 4b. Rejected lazy JobCard: useChatScroll settles with load-failed without hanging.
		{
			const stats = { notFound: 0, loadOlder: 0, loadFailed: 0, tooFar: 0, settled: [] };
			const r = createRoot(container);
			r.render(h(JumpHarness, { mode: "reject", id: 99, nonce: 2, stats }));
			const settled = await wait(() => stats.settled.includes(2));
			results.jumpReject = { settled, ...stats };
			r.unmount();
		}

		const ok =
			results.siblings.bothFailed &&
			results.siblings.noDialog &&
			results.siblings.bothLoaded &&
			results.siblings.resets === 1 &&
			results.siblings.tries === 2 &&
			results.resetKey.failed &&
			results.resetKey.recovered &&
			results.resetKey.resets === 1 &&
			results.resetKey.tries === 2 &&
			results.remountCard.failed &&
			results.remountCard.recovered &&
			results.remountCard.tries === 2 &&
			results.remountLazy.failed &&
			results.remountLazy.recovered &&
			results.remountLazy.tries === 2 &&
			results.jumpDelay.settled &&
			results.jumpDelay.notFound === 0 &&
			results.jumpDelay.loadOlder === 0 &&
			results.jumpDelay.loadFailed === 0 &&
			results.jumpReject.settled &&
			results.jumpReject.loadFailed === 1 &&
			results.jumpReject.notFound === 0 &&
			results.jumpReject.loadOlder === 0;
		document.body.dataset.report = "ok=" + ok + " results=" + JSON.stringify(results);
	} catch (err) {
		document.body.dataset.report = "ERROR=" + (err instanceof Error ? err.message : String(err));
	}
})();
`;

test("lazy timeline cards, LazyBoundary unmount reset, and useChatScroll jump (browser E2E)", async (t) => {
	const chrome = findChromeOrSkip(t);
	if (chrome === undefined) return;
	const workDir = mkdtempSync(path.join(os.tmpdir(), "pot-lazy-cards-"));
	const jsPath = path.join(workDir, "app.js");
	let server: http.Server | undefined;
	try {
		await build({
			stdin: { contents: entry, resolveDir: root, loader: "ts" },
			bundle: true,
			format: "esm",
			jsx: "automatic",
			outfile: jsPath,
			logLevel: "silent",
		});
		const js = readFileSync(jsPath);
		server = http.createServer((req, res) => {
			if (req.url === "/app.js") {
				res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
				res.end(js);
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				'<!doctype html><html><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>',
			);
		});
		await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("server bind failed");
		const stdout = await dumpDom({
			chrome,
			url: `http://127.0.0.1:${addr.port}/`,
			workDir,
			readyPattern: /data-report="[^"]*"/,
			extraArgs: ["--virtual-time-budget=8000", "--window-size=1280,900"],
			diagnostic: (message) => t.diagnostic(message),
		});
		const report = stdout.match(/data-report="([^"]*)"/)?.[1] ?? "";
		t.diagnostic(`report: ${report}`);
		assert.doesNotMatch(report, /ERROR=/);
		assert.match(report, /ok=true/);
	} finally {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		const cleanupWarning = await removeTempDir(workDir);
		if (cleanupWarning) t.diagnostic(cleanupWarning);
	}
});
