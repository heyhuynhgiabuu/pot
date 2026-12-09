// Code highlighting and the copy button. Approach from earendil-works/pi `apps/p2/src/web/Code.tsx` (lowlight's hast
// tree → React <span>s, never HTML), trimmed to what this chat needs: common languages only, no diffs/line gutters,
// no inline styles (CSP `style-src 'self'`).
// Syntax highlighting (`lowlight` in highlight.tsx) is lazy-loaded progressively on the first code block with a language
// hint so highlight.js stays out of the first-load bundle. While the chunk loads — or if loading fails — the block
// renders plain `<code>{code}</code>` inside the same `<pre class="hljs">` with zero layout shift and never breaks the
// surrounding markdown; a failed load clears `highlightPromise` so later blocks can retry.
import { useEffect, useState } from "react";
import { Icon } from "./icons.tsx";

/** Longest code text that is highlighted (beyond this it is shown plain). */
const MAX_HIGHLIGHT = 100_000;

type HighlightModule = typeof import("./highlight.tsx");

let highlightModule: HighlightModule | undefined;
let highlightPromise: Promise<HighlightModule | undefined> | undefined;
let highlightLoader: () => Promise<HighlightModule> = () => import("./highlight.tsx");

export function loadHighlight(): Promise<HighlightModule | undefined> {
	if (highlightModule) return Promise.resolve(highlightModule);
	if (!highlightPromise) {
		highlightPromise = highlightLoader().then(
			(mod) => {
				highlightModule = mod;
				return mod;
			},
			() => {
				highlightPromise = undefined;
				return undefined;
			},
		);
	}
	return highlightPromise;
}

/** Preload the syntax highlighter (used in SSR tests so highlighting is available synchronously). */
export function preloadHighlight(): Promise<void> {
	return loadHighlight().then(() => undefined);
}

/** Override the dynamic highlighter loader (tests only). Passing undefined resets to the real module import. */
export function setHighlightLoaderForTest(loader?: () => Promise<HighlightModule>): void {
	highlightModule = undefined;
	highlightPromise = undefined;
	highlightLoader = loader ?? (() => import("./highlight.tsx"));
}

async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false; // no clipboard access (insecure context, permission): the text stays selectable
	}
}

/**
 * A keyboard-reachable copy button, never hover-only. `iconOnly`: just the icon, the label is for screen readers and
 * shows as a tooltip on hover/focus; otherwise icon + visible text (code blocks). The turn footer's copy button is gone
 * (P3a moved Copy into the message's ⋯ menu, web/src/MessageMenu.tsx), so today only the code block uses this.
 */
export function CopyButton({
	text,
	label = "Copy",
	iconOnly = false,
}: {
	text: string;
	label?: string;
	iconOnly?: boolean;
}) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	const shown = copied ? "Copied" : label;
	return (
		<button
			type="button"
			className={iconOnly ? "copy icon-only" : "copy"}
			onClick={() => {
				void copyText(text).then(setCopied);
			}}
		>
			<Icon name={copied ? "check" : "copy"} size={14} />
			{iconOnly ? (
				<>
					<span className="sr-only">{shown}</span>
					<span className="tip" aria-hidden="true">
						{shown}
					</span>
				</>
			) : (
				<span>{shown}</span>
			)}
		</button>
	);
}

export function CodeBlock({ code, language }: { code: string; language?: string }) {
	const shouldHighlight = Boolean(language) && code.length <= MAX_HIGHLIGHT;
	const [mod, setMod] = useState<HighlightModule | undefined>(() =>
		shouldHighlight ? highlightModule : undefined,
	);
	useEffect(() => {
		if (!shouldHighlight || mod) return;
		let alive = true;
		void loadHighlight().then((loaded) => {
			if (alive && loaded) setMod(loaded);
		});
		return () => {
			alive = false;
		};
	}, [shouldHighlight, mod]);

	const Highlighted = shouldHighlight ? (mod ?? highlightModule)?.HighlightedCode : undefined;
	return (
		<div className="code-block">
			<div className="code-head">
				<span>{language || "text"}</span>
				<CopyButton text={code} />
			</div>
			<pre className="hljs">
				{Highlighted ? <Highlighted code={code} language={language} /> : <code>{code}</code>}
			</pre>
		</div>
	);
}
