// Lightweight Share header button that lazy-loads `ShareMenu` (and `share-state.ts`) on first open.
import { type RefObject, Suspense, useEffect, useRef, useState } from "react";
import type { StoredAvatar } from "./avatar.ts";
import { tr } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import { LazyBoundary, lazyScreen } from "./LazyBoundary.tsx";
import type { ShareMenuHost } from "./ShareMenu.tsx";

const [LazyShareMenu, resetShareMenu] = lazyScreen(() =>
	import("./ShareMenu.tsx").then((m) => m.ShareMenu),
);

function AutoOpen({ onMounted }: { onMounted: () => void }) {
	const callbackRef = useRef(onMounted);
	callbackRef.current = onMounted;
	useEffect(() => {
		callbackRef.current();
	}, []);
	return null;
}

/** Header Share button matching `ShareMenu`'s idle DOM while keeping share logic out of first-load JS. */
export function ShareTrigger(props: {
	slug: string;
	botName: string;
	avatar?: StoredAvatar;
	busy?: boolean;
	host: ShareMenuHost;
	openRef?: RefObject<(() => void) | null>;
}) {
	const { openRef } = props;
	const [activated, setActivated] = useState(false);
	const pendingOpen = useRef(false);
	const innerOpenRef = useRef<(() => void) | null>(null);

	const activate = (): void => {
		pendingOpen.current = true;
		setActivated(true);
	};
	if (openRef) {
		openRef.current = activated
			? () => {
					if (innerOpenRef.current) innerOpenRef.current();
					else pendingOpen.current = true;
				}
			: activate;
	}

	const staticButton = (
		<button
			type="button"
			className="ghost share-btn"
			aria-haspopup="menu"
			aria-expanded={false}
			title={tr("Share")}
			onClick={activate}
		>
			<span className="share-icon" aria-hidden="true">
				<Icon name="share" size={16} />
			</span>
			<span className="share-word">{tr("Share")}</span>
		</button>
	);

	if (!activated) return staticButton;

	return (
		<LazyBoundary
			title="Share"
			active
			onReset={resetShareMenu}
			onClose={() => {
				pendingOpen.current = false;
				setActivated(false);
			}}
		>
			<Suspense fallback={staticButton}>
				<LazyShareMenu {...props} openRef={innerOpenRef} />
				<AutoOpen
					onMounted={() => {
						if (pendingOpen.current) {
							pendingOpen.current = false;
							innerOpenRef.current?.();
						}
					}}
				/>
			</Suspense>
		</LazyBoundary>
	);
}
