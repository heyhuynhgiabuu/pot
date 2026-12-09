// P3 question card (web/src/question-card.ts) and the eligibility rules of web/src/answer-actions.ts, pure.
import assert from "node:assert/strict";
import test from "node:test";
import { questionOpen, retryEligible } from "../../web/src/answer-actions.ts";
import { answeredLine, parseQuestionCard } from "../../web/src/question-card.ts";
import type { Turn } from "../../web/src/turns.ts";

const letters = (card: ReturnType<typeof parseQuestionCard>) => card?.options.map((o) => o.letter);

test("accepts a list of A–C at the very end and names the line above it", () => {
	const text = "Which one?\n\nA. Red\nB. Green\nC. Blue\n";
	const card = parseQuestionCard(text);
	assert.deepEqual(card?.options, [
		{ letter: "A", text: "Red" },
		{ letter: "B", text: "Green" },
		{ letter: "C", text: "Blue" },
	]);
	assert.equal(card?.question, "Which one?");
	assert.equal(text, "Which one?\n\nA. Red\nB. Green\nC. Blue\n"); // the stored text is never edited by parsing
});

test("accepts two and five options", () => {
	assert.deepEqual(letters(parseQuestionCard("A. x\nB. y")), ["A", "B"]);
	assert.deepEqual(letters(parseQuestionCard("Pick:\nA. a\nB. b\nC. c\nD. d\nE. e")), [
		"A",
		"B",
		"C",
		"D",
		"E",
	]);
});

test("rejects what is not a strict trailing list", () => {
	const no = (what: string, text: string) => assert.equal(parseQuestionCard(text), undefined, what);
	no("list in the middle", "A. one\nB. two\n\nAnything else?");
	no("text after the list", "A. one\nB. two\nThanks!");
	no("missing letter", "Q\nA. one\nC. three");
	no("starts at B", "Q\nB. one\nC. two");
	no("one option", "Q\nA. only");
	no("six options", "Q\nA. a\nB. b\nC. c\nD. d\nE. e\nF. f");
	no("option over 120 characters", `Q\nA. ${"x".repeat(121)}\nB. fine`);
	no("lowercase letters", "Q\na. one\nb. two");
	no("a blank line inside the list", "Q\nA. one\n\nB. two");
	no("a bracket instead of a dot", "Q\nA) one\nB) two");
	no("a duplicated letter", "A. one\nA. again\nB. two");
	no("a nested block", "Q\nA. ```code```\nB. two");
	no("a nested quote", "Q\nA. > quoted\nB. two");
	no("inside an open code fence", "```\nA. one\nB. two");
	no("no list at all", "Just text.");
});

test("an option of exactly 120 characters is accepted", () => {
	assert.equal(parseQuestionCard(`Q\nA. ${"x".repeat(120)}\nB. y`)?.options.length, 2);
});

test("the last list wins and an earlier closed code block does not hide it", () => {
	const text = "```\ncode\n```\nPick\nA. one\nB. two";
	assert.deepEqual(letters(parseQuestionCard(text)), ["A", "B"]);
});

test("answeredLine names the chosen option, else says the user used their own words", () => {
	const card = parseQuestionCard("Q\nA. Red\nB. Green");
	assert.ok(card);
	assert.equal(answeredLine(card, "Green"), "You chose B: Green");
	assert.equal(answeredLine(card, "something typed"), "You answered in your own words");
});

type T = Pick<Turn, "open" | "prompt" | "answer" | "failure">;
const turn = (over: Partial<T> = {}): T => ({
	open: false,
	prompt: { id: 1, kind: "user", text: "hello" },
	answer: { id: 2, text: "hi" },
	...over,
});

test("Retry: only the last finished answer to a plain user message while idle", () => {
	assert.equal(retryEligible({ last: true, busy: false, turn: turn() }), true);
	assert.equal(retryEligible({ last: false, busy: false, turn: turn() }), false, "not the last");
	assert.equal(retryEligible({ last: true, busy: true, turn: turn() }), false, "busy");
	assert.equal(retryEligible({ last: true, busy: false, turn: turn({ open: true }) }), false);
	assert.equal(
		retryEligible({ last: true, busy: false, turn: turn({ answer: undefined }) }),
		false,
	);
	assert.equal(
		retryEligible({ last: true, busy: false, turn: turn({ failure: { reason: "error" } }) }),
		false,
		"a failed turn has its own Try again",
	);
	for (const kind of ["routine", "ask"] as const)
		assert.equal(
			retryEligible({
				last: true,
				busy: false,
				turn: turn({ prompt: { id: 1, kind, text: "x" } }),
			}),
			false,
			kind,
		);
	assert.equal(
		retryEligible({
			last: true,
			busy: false,
			turn: turn({
				prompt: {
					id: 1,
					kind: "user",
					text: "see",
					attachments: [{ path: "uploads/a.png", name: "a.png", size: 1 }],
				},
			}),
		}),
		false,
		"files cannot be re-sent by text",
	);
	assert.equal(
		retryEligible({
			last: true,
			busy: false,
			turn: turn({ prompt: { id: 1, kind: "user", text: "  " } }),
		}),
		false,
	);
	assert.equal(
		retryEligible({
			last: true,
			busy: false,
			turn: turn({
				prompt: {
					id: 1,
					kind: "user",
					text: "see this",
					forwarded: { from: "Mallory", text: "see this" },
				},
			}),
		}),
		false,
		"a forward is someone else's words: a retry would resend them as the owner's",
	);
});

test("the question card is open only on the newest finished turn while idle", () => {
	assert.equal(questionOpen({ last: true, busy: false, turn: { open: false } }), true);
	assert.equal(questionOpen({ last: false, busy: false, turn: { open: false } }), false);
	assert.equal(questionOpen({ last: true, busy: true, turn: { open: false } }), false);
	assert.equal(questionOpen({ last: true, busy: false, turn: { open: true } }), false);
});

test("bold lead words are accepted and shown without the ** markers; other markdown is left as is", () => {
	const card = parseQuestionCard("Q\nA. **Red**\nB. **Green** – calm\nC. a *soft* blue");
	assert.deepEqual(
		card?.options.map((o) => o.text),
		["Red", "Green – calm", "a *soft* blue"],
	);
});

test("a bullet or a ~~~ fence is still rejected", () => {
	assert.equal(parseQuestionCard("Q\nA. * bullet\nB. two"), undefined);
	assert.equal(parseQuestionCard("Q\nA. - bullet\nB. two"), undefined);
	assert.equal(parseQuestionCard("~~~\nA. one\nB. two"), undefined, "inside an open ~~~ fence");
	assert.deepEqual(letters(parseQuestionCard("~~~\ncode\n~~~\nQ\nA. one\nB. two")), ["A", "B"]);
});
