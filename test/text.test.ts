// Text helpers (src/core/text.ts): joining an answer's text blocks after Anthropic's built-in web search (PR #37).
import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { answerText, messageText } from "../src/core/text.ts";

test("answerText joins cited spans as written and breaks only between sentences", () => {
	// The shape Anthropic's built-in web search returns: one text block per cited span, split mid-sentence.
	assert.equal(
		answerText([
			"Nó được ",
			"created by Mario Zechner",
			", và repo ở ",
			"earendil-works/pi",
			".\n\n**Cài đặt**",
		]),
		"Nó được created by Mario Zechner, và repo ở earendil-works/pi.\n\n**Cài đặt**",
	);
	// Text before and after a search step (pi-ai drops the step itself): a paragraph break, not "nhé.Search".
	assert.equal(
		answerText(["Mình thử tìm lại nhé.", "Search works now."]),
		"Mình thử tìm lại nhé.\n\nSearch works now.",
	);
	// A preamble with no closing punctuation before the answer after a search: still a paragraph break.
	assert.equal(
		answerText(["Let me look that up", "Here are the results."]),
		"Let me look that up\n\nHere are the results.",
	);
	// ... also when it ends in a digit or an acronym.
	assert.equal(
		answerText(["I'll look up GPT-4", "Here's what I found."]),
		"I'll look up GPT-4\n\nHere's what I found.",
	);
	assert.equal(answerText(["Checking the API", "It is free."]), "Checking the API\n\nIt is free.");
	// A cited span ending in an abbreviation, continued by punctuation: no break inside the sentence.
	assert.equal(answerText(["based in the U.S.", ", and "]), "based in the U.S., and ");
	// A capitalized cited name right after a caseless script (no spaces between words): same sentence, no break.
	assert.equal(answerText(["这个项目使用", "TypeScript 开发。"]), "这个项目使用TypeScript 开发。");
	// A sentence end followed by a block that opens with whitespace keeps that whitespace only.
	assert.equal(answerText(["no popups.", " Và "]), "no popups. Và ");
	assert.equal(answerText(["", "a", ""]), "a");
});

test("messageText uses answerText for assistants and newlines for other roles", () => {
	const assistant = {
		role: "assistant",
		content: [
			{ type: "text", text: "It was " },
			{ type: "text", text: "created by X" },
			{ type: "text", text: "." },
		],
	} as AssistantMessage;
	assert.equal(messageText(assistant), "It was created by X.");
	const user = {
		role: "user",
		content: [
			{ type: "text", text: "one" },
			{ type: "text", text: "two" },
		],
	} as UserMessage;
	assert.equal(messageText(user), "one\ntwo");
});
