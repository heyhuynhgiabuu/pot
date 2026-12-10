// Headless lazy-loaded voice session runner (M8, docs/m8-design.md): mounts only while recording/transcribing,
// renders nothing (zero extra UI bar), and delegates directly to `startVoiceSession`.
import { useEffect, useRef } from "react";
import {
	type MediaStreamLike,
	releaseStreamPromise,
	startVoiceSession,
	type VoiceSessionHandle,
	type VoiceSessionState,
} from "./voice-session.ts";

export function VoiceRunner(props: {
	draft: string;
	caret: number;
	sessionRef: { current: VoiceSessionHandle | undefined };
	streamPromiseRef?: { current: Promise<MediaStreamLike> | undefined };
	onUpdate: (nextText: string, nextCaret: number) => void;
	onState: (state: VoiceSessionState) => void;
	onError: (message: string) => void;
	onUnauthorized: () => void;
}) {
	const propsRef = useRef(props);
	propsRef.current = props;

	useEffect(() => {
		const controller = new AbortController();
		const {
			draft,
			caret,
			sessionRef,
			streamPromiseRef,
			onUpdate,
			onState,
			onError,
			onUnauthorized,
		} = propsRef.current;
		const streamPromise = streamPromiseRef?.current;
		if (streamPromiseRef) streamPromiseRef.current = undefined;
		void startVoiceSession({
			draft,
			caret,
			streamPromise,
			signal: controller.signal,
			onUpdate,
			onState,
			onError,
			onUnauthorized,
		})
			.then((handle) => {
				if (controller.signal.aborted) handle.cancel();
				else sessionRef.current = handle;
			})
			.catch((cause) => {
				releaseStreamPromise(streamPromise);
				if (!controller.signal.aborted) {
					onError(cause instanceof Error ? cause.message : String(cause));
					onState("idle");
				}
			});
		return () => {
			controller.abort();
			sessionRef.current?.cancel();
			sessionRef.current = undefined;
		};
	}, []);

	return null;
}
