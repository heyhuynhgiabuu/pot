// Syntax highlighting via lowlight (lazy-loaded by Code.tsx so highlight.js stays out of first-load JS).
import { common, createLowlight } from "lowlight";
import { type ReactNode, useMemo } from "react";

const lowlight = createLowlight(common);
const ALIASES: Record<string, string> = {
	mjs: "js",
	cjs: "js",
	mts: "ts",
	cts: "ts",
	jsonc: "json",
	zsh: "bash",
	sh: "bash",
};
/** Longest code text that is highlighted (beyond this it is shown plain). */
const MAX_HIGHLIGHT = 100_000;

/** Highlight.js language for a fence info string, if registered. */
export function languageOf(hint: string | undefined): string | undefined {
	if (!hint) return undefined;
	const key = hint.toLowerCase().split(/[\s{]/)[0] ?? "";
	// Own keys only: `constructor`/`__proto__` fence labels must not resolve to Object members (crashed lowlight).
	const language = Object.hasOwn(ALIASES, key) ? ALIASES[key] : key;
	return language && lowlight.registered(language) ? language : undefined;
}

type HastNode = {
	type: string;
	value?: string;
	properties?: { className?: unknown };
	children?: HastNode[];
};

function render(nodes: readonly HastNode[], key: string): ReactNode[] {
	return nodes.map((node, index) => {
		const id = `${key}.${index}`;
		if (node.type === "text") return node.value ?? "";
		const className = Array.isArray(node.properties?.className)
			? node.properties.className.join(" ")
			: undefined;
		return (
			<span key={id} className={className}>
				{render(node.children ?? [], id)}
			</span>
		);
	});
}

/** `code` as React elements: highlighted for a known language, else the plain text. */
export function highlight(code: string, language: string | undefined): ReactNode {
	const resolved = languageOf(language);
	if (!resolved || code.length > MAX_HIGHLIGHT) return code;
	try {
		return render(lowlight.highlight(resolved, code).children as unknown as HastNode[], "h");
	} catch {
		return code;
	}
}

export function HighlightedCode({ code, language }: { code: string; language?: string }) {
	const content = useMemo(() => highlight(code, language), [code, language]);
	return <code>{content}</code>;
}
