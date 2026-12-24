// React hook owning the app's single `/api/sync/stream` connection and topic subscription registry.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SyncTopic } from "../../src/shared/sync.ts";
import { openSyncStream } from "./sync-stream.ts";

/** Shared subscription interface passed to hooks whose polling loops yield to `/api/sync/stream`. */
export type SyncBus = {
	live: boolean;
	subscribe: (topic: SyncTopic, listener: () => void) => () => void;
};

/** Manage `/api/sync/stream` while signed in and dispatch topic invalidations or full resets to subscribers. */
export function useSyncStream(
	signedOut: "expired" | "logout" | undefined,
	expired: () => void,
): SyncBus {
	const [live, setLive] = useState(false);
	const listenersRef = useRef(new Map<SyncTopic, Set<() => void>>());

	const subscribe = useCallback((topic: SyncTopic, listener: () => void): (() => void) => {
		let set = listenersRef.current.get(topic);
		if (!set) {
			set = new Set();
			listenersRef.current.set(topic, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set && set.size === 0) listenersRef.current.delete(topic);
		};
	}, []);

	useEffect(() => {
		if (signedOut) {
			setLive(false);
			return;
		}
		const dispatch = (topics?: readonly SyncTopic[]): void => {
			const seen = new Set<() => void>();
			const keys = topics ?? [...listenersRef.current.keys()];
			for (const topic of keys) {
				const set = listenersRef.current.get(topic);
				if (!set) continue;
				for (const listener of [...set]) {
					if (seen.has(listener)) continue;
					seen.add(listener);
					listener();
				}
			}
		};
		return openSyncStream({
			onTopics: (topics) => dispatch(topics),
			onReset: () => dispatch(),
			onLiveChange: setLive,
			onUnauthorized: expired,
		});
	}, [signedOut, expired]);

	return useMemo(() => ({ live, subscribe }), [live, subscribe]);
}
