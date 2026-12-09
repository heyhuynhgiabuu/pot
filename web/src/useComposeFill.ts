// Composer draft filling from starter prompts and end-of-text focus placement.
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { fillDraft } from "./info-pane.ts";

/** Hold the composer draft and apply incoming starter text, focusing the caret at the end after commit. */
export function useComposeFill(compose: { text: string; n: number } | undefined): {
	input: RefObject<HTMLTextAreaElement | null>;
	text: string;
	setText: Dispatch<SetStateAction<string>>;
} {
	const input = useRef<HTMLTextAreaElement>(null);
	const [text, setText] = useState("");
	const [focusEnd, setFocusEnd] = useState(0);

	// The text is set first and the caret goes behind it once it is on screen (a state change, then the DOM).
	useEffect(() => {
		if (!compose) return;
		setText((draft) => fillDraft(draft, compose.text));
		setFocusEnd((count) => count + 1);
	}, [compose]);
	useLayoutEffect(() => {
		const el = input.current;
		if (focusEnd === 0 || !el) return;
		el.focus();
		el.setSelectionRange(el.value.length, el.value.length);
	}, [focusEnd]);

	return { input, text, setText };
}
