// Sidebar width CSS variable, compact rail preference, and narrow-viewport media query.
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { loadRail, saveRail } from "./rail.ts";
import { NARROW_QUERY } from "./settings.ts";
import { loadWidth, saveWidth } from "./sidebar-width.ts";

export interface SidebarLayout {
	shell: RefObject<HTMLDivElement | null>;
	width: number;
	rail: boolean;
	narrow: boolean;
	compact: boolean;
	changeRail: (next: boolean) => void;
	changeWidth: (next: number) => void;
}

/** Remembered sidebar width and compact rail state synced with the narrow-screen media query. */
export function useSidebarLayout(): SidebarLayout {
	// P1b: the sidebar's width and the compact rail (⌘B), both remembered per browser. The rail is a wide-screen thing: below
	// 768px the sidebar is a drawer, which shows the full list whatever was chosen.
	const [width, setWidth] = useState(() => loadWidth());
	const [rail, setRail] = useState(() => loadRail());
	const [narrow, setNarrow] = useState(
		() => typeof window !== "undefined" && window.matchMedia(NARROW_QUERY).matches === true,
	);
	const compact = rail && !narrow;
	const shell = useRef<HTMLDivElement>(null);

	useEffect(() => {
		shell.current?.style.setProperty("--sidebar-width", `${width}px`);
	}, [width]);

	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const list = window.matchMedia(NARROW_QUERY);
		const update = (): void => setNarrow(list.matches);
		update();
		list.addEventListener("change", update);
		return () => list.removeEventListener("change", update);
	}, []);

	const changeRail = useCallback((next: boolean): void => {
		setRail(next);
		saveRail(next);
	}, []);

	const changeWidth = useCallback((next: number): void => {
		setWidth(next);
		saveWidth(next);
	}, []);

	return { shell, width, rail, narrow, compact, changeRail, changeWidth };
}
