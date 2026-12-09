// Global info pane open state persisted per browser and focus restoration on toggle.
import { useCallback, useEffect, useRef, useState } from "react";
import { loadInfoPane, saveInfoPane } from "./info-pane.ts";

/** Global info pane state and focus management between the chat header pill and pane heading. */
export function useInfoPane(): {
	infoOpen: boolean;
	changeInfo: (open: boolean, moveFocus?: boolean) => void;
} {
	// The info pane (docs/info-pane-plan.md): open or closed for every bot and group chat, remembered per browser, never in the
	// URL. Opening puts the focus on its heading, closing gives it back to the pill (the pane is gone by then); a bot switch
	// or a reload changes neither.
	const [infoOpen, setInfoOpen] = useState(() => loadInfoPane());
	const infoFocus = useRef<"pane" | "pill" | undefined>(undefined);

	const changeInfo = useCallback((open: boolean, moveFocus = true): void => {
		// `moveFocus` false: the caller puts the focus elsewhere (Create a routine closes an overlay pane for the composer).
		infoFocus.current = !moveFocus ? undefined : open ? "pane" : "pill";
		setInfoOpen(open);
		saveInfoPane(open);
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: infoOpen is the trigger; the ref says which way it went
	useEffect(() => {
		const target = infoFocus.current;
		infoFocus.current = undefined;
		if (target === "pane") document.querySelector<HTMLElement>("#info-pane-title")?.focus();
		else if (target === "pill")
			document.querySelector<HTMLElement>(".chat-head .bot-pill")?.focus();
	}, [infoOpen]);

	return { infoOpen, changeInfo };
}
