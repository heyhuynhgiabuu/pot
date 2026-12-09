// Headless lazy-loaded voice session runner (M8, docs/m8-design.md): mounts only while recording/transcribing,
// renders nothing (zero extra UI bar), and delegates directly to `startVoiceSession`.
import { useEffect, useRef } from "react";
import {
	startVoiceSession,
	type VoiceSessionHandle,
	type VoiceSessionState,
} from "./voice-session.ts";

export function VoiceRunner(props: {
	draft: string;
	caret: number;
	sessionRef: { current: VoiceSessionHandle | undefined };
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
}) {
	const propsRef = useRef(props);
	propsRef.current = props;

	useEffect(() => {
		let cancelled = false;
		const { draft, caret, sessionRef, onUpdate, onState, onError, onUnauthorized } =
			propsRef.current;
		void startVoiceSession({
			draft,
			caret,
			onUpdate,
			onState,
			onError,
			onUnauthorized,
		})
			.then((handle) => {
				if (cancelled) handle.cancel();
				else sessionRef.current = handle;
			})
			.catch((cause) => {
				if (!cancelled) {
					onError(cause instanceof Error ? cause.message : String(cause));
					onState("idle");
				}
			});
		return () => {
			cancelled = true;
			sessionRef.current?.cancel();
			sessionRef.current = undefined;
		};
	}, []);

	return null;
}
