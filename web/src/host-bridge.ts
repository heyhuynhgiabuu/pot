// Minimal versioned host bridge (v1) for native Apple shells (apps/pot-mac), modeled on earendil-works/pi
// apps/p4/plugins/host-bridge/transport.ts: strict feature detection, closed message schemas, zero-op in normal browsers.
import { parseOpenTarget } from "./open-target.ts";

/** Wire protocol version spoken by `potHost` (v1). */
export const HOST_BRIDGE_VERSION = 1;
const HANDLER_NAME = "potHost";
const HOST_EVENT_NAME = "pot-host";

/** Theme preference synchronized between web Settings and an enclosing native shell. */
export type HostTheme = "system" | "light" | "dark";
type HostChannel = { postMessage(message: unknown): void };
type HostWindow = {
	location?: { hash: string };
	addEventListener?: (type: string, listener: (event: Event) => void) => void;
	removeEventListener?: (type: string, listener: (event: Event) => void) => void;
};
type HostGlobals = {
	readonly webkit?: { readonly messageHandlers?: Record<string, HostChannel | undefined> };
	readonly window?: HostWindow;
	readonly requestAnimationFrame?: (fn: () => void) => number;
	readonly cancelAnimationFrame?: (handle: number) => void;
};

type HostPageMessage =
	| { version: typeof HOST_BRIDGE_VERSION; kind: "hello"; appearance: HostTheme }
	| { version: typeof HOST_BRIDGE_VERSION; kind: "ready" }
	| { version: typeof HOST_BRIDGE_VERSION; kind: "appearance"; preference: HostTheme }
	| { version: typeof HOST_BRIDGE_VERSION; kind: "badge"; count: number };

function hostGlobals(): HostGlobals {
	return globalThis as unknown as HostGlobals;
}

function hostChannel(): HostChannel | undefined {
	const channel = hostGlobals().webkit?.messageHandlers?.[HANDLER_NAME];
	return typeof channel?.postMessage === "function" ? channel : undefined;
}

function send(message: HostPageMessage): void {
	try {
		hostChannel()?.postMessage(message);
	} catch {
		// Host teardown must never break the web UI.
	}
}

function parseOpenEvent(value: unknown): string | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (
		!Object.hasOwn(record, "version") ||
		!Object.hasOwn(record, "kind") ||
		!Object.hasOwn(record, "target") ||
		Object.keys(record).length !== 3
	) {
		return undefined;
	}
	if (record.version !== HOST_BRIDGE_VERSION || record.kind !== "open") return undefined;
	const target = parseOpenTarget(record.target);
	if (!target) return undefined;
	return target.kind === "room" ? `room:${target.id}` : target.slug;
}

/** Notify the enclosing native shell of the current attention badge count (no-op in browsers/PWAs). */
export function notifyHostBadge(count: number): void {
	if (!hostChannel()) return;
	const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
	send({ version: HOST_BRIDGE_VERSION, kind: "badge", count: safe });
}

/**
 * Connect the page to an enclosing native shell (`webkit.messageHandlers.potHost`).
 * Sends `hello`, `ready` (after first paint), and `appearance` updates; handles validated `open` events.
 * Returns a disposer function; returns a no-op outside a native host.
 */
export function initHostBridge(options: {
	readTheme: () => HostTheme;
	subscribeTheme: (listener: () => void) => () => void;
	onOpenTarget?: (target: string) => void;
}): () => void {
	if (!hostChannel()) return () => {};
	const g = hostGlobals();
	const onOpenTarget =
		options.onOpenTarget ??
		((target: string) => {
			if (g.window?.location) {
				g.window.location.hash = `#/open/${encodeURIComponent(target)}`;
			}
		});
	let disposed = false;
	let lastTheme = options.readTheme();
	send({ version: HOST_BRIDGE_VERSION, kind: "hello", appearance: lastTheme });

	const unsubscribe = options.subscribeTheme(() => {
		const next = options.readTheme();
		if (next === lastTheme) return;
		lastTheme = next;
		send({ version: HOST_BRIDGE_VERSION, kind: "appearance", preference: next });
	});

	const onHostEvent = (event: Event): void => {
		if (disposed) return;
		const target = parseOpenEvent((event as CustomEvent<unknown>).detail);
		if (target !== undefined) onOpenTarget(target);
	};
	g.window?.addEventListener?.(HOST_EVENT_NAME, onHostEvent);

	const raf = g.requestAnimationFrame;
	let cancelReady: () => void;
	if (typeof raf === "function") {
		const handle = raf(() => {
			if (!disposed) send({ version: HOST_BRIDGE_VERSION, kind: "ready" });
		});
		cancelReady = () => g.cancelAnimationFrame?.(handle);
	} else {
		const timer = setTimeout(() => {
			if (!disposed) send({ version: HOST_BRIDGE_VERSION, kind: "ready" });
		}, 0);
		cancelReady = () => clearTimeout(timer);
	}

	return () => {
		disposed = true;
		unsubscribe();
		g.window?.removeEventListener?.(HOST_EVENT_NAME, onHostEvent);
		cancelReady();
	};
}
