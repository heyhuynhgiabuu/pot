// Hover/focus preview card position state and CSS custom property sync for sidebar tiles and rail items.
import { type RefObject, useEffect, useRef, useState } from "react";
import type { BotInfo } from "./api.ts";
import { type RoomInfo, roomKey } from "./rooms.ts";

/** Track the hovered/focused tile or rail item and sync the preview card's vertical offset custom property. */
export function useSidebarPreview(options: {
	rail: boolean;
	aside: RefObject<HTMLElement | null>;
}): {
	card: RefObject<HTMLDivElement | null>;
	preview: { slug: string; top: number } | undefined;
	showPreview: (bot: BotInfo, element: HTMLElement) => void;
	showRoomPreview: (room: RoomInfo, element: HTMLElement) => void;
	hidePreview: () => void;
} {
	const { rail, aside } = options;
	const card = useRef<HTMLDivElement>(null);
	const [preview, setPreview] = useState<{ slug: string; top: number } | undefined>();
	// A mode switch unmounts the hovered or focused tile (not every browser sends it a blur): the card goes too.
	const [prevRail, setPrevRail] = useState(rail);
	if (prevRail !== rail) {
		setPrevRail(rail);
		if (preview !== undefined) setPreview(undefined);
	}
	const showPreview = (bot: BotInfo, element: HTMLElement): void => {
		const box = element.getBoundingClientRect();
		const origin = aside.current?.getBoundingClientRect().top ?? 0;
		setPreview({ slug: bot.slug, top: Math.max(0, box.top - origin) });
	};
	const showRoomPreview = (room: RoomInfo, element: HTMLElement): void => {
		const box = element.getBoundingClientRect();
		const origin = aside.current?.getBoundingClientRect().top ?? 0;
		setPreview({ slug: roomKey(room.id), top: Math.max(0, box.top - origin) });
	};
	const hidePreview = (): void => setPreview(undefined);
	useEffect(() => {
		if (preview) card.current?.style.setProperty("--card-y", `${preview.top}px`);
	}, [preview]);

	return { card, preview, showPreview, showRoomPreview, hidePreview };
}
