// Minimal versioned host bridge tests (web/src/host-bridge.ts): no-op in browsers, closed v1 wire schema in native shells.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { before } from "node:test";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../..");

type BridgeModule = {
	HOST_BRIDGE_VERSION: number;
	initHostBridge(options: {
		readTheme: () => "system" | "light" | "dark";
		subscribeTheme: (listener: () => void) => () => void;
		onOpenTarget?: (target: string) => void;
	}): () => void;
	notifyHostBadge(count: number): void;
	readAppearance(): { theme: "system" | "light" | "dark" };
	subscribeAppearance(listener: () => void): () => void;
	setAppearance(change: { theme: "system" | "light" | "dark" }): void;
};

let bridge: BridgeModule;

before(async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-bridge-"));
	try {
		const outfile = path.join(dir, "bridge.cjs");
		await build({
			stdin: {
				contents: `
					export { HOST_BRIDGE_VERSION, initHostBridge, notifyHostBadge } from "./web/src/host-bridge.ts";
					export { readAppearance, setAppearance, subscribeAppearance } from "./web/src/appearance.ts";
				`,
				resolveDir: root,
				loader: "ts",
				sourcefile: "bridge-entry.ts",
			},
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile,
			logLevel: "silent",
		});
		bridge = createRequire(import.meta.url)(outfile) as BridgeModule;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function installFakeHost() {
	const posted: unknown[] = [];
	const listeners = new Map<string, Set<(event: Event) => void>>();
	const g = globalThis as Record<string, unknown>;
	const prevWebkit = g.webkit;
	const prevWindow = g.window;
	const prevRaf = g.requestAnimationFrame;
	const prevCaf = g.cancelAnimationFrame;

	const rafCallbacks: (() => void)[] = [];
	g.webkit = {
		messageHandlers: {
			potHost: {
				postMessage(message: unknown) {
					posted.push(message);
				},
			},
		},
	};
	g.window = {
		location: { hash: "" },
		addEventListener(type: string, fn: (event: Event) => void) {
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(fn);
		},
		removeEventListener(type: string, fn: (event: Event) => void) {
			listeners.get(type)?.delete(fn);
		},
		dispatchEvent(event: Event) {
			for (const fn of listeners.get(event.type) ?? []) fn(event);
			return true;
		},
	};
	g.requestAnimationFrame = (fn: () => void) => {
		rafCallbacks.push(fn);
		return rafCallbacks.length;
	};
	g.cancelAnimationFrame = () => {};

	return {
		posted,
		flushRaf() {
			const pending = rafCallbacks.splice(0, rafCallbacks.length);
			for (const fn of pending) fn();
		},
		emitHost(detail: unknown) {
			const event = new CustomEvent("pot-host", { detail });
			(g.window as { dispatchEvent(event: Event): boolean }).dispatchEvent(event);
		},
		restore() {
			if (prevWebkit === undefined) delete g.webkit;
			else g.webkit = prevWebkit;
			if (prevWindow === undefined) delete g.window;
			else g.window = prevWindow;
			if (prevRaf === undefined) delete g.requestAnimationFrame;
			else g.requestAnimationFrame = prevRaf;
			if (prevCaf === undefined) delete g.cancelAnimationFrame;
			else g.cancelAnimationFrame = prevCaf;
		},
	};
}

test("host bridge is a complete no-op outside a native host", () => {
	const g = globalThis as Record<string, unknown>;
	const prevWebkit = g.webkit;
	delete g.webkit;
	try {
		const dispose = bridge.initHostBridge({
			readTheme: () => bridge.readAppearance().theme,
			subscribeTheme: bridge.subscribeAppearance,
			onOpenTarget: () => {
				throw new Error("should never fire");
			},
		});
		bridge.notifyHostBadge(3);
		dispose();
	} finally {
		if (prevWebkit !== undefined) g.webkit = prevWebkit;
	}
});

test("host bridge sends hello/ready/appearance/badge and validates incoming open targets strictly", () => {
	const host = installFakeHost();
	try {
		const opened: string[] = [];
		const dispose = bridge.initHostBridge({
			readTheme: () => bridge.readAppearance().theme,
			subscribeTheme: bridge.subscribeAppearance,
			onOpenTarget: (target) => opened.push(target),
		});
		assert.deepEqual(host.posted, [
			{ version: bridge.HOST_BRIDGE_VERSION, kind: "hello", appearance: "system" },
		]);

		host.flushRaf();
		assert.deepEqual(host.posted[1], { version: bridge.HOST_BRIDGE_VERSION, kind: "ready" });

		bridge.setAppearance({ theme: "dark" });
		assert.deepEqual(host.posted[2], {
			version: bridge.HOST_BRIDGE_VERSION,
			kind: "appearance",
			preference: "dark",
		});

		bridge.notifyHostBadge(4);
		bridge.notifyHostBadge(-2);
		assert.deepEqual(host.posted[3], {
			version: bridge.HOST_BRIDGE_VERSION,
			kind: "badge",
			count: 4,
		});
		assert.deepEqual(host.posted[4], {
			version: bridge.HOST_BRIDGE_VERSION,
			kind: "badge",
			count: 0,
		});

		// Valid bot and room targets pass; wrong version, extra keys, unknown kinds, and bad targets are dropped.
		host.emitHost({ version: 1, kind: "open", target: "scout" });
		host.emitHost({ version: 1, kind: "open", target: "room:r12" });
		host.emitHost({ version: 2, kind: "open", target: "pi" });
		host.emitHost({ version: 1, kind: "open", target: "pi", extra: true });
		host.emitHost({ version: 1, kind: "nope", target: "pi" });
		host.emitHost({ version: 1, kind: "open", target: "../evil" });
		host.emitHost({ version: 1, kind: "open", target: "https://evil.example" });
		assert.deepEqual(opened, ["scout", "room:r12"]);

		dispose();
		host.emitHost({ version: 1, kind: "open", target: "pi" });
		assert.deepEqual(opened, ["scout", "room:r12"]);
	} finally {
		bridge.setAppearance({ theme: "system" });
		host.restore();
	}
});
