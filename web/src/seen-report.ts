// When the browser tells the server "I have seen this chat up to here" (M7b1, docs/m7-design.md N1). Pure.

/** What `useSeen` knows: the open chat's target, its newest entry id, visibility, focus, and what was last sent. */
export type SeenState = {
	/** A bot slug, or `room:<id>`; undefined = no chat is open (a settings page, nothing selected). */
	target: string | undefined;
	/** The newest entry id the chat has loaded (0 = none yet). */
	newest: number;
	/** `document.visibilityState === "visible"`: a chat in a background tab is not being read. */
	visible: boolean;
	/** Window/document has OS input focus (`document.hasFocus()`): unfocused desktop windows must not swallow phone push. */
	focused: boolean;
	/** The id already reported for `target` from this page. */
	reported: number;
};

/** The entry id to report, or undefined: only for an open chat on a visible, focused page past the last report. */
export function seenToReport(state: SeenState): number | undefined {
	if (state.target === undefined || !state.visible || !state.focused) return undefined;
	return state.newest > state.reported ? state.newest : undefined;
}

/** The target name of a group chat, as the server keys it (`room:<id>`; a room id `r1` is also a valid bot address). */
export function roomSeenTarget(roomId: string): string {
	return `room:${roomId}`;
}

/** Last seen report tracked by `useSeen`. */
export type SeenReport = {
	target: string | undefined;
	id: number;
};

/** Resolve a settled `POST /api/seen` report: acknowledge on success, or roll back `reported.id` by 1 only if unchanged. */
export function settleSeenReport(
	reported: SeenReport,
	sent: { target: string; id: number },
	ok: boolean,
): { reported: SeenReport; acknowledge: boolean } {
	if (ok) return { reported, acknowledge: true };
	if (reported.target === sent.target && reported.id === sent.id) {
		return { reported: { target: reported.target, id: sent.id - 1 }, acknowledge: false };
	}
	return { reported, acknowledge: false };
}

/** True when an open empty chat (`newest === 0`) has finished loading with a persisted unread override to clear. */
export function shouldClearEmptyUnread(state: {
	target: string | undefined;
	loaded: boolean;
	newest: number;
	markedUnread: boolean;
	visible: boolean;
	focused: boolean;
	cleared: boolean;
}): boolean {
	return (
		state.target !== undefined &&
		state.loaded &&
		state.newest === 0 &&
		state.markedUnread &&
		state.visible &&
		state.focused &&
		!state.cleared
	);
}
