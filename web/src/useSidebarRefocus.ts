// Hidden-group auto-disclosure and post-move focus restoration for sidebar bot rows.
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import { focusAfterChange, type Layout } from "./sidebar.ts";

/** Keep the Hidden group open when a hidden bot is selected and restore focus after a bot moves groups. */
export function useSidebarRefocus(options: {
	openFor: string | undefined;
	shape: Layout | undefined;
	initialHiddenOpen: boolean;
}): {
	hiddenOpen: boolean;
	setHiddenOpen: Dispatch<SetStateAction<boolean>>;
	moreButtons: RefObject<Map<string, HTMLButtonElement>>;
	hiddenSummary: RefObject<HTMLElement | null>;
	refocus: RefObject<string | undefined>;
} {
	const { openFor, shape, initialHiddenOpen } = options;
	const [hiddenOpen, setHiddenOpen] = useState(initialHiddenOpen);
	useEffect(() => {
		if (openFor !== undefined) setHiddenOpen(true);
	}, [openFor]);
	const moreButtons = useRef(new Map<string, HTMLButtonElement>());
	const hiddenSummary = useRef<HTMLElement>(null);
	// After a pin / hide the row is somewhere else: its "⋯" button (or the Hidden summary when that group is shut) takes the focus.
	const refocus = useRef<string | undefined>(undefined);
	useEffect(() => {
		const slug = refocus.current;
		if (slug === undefined || !shape) return;
		const target = focusAfterChange(slug, shape, hiddenOpen);
		if (target === "none") return; // not in the list yet: try again after the next render
		refocus.current = undefined;
		(target === "row" ? moreButtons.current.get(slug) : hiddenSummary.current)?.focus();
	});

	return { hiddenOpen, setHiddenOpen, moreButtons, hiddenSummary, refocus };
}
