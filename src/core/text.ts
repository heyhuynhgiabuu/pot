// Small text helpers shared by the team and identity prompt sections, ask_bot and the live renderer.
import type { Message } from "@earendil-works/pi-ai";

/** Text of a message's text blocks: an assistant's joined by `answerText`, any other role's by newlines. */
export function messageText(message: Message | undefined): string {
	if (!message) return "";
	const blocks =
		message.role === "system"
			? []
			: typeof message.content === "string"
				? [{ type: "text" as const, text: message.content }]
				: message.content;
	const texts = blocks.filter((block) => block.type === "text").map((block) => block.text);
	return message.role === "assistant" ? answerText(texts) : texts.join("\n");
}

/** An answer's text blocks joined as written, with a paragraph break where a search step split two passages. */
export function answerText(texts: readonly string[]): string {
	// Anthropic's built-in web search splits one answer into a text block per cited span, often mid-sentence
	// ("It was " + "created by X" + ", and …"), so blocks are joined as written. pi-ai does not keep the search steps,
	// so text before and after a search arrives as two blocks with nothing between them; with no marker left, a
	// boundary with no whitespace and no continuing punctuation that ends a sentence, or puts a capital right after a
	// cased letter or a digit, is taken as that split ("…nhé." + "Search…", "look up GPT-4" + "Here…"). Cased only:
	// scripts without case (Chinese, Japanese) run a cited name on with no space ("使用" + "TypeScript 开发。").
	let out = "";
	for (const text of texts) {
		if (out === "" || text === "") {
			out += text;
			continue;
		}
		const glued = /\S$/u.test(out) && /^\S/u.test(text) && !/^[,.;:!?…)\]}%]/u.test(text);
		const split =
			/[.!?…:]$/u.test(out) || (/[\p{Ll}\p{Lu}\p{Lt}\p{Nd}]$/u.test(out) && /^\p{Lu}/u.test(text));
		out += glued && split ? `\n\n${text}` : text;
	}
	return out;
}

/** First line of `text`, truncated to `max` characters. */
export function firstLine(text: string, max = 120): string {
	const line = text.split("\n", 1)[0] ?? "";
	const chars = Array.from(line); // code points, so a cut never leaves a lone surrogate
	return chars.length > max ? `${chars.slice(0, max).join("")}…` : line;
}

/**
 * `text` as one clean line for a prompt section: first line (U+2028/9 count as breaks), at most `max` characters,
 * control characters blanked and `<`/`>` escaped so it cannot close the section's tag.
 */
export function oneLine(text: string, max: number): string {
	return plainOneLine(text, max).replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** Clean one line for a text-only surface, preserving literal angle brackets. */
export function plainOneLine(text: string, max: number): string {
	return firstLine(text.replace(/[\u2028\u2029]/gu, "\n"), max)
		.replace(/\p{Cc}/gu, " ")
		.trim();
}
