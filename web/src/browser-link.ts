// Pure helper deciding when a click on an `<a>` in a 1:1 chat transcript should open inside the Live Browser Side Pane.
// Keeps modifier clicks (⌘/Ctrl/Shift/Alt), middle-clicks, download links, mailto:, and same-origin app routes native.

/** Return the normalized `http:`/`https:` URL to open in the Browser Side Pane, or `null` to leave the click native. */
export function externalBrowserLinkUrl(input: {
	href: string | null;
	hasDownload: boolean;
	button: number;
	metaKey: boolean;
	ctrlKey: boolean;
	shiftKey: boolean;
	altKey: boolean;
	defaultPrevented: boolean;
	pageOrigin: string;
}): string | null {
	if (input.defaultPrevented || input.button !== 0) return null;
	if (input.metaKey || input.ctrlKey || input.shiftKey || input.altKey) return null;
	if (input.hasDownload || !input.href) return null;
	try {
		const parsed = new URL(input.href, input.pageOrigin);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.origin === input.pageOrigin) return null;
		return parsed.toString();
	} catch {
		return null;
	}
}
