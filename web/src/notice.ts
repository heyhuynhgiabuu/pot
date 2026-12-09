// When the shell's notice (App.tsx `Notice`) dismisses itself. Injectable timer in the notify-policy style, so the
// differentiation is checked with the fake clock (test/web/notice.test.ts).

/** How long a transient notice (a rename, a warning, a problem) stays before it dismisses itself. */
export const NOTICE_MS = 4500;

/** `setTimeout` as a cancel function (the shape of `FakeTimers.setTimer`). */
export type SetTimer = (fn: () => void, ms: number) => () => void;

const defaultSetTimer: SetTimer = (fn, ms) => {
	const timer = setTimeout(fn, ms);
	return () => clearTimeout(timer);
};

/**
 * The self-dismissal of a notice, as a React effect body: a notice that `stays` (a template import's result — the
 * server's lines are the only record of what the file did and did not get) never dismisses itself; it leaves through
 * its Dismiss button. Any other notice dismisses after `NOTICE_MS`. Returns the cancel function, or undefined when
 * nothing is pending.
 */
export function noticeDismissal(
	stays: boolean,
	onDismiss: () => void,
	setTimer: SetTimer = defaultSetTimer,
): (() => void) | undefined {
	return stays ? undefined : setTimer(onDismiss, NOTICE_MS);
}
