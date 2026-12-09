// The sidebar and chat-header blob avatars look at the pointer (docs/design.md §11, docs/pot-ui-redesign.md §5). ONE
// delegated `pointermove` listener on the scroll area or header (capture, passive, one rAF per frame): over a blob avatar
// it writes `--eye-x` / `--eye-y` and `--blob-x` / `--blob-y` on that avatar span; the CSS consumes them (`translate`,
// eased). Leaving the avatar writes 0. No per-avatar listener, no state, no library. Room stacks stay out of scope.

import { bodyOffset, eyeOffset } from "./avatar.ts";

/** Blob avatars of a dock slot, a row, a rail bot, or the chat header pill. */
const SCOPE = ":is(.dock-slot, .row, .rail-bot, .bot-pill) > .blob-avatar";
function setEyes(avatar: HTMLElement, x: number, y: number): void {
	avatar.style.setProperty("--eye-x", `${x.toFixed(2)}px`);
	avatar.style.setProperty("--eye-y", `${y.toFixed(2)}px`);
	const body = bodyOffset({ x, y });
	avatar.style.setProperty("--blob-x", `${body.x.toFixed(2)}px`);
	avatar.style.setProperty("--blob-y", `${body.y.toFixed(2)}px`);
}

/** Start following the pointer over the blob avatars under `root`; returns the cleanup. */
export function watchGaze(root: HTMLElement): () => void {
	let frame = 0;
	let x = 0;
	let y = 0;
	let target: Element | null = null;
	let current: HTMLElement | undefined;
	const leave = (): void => {
		if (current) setEyes(current, 0, 0);
		current = undefined;
	};
	const update = (): void => {
		frame = 0;
		// A drag holds the pointer (sidebar-drag.ts): nothing looks at it then. Reduced motion: nothing moves.
		if (
			root.closest(".sidebar.dragging") ||
			matchMedia("(prefers-reduced-motion: reduce)").matches ||
			document.documentElement.dataset.motion === "reduced"
		) {
			leave();
			return;
		}
		const found = target?.closest(".blob-avatar");
		const avatar = found instanceof HTMLElement && found.matches(SCOPE) ? found : undefined;
		if (avatar !== current) leave();
		if (!avatar) return;
		current = avatar;
		const box = avatar.getBoundingClientRect();
		const offset = eyeOffset(
			x - (box.left + box.width / 2),
			y - (box.top + box.height / 2),
			box.width,
		);
		setEyes(avatar, offset.x, offset.y);
	};
	const onMove = (event: PointerEvent): void => {
		if (event.pointerType === "touch") return;
		x = event.clientX;
		y = event.clientY;
		target = event.target instanceof Element ? event.target : null;
		if (frame === 0) frame = requestAnimationFrame(update);
	};
	const onLeave = (): void => {
		target = null;
		if (frame === 0) frame = requestAnimationFrame(update);
	};
	root.addEventListener("pointermove", onMove, { capture: true, passive: true });
	root.addEventListener("pointerleave", onLeave);
	return () => {
		root.removeEventListener("pointermove", onMove, { capture: true });
		root.removeEventListener("pointerleave", onLeave);
		if (frame !== 0) cancelAnimationFrame(frame);
		leave();
	};
}
