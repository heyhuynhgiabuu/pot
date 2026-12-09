// Shared async loading hook for Settings panels and the account menu.
import { useCallback, useEffect, useState } from "react";
import { UnauthorizedError } from "./api.ts";

/** Async resource state returned by `useLoad`. */
export type Loaded<T> = { data?: T; error?: string; loading: boolean; reload(): void };

/** Load `load()` once on mount and whenever `reload()` is called, routing 401s to `onUnauthorized`. */
export function useLoad<T>(load: () => Promise<T>, onUnauthorized: () => void): Loaded<T> {
	const [data, setData] = useState<T | undefined>();
	const [error, setError] = useState<string | undefined>();
	const [loading, setLoading] = useState(true);
	const [tick, setTick] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` re-runs the load; `load` is a stable module function
	useEffect(() => {
		let live = true;
		setLoading(true);
		load().then(
			(value) => {
				if (!live) return;
				setData(value);
				setError(undefined);
				setLoading(false);
			},
			(cause: unknown) => {
				if (!live) return;
				if (cause instanceof UnauthorizedError) onUnauthorized();
				else setError(cause instanceof Error ? cause.message : String(cause));
				setLoading(false);
			},
		);
		return () => {
			live = false;
		};
	}, [tick]);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	return { data, error, loading, reload };
}
