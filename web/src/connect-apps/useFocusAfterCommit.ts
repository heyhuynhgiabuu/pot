// Shared post-commit focus helper for Connect apps views and dialogs.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

// Layout effects run synchronously after DOM mutations and before paint, avoiding any focus flash; fall back to
// `useEffect` on the server so SSR never logs a `useLayoutEffect` warning.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export type FocusTarget = () => HTMLElement | null | undefined;

/**
 * Schedules focus on the element returned by `target` after React commits the next render. Calling this again before
 * the commit replaces the pending target so intermediate elements never receive focus.
 */
export function useFocusAfterCommit(): (target: FocusTarget) => void {
	const pending = useRef<FocusTarget | null>(null);
	const [commit, setCommit] = useState(0);

	const focusAfterCommit = useCallback((target: FocusTarget): void => {
		pending.current = target;
		setCommit((count) => count + 1);
	}, []);

	useIsomorphicLayoutEffect(() => {
		const target = pending.current;
		if (!target) return;
		pending.current = null;
		const element = target();
		if (element?.isConnected) element.focus();
		// Keyed on the counter: an unrelated commit flushed before ours must not consume the pending target early.
	}, [commit]);

	return focusAfterCommit;
}
