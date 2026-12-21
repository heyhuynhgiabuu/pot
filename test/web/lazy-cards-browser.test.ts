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

function makeFlakyScreen(label, alwaysFail = false) {
	let tries = 0;
	let resets = 0;
	const [Screen, rawReset] = lazyScreen(() => {
		tries += 1;
		if (alwaysFail || tries === 1) return Promise.reject(new Error("chunk 404"));
		return Promise.resolve(() => h("div", { className: "loaded-card" }, label + ":" + tries));
	});
	const reset = () => {
		const before = rawReset.generation?.();
		rawReset();
		if (rawReset.generation?.() !== before) resets += 1;
	};
	reset.generation = rawReset.generation;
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

function UnmountThenJumpHarness({ setStepRef, stats, alwaysFail = false }) {
	const [step, setStep] = useState("fail10");
	const [tick, setTick] = useState(0);
	const [failedEntries, setFailedEntries] = useState(() => new Set());
	const [openEntry, setOpenEntry] = useState(undefined);
	const [lazy] = useState(() => {
		let tries = 0;
		const [Screen, rawReset] = lazyScreen(() => {
			tries += 1;
			if (tries === 1) return Promise.reject(new Error("job chunk failed"));
			if (alwaysFail) return Promise.reject(new Error("job chunk failed again"));
			return new Promise((resolve) =>
				setTimeout(
					() =>
						resolve(({ id }) => h("article", { id: "job-card-" + id, tabIndex: -1 }, "Job " + id)),
					150,
				),
			);
		});
		return { Screen, reset: rawReset, tries: () => tries };
	});
	setStepRef.current = (next) => {
		setStep(next);
		if (next === "jump20") setOpenEntry({ id: 20, nonce: 1 });
		if (next === "jump10") setOpenEntry({ id: 10, nonce: 1 });
	};
	const onMount = useCallback(() => setTick((n) => n + 1), []);
	const markFailed = useCallback((entry) => {
		setFailedEntries((prev) => {
			const next = new Set(prev);
			next.add(entry);
			return next;
		});
	}, []);
	const clearFailed = useCallback((entry) => {
		setFailedEntries((prev) => {
			if (!prev.has(entry)) return prev;
			const next = new Set(prev);
			next.delete(entry);
			return next;
		});
	}, []);
	const items = step === "fail10" || step === "jump10" ? [10] : step === "jump20" ? [20] : [];
	const targetEntries = openEntry ? items.filter((id) => id === openEntry.id) : [];
	const pendingTarget = targetEntries.some((id) => !failedEntries.has(id));
	const pendingTargetFailed = targetEntries.length > 0 && !pendingTarget;
	const { scroller } = useChatScroll({
		entriesLength: items.length,
		firstKey: items[0] ?? 0,
		newestEntryId: items.at(-1) ?? 0,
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
		pendingTarget,
		pendingTargetFailed,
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
	stats.tries = lazy.tries;
	return h(
		"div",
		{ id: "unmount-jump", ref: scroller },
		items.map((id) =>
			h(
				TimelineCardBoundary,
				{
					key: "job-" + id,
					resetKey: "pi",
					onReset: lazy.reset,
					onError: () => markFailed(id),
					onClearError: () => clearFailed(id),
				},
				h(Suspense, { fallback: null }, h(lazy.Screen, { id }), h(MountedPing, { onMount })),
			),
		),
	);
}

function Sibling404Harness({ flaky, setCountRef }) {
	const [count, setCount] = useState(1);
	setCountRef.current = setCount;
	return h(
		"div",
		{ id: "sib-404" },
		Array.from({ length: count }, (_, idx) =>
			h(
				TimelineCardBoundary,
				{ key: "c" + idx, resetKey: "pi", onReset: flaky.reset },
				h(Suspense, { fallback: null }, h(flaky.Screen, {})),
			),
		),
	);
}

function ThrowingSiblingHarness({ setModeRef, life }) {
	const [mode, setMode] = useState("onlyA");
	setModeRef.current = setMode;
	const [lazy] = useState(() =>
		lazyScreen(async () => ({ bad }) => {
			if (bad) throw new Error("sync render boom");
			useEffect(() => {
				life.aMounts += 1;
				return () => {
					life.aUnmounts += 1;
				};
			}, []);
			return h("div", { className: "healthy-card" }, "A");
		}),
	);
	const [Screen, reset] = lazy;
	return h(
		"div",
		{ id: "throw-sib" },
		h(
			TimelineCardBoundary,
			{ key: "a", resetKey: "pi", onReset: reset },
			h(Suspense, { fallback: null }, h(Screen, { bad: false })),
		),
		mode === "withB"
			? h(
					TimelineCardBoundary,
					{ key: "b", resetKey: "pi", onReset: reset },
					h(Suspense, { fallback: null }, h(Screen, { bad: true })),
				)
			: null,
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

		// 5. Failed JobCard #10 unmounts, clearing failed entry and resetting lazyScreen; cold jump to #20 succeeds.
		{
			const stats = { notFound: 0, loadOlder: 0, loadFailed: 0, tooFar: 0, settled: [], tries: () => 0 };
			const setStepRef = { current: null };
			const r = createRoot(container);
			r.render(h(UnmountThenJumpHarness, { setStepRef, stats }));
			const failed = await wait(() => container.querySelector('#unmount-jump .note[role="alert"]') !== null);
			setStepRef.current("jump20");
			const focused = await wait(
				() => document.activeElement?.id === "job-card-20" && stats.settled.includes(1),
			);
			results.unmountThenJump = {
				failed,
				focused,
				loadFailed: stats.loadFailed,
				notFound: stats.notFound,
				loadOlder: stats.loadOlder,
				tries: stats.tries(),
			};
			r.unmount();
		}

		// 6. Mounting new siblings while a chunk permanently 404s causes zero auto-retry storms.
		{
			const flaky = makeFlakyScreen("perm", true);
			const setCountRef = { current: null };
			const r = createRoot(container);
			r.render(h(Sibling404Harness, { flaky, setCountRef }));
			await wait(() => container.querySelectorAll('#sib-404 .note[role="alert"]').length === 1);
			setCountRef.current(2);
			await wait(() => container.querySelectorAll('#sib-404 .note[role="alert"]').length === 2);
			setCountRef.current(3);
			const allFailed = await wait(
				() => container.querySelectorAll('#sib-404 .note[role="alert"]').length === 3,
			);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const st = flaky.stats();
			results.siblingOn404 = { allFailed, tries: st.tries, resets: st.resets };
			r.unmount();
		}

		// 7. A synchronously throwing sibling (and its unmount) never unmounts a healthy sibling.
		{
			const life = { aMounts: 0, aUnmounts: 0 };
			const setModeRef = { current: null };
			const r = createRoot(container);
			r.render(h(ThrowingSiblingHarness, { setModeRef, life }));
			const mountedA = await wait(() => container.querySelector("#throw-sib .healthy-card") !== null);
			setModeRef.current("withB");
			const caughtB = await wait(() => container.querySelector('#throw-sib .note[role="alert"]') !== null);
			setModeRef.current("onlyA");
			await wait(() => container.querySelector('#throw-sib .note[role="alert"]') === null);
			results.throwingSibling = { mountedA, caughtB, aMounts: life.aMounts, aUnmounts: life.aUnmounts };
			r.unmount();
		}

		// 8. Keyed replacement #10 -> #20 where gen=1 also rejects settles jump with load-failed (never hangs).
		{
			const stats = { notFound: 0, loadOlder: 0, loadFailed: 0, tooFar: 0, settled: [], tries: () => 0 };
			const setStepRef = { current: null };
			const r = createRoot(container);
			r.render(h(UnmountThenJumpHarness, { setStepRef, stats, alwaysFail: true }));
			const failed = await wait(() => container.querySelector('#unmount-jump .note[role="alert"]') !== null);
			setStepRef.current("jump20");
			const settled = await wait(() => stats.settled.includes(1));
			results.unmountThenJumpAlwaysFail = {
				failed,
				settled,
				loadFailed: stats.loadFailed,
				notFound: stats.notFound,
				tries: stats.tries(),
			};
			r.unmount();
		}

		// 9. Clicking Retry when gen=1 also rejects still marks entry failed and settles jump with load-failed.
		{
			const stats = { notFound: 0, loadOlder: 0, loadFailed: 0, tooFar: 0, settled: [], tries: () => 0 };
			const setStepRef = { current: null };
			const r = createRoot(container);
			r.render(h(UnmountThenJumpHarness, { setStepRef, stats, alwaysFail: true }));
			await wait(() => container.querySelector('#unmount-jump .note[role="alert"]') !== null);
			container.querySelector("#unmount-jump .note button")?.click();
			await wait(() => stats.tries() === 2 && container.querySelector('#unmount-jump .note[role="alert"]') !== null);
			setStepRef.current("jump10");
			const settled = await wait(() => stats.settled.includes(1));
			results.retryFailsAgain = {
				settled,
				loadFailed: stats.loadFailed,
				notFound: stats.notFound,
				tries: stats.tries(),
			};
			r.unmount();
		}

		// 10. Synchronous throw inside lazyScreen factory is caught and marks lazyScreen failed (reset bumps generation).
		{
			let shouldThrow = true;
			const [SyncScreen, syncReset] = lazyScreen(() => {
				if (shouldThrow) throw new Error("sync boom");
				return Promise.resolve(() => h("div", { className: "sync-ok" }, "ok"));
			});
			const r = createRoot(container);
			r.render(
				h(
					TimelineCardBoundary,
					{ resetKey: "pi", onReset: syncReset },
					h(Suspense, { fallback: null }, h(SyncScreen, {})),
				),
			);
			const caught = await wait(() => container.querySelector('#root .note[role="alert"]') !== null);
			const genBefore = syncReset.generation?.();
			shouldThrow = false;
			container.querySelector("#root .note button")?.click();
			const recovered = await wait(() => container.querySelector("#root .sync-ok") !== null);
			const genAfter = syncReset.generation?.();
			results.syncThrow = { caught, recovered, genBefore, genAfter };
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
			results.remountCard.resets === 1 &&
			results.remountCard.tries === 2 &&
			results.remountLazy.failed &&
			results.remountLazy.recovered &&
			results.remountLazy.resets === 1 &&
			results.remountLazy.tries === 2 &&
			results.jumpDelay.settled &&
			results.jumpDelay.notFound === 0 &&
			results.jumpDelay.loadOlder === 0 &&
			results.jumpDelay.loadFailed === 0 &&
			results.jumpReject.settled &&
			results.jumpReject.loadFailed === 1 &&
			results.jumpReject.notFound === 0 &&
			results.jumpReject.loadOlder === 0 &&
			results.unmountThenJump.failed &&
			results.unmountThenJump.focused &&
			results.unmountThenJump.loadFailed === 0 &&
			results.unmountThenJump.notFound === 0 &&
			results.unmountThenJump.loadOlder === 0 &&
			results.unmountThenJump.tries === 2 &&
			results.siblingOn404.allFailed &&
			results.siblingOn404.tries === 1 &&
			results.siblingOn404.resets === 0 &&
			results.throwingSibling.mountedA &&
			results.throwingSibling.caughtB &&
			results.throwingSibling.aMounts === 1 &&
			results.throwingSibling.aUnmounts === 0 &&
			results.unmountThenJumpAlwaysFail.failed &&
			results.unmountThenJumpAlwaysFail.settled &&
			results.unmountThenJumpAlwaysFail.loadFailed === 1 &&
			results.unmountThenJumpAlwaysFail.notFound === 0 &&
			results.unmountThenJumpAlwaysFail.tries === 2 &&
			results.retryFailsAgain.settled &&
			results.retryFailsAgain.loadFailed === 1 &&
			results.retryFailsAgain.notFound === 0 &&
			results.retryFailsAgain.tries === 2 &&
			results.syncThrow.caught &&
			results.syncThrow.recovered &&
			results.syncThrow.genBefore === 0 &&
			results.syncThrow.genAfter === 1;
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
