// Chat header avatar state and one-second completion beat on clean turn finish.
import { useEffect, useRef, useState } from "react";
import { type AvatarState, avatarState, doneBeatNext } from "./avatar.ts";
import type { Turn } from "./turns.ts";

/** Derive the chat header's avatar state and play a brief done beat when a turn closes cleanly. */
export function useChatAvatar(options: {
	failed: boolean;
	approval: boolean;
	busy: boolean;
	working: Turn | undefined;
	closingFailure: Turn["failure"];
}): AvatarState {
	const { failed, approval, busy, working, closingFailure } = options;
	// The "done" beat is the one derived bit: a turn that just closed well plays squash-stretch and ^^ eyes for ~1 s.
	const [doneBeat, setDoneBeat] = useState(false);
	const turnWasOpen = useRef(false);
	const turnOpen = working !== undefined;
	// Read inside the effect, not a dependency: `lastTurn` is a new object on every chat update, and re-running the
	// effect would clear the beat's timer without starting another (the avatar stuck on ^^).
	const closingFailureRef = useRef(closingFailure);
	closingFailureRef.current = closingFailure;
	useEffect(() => {
		const was = turnWasOpen.current;
		turnWasOpen.current = turnOpen;
		// Runs only on an open↔closed transition. A turn opening clears a beat still playing; a turn closing hands the
		// decision to `doneBeatNext` (avatar.ts) — a failure (an abort included) skips the beat, a clean close starts it.
		if (was === turnOpen) return;
		const beat = doneBeatNext({ wasOpen: was, open: turnOpen, failure: closingFailureRef.current });
		setDoneBeat(beat);
		if (!beat) return;
		const timer = setTimeout(() => setDoneBeat(false), 1000);
		return () => clearTimeout(timer);
	}, [turnOpen]);

	return avatarState({
		failed,
		approval,
		done: doneBeat,
		busy,
		partial: Boolean(working?.partial),
		toolRunning: working?.steps.some((step) => step.status === "running") === true,
		retrying: working?.retrying === true,
	});
}
