// Choice cards in the browser (docs/cards-design.md §2, §5): which options an answer picked, what Done sends, when a
// proposed role counts as applied, and how the timeline links a card to the message that answers it (web/src/cards.ts,
// turns.ts). Pure functions: tested directly. The server's parser is tested in test/cards.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { parseCard } from "../../src/core/cards.ts";
import {
	appLabel,
	type ChoiceCard,
	chosenOptions,
	isConnectCard,
	isRoleCard,
	isSomethingElse,
	joinChoices,
	optionLetter,
	roleApplied,
} from "../../web/src/cards.ts";
import type { EntryDto } from "../../web/src/state.ts";
import { buildTimeline, type Turn } from "../../web/src/turns.ts";

const multi: ChoiceCard = {
	question: "Which?",
	options: ["Personal assistant", "Research and reports", "Writing, editing", "Something else"],
	multi: true,
};
const single: ChoiceCard = { question: "Colour?", options: ["Red", "Green", "Blue"], multi: false };

test("joinChoices: the picked options in the card's order, joined with a comma, whatever order they were clicked", () => {
	assert.equal(joinChoices(multi, [1, 0]), "Personal assistant, Research and reports");
	assert.equal(joinChoices(multi, new Set([2])), "Writing, editing");
	assert.equal(joinChoices(multi, []), "");
});

test("chosenOptions: an exact option, or several in the card's order; typed words and wrong order choose nothing", () => {
	assert.deepEqual(chosenOptions(single, "Green"), [1]);
	assert.deepEqual(chosenOptions(single, "  Green \n"), [1]);
	assert.deepEqual(chosenOptions(single, "Green, Blue"), [], "a single card takes one option");
	assert.deepEqual(chosenOptions(single, "something else entirely"), []);
	assert.deepEqual(chosenOptions(multi, "Personal assistant, Research and reports"), [0, 1]);
	assert.deepEqual(
		chosenOptions(multi, "Research and reports, Personal assistant"),
		[],
		"not Done's order",
	);
	assert.deepEqual(chosenOptions(multi, "Research and reports"), [1]);
	assert.deepEqual(chosenOptions(multi, "Personal assistant, nothing"), []);
	// An option with a comma inside is matched whole, also next to others.
	assert.deepEqual(chosenOptions(multi, "Writing, editing"), [2]);
	assert.deepEqual(chosenOptions(multi, "Personal assistant, Writing, editing"), [0, 2]);
	assert.deepEqual(
		chosenOptions(multi, joinChoices(multi, [0, 1, 2, 3])),
		[0, 1, 2, 3],
		"whatever Done sends is read back",
	);
	for (let mask = 1; mask < 16; mask++) {
		const picked = [0, 1, 2, 3].filter((index) => mask & (1 << index));
		assert.deepEqual(chosenOptions(multi, joinChoices(multi, picked)), picked, `mask ${mask}`);
	}
});

test("the free-text option, the letters and the applied test", () => {
	for (const option of ["Something else", "something else…", "Something else (type it)"])
		assert.equal(isSomethingElse(option), true, option);
	for (const option of ["Something", "Else", "Anything else"])
		assert.equal(isSomethingElse(option), false, option);
	assert.deepEqual([0, 1, 2, 7].map(optionLetter), ["A", "B", "C", "H"]);
	assert.equal(isRoleCard({ applyRole: "x" }), true);
	assert.equal(isRoleCard(single), false);
	assert.equal(roleApplied({ applyRole: "Does X." }, "Does X."), true);
	assert.equal(
		roleApplied({ applyRole: "Does X.\n" }, " Does X."),
		true,
		"the registry stores it trimmed",
	);
	assert.equal(roleApplied({ applyRole: "Does X." }, "Does Y."), false);
	assert.equal(roleApplied({ applyRole: "Does X." }, undefined), false);
});

test("appLabel: each word of the app id capitalized, joined with spaces", () => {
	assert.equal(appLabel("gmail"), "Gmail");
	assert.equal(appLabel("google-drive"), "Google Drive");
	assert.equal(appLabel("google-calendar-2"), "Google Calendar 2");
	assert.equal(appLabel("old"), "Old");
	assert.equal(appLabel(""), "");
	assert.equal(appLabel("a--b"), "A B", "an empty word leaves no gap");
});

test("what the server parses is what the browser shows: a parsed card has exactly the web card's shape", () => {
	const parsed = parseCard(
		"Hi\n```?-card\nquestion: Which?\nmulti: yes\n- Personal assistant\n- Something else\n```",
	).card;
	assert.ok(parsed && !isRoleCard(parsed));
	assert.deepEqual(Object.keys(parsed).sort(), ["multi", "options", "question"]);
	const role = parseCard("```?-card\napply-role: Does X.\n```").card;
	assert.ok(role && isRoleCard(role));
	assert.deepEqual(Object.keys(role), ["applyRole"]);
});

const turnsOf = (entries: EntryDto[]): Turn[] =>
	buildTimeline(entries).filter((item): item is Turn => item.type === "turn");

test("timeline: the answer carries its card; a user message that names the answer's entry answers it (the first one wins)", () => {
	const entries: EntryDto[] = [
		{ id: 1, kind: "user", text: "hi" },
		{ id: 2, kind: "assistant", text: "Pick one.", card: single, toolCalls: [] },
		{ id: 3, kind: "user", text: "Green", answers: 2 },
		{ id: 4, kind: "assistant", text: "Green it is.", toolCalls: [] },
		{ id: 5, kind: "user", text: "Blue", answers: 2 },
	];
	const [first, second, third] = turnsOf(entries);
	assert.deepEqual(first?.answer?.card, single);
	assert.equal(first?.answer?.answeredWith, "Green");
	assert.equal(second?.answer?.card, undefined);
	assert.equal(second?.answer?.answeredWith, undefined);
	assert.equal(third?.answer, undefined);
	// Unanswered: a plain message in between does not answer it.
	const open = turnsOf(entries.slice(0, 2).concat({ id: 3, kind: "user", text: "Green" }));
	assert.equal(open[0]?.answer?.answeredWith, undefined);
	assert.deepEqual(open[0]?.answer?.card, single);
});

test("timeline: an answer that is only a card is still an answer; plain answers get no card fields", () => {
	const [turn] = turnsOf([{ id: 1, kind: "assistant", text: "", card: single, toolCalls: [] }]);
	assert.equal(turn?.answer?.text, "");
	assert.deepEqual(turn?.answer?.card, single);
	const [plain] = turnsOf([{ id: 1, kind: "assistant", text: "Hello", toolCalls: [] }]);
	assert.deepEqual(plain?.answer, { id: 1, text: "Hello" });
});

test("connect card: isConnectCard and SSR of CardView + ConnectAppsDialog initialServer + About tools", async () => {
	assert.equal(isConnectCard({ connect: "gmail" }), true);
	assert.equal(isConnectCard({ applyRole: "x" }), false);
	assert.equal(isConnectCard(single), false);

	const dir = mkdtempSync(path.join(os.tmpdir(), "pibot-web-cards-"));
	try {
		const outfile = path.join(dir, "ssr.cjs");
		const entry = path.join(dir, "entry.tsx");
		const fs = await import("node:fs");
		fs.writeFileSync(
			entry,
			`import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardView } from ${JSON.stringify(path.resolve(import.meta.dirname, "../../web/src/CardView.tsx"))};
import { BotPage } from ${JSON.stringify(path.resolve(import.meta.dirname, "../../web/src/BotPage.tsx"))};
export function renderConnectCard(withHandler: boolean) {
	return renderToStaticMarkup(
		<CardView
			id={1}
			card={{ connect: "gmail" }}
			answeredWith={undefined}
			handlers={withHandler ? { onConnect: () => {} } : {}}
		/>,
	);
}
export function renderCard(card: any, handlers: any) {
	return renderToStaticMarkup(<CardView id={1} card={card} answeredWith={undefined} handlers={handlers} />);
}
export function renderAboutTools(inGroupChat?: boolean) {
	return renderToStaticMarkup(
		<BotPage
			inGroupChat={inGroupChat}
			bot={{
				slug: "pi",
				name: "Pi Bot",
				role: "Helper",
				busy: false,
				failed: false,
				lastActivityAt: 0,
				preview: "",
				hosts: [],
				hostsSource: "global",
				sandboxed: true,
				primary: true,
				pinned: false,
				pinnedAt: null,
				hidden: false,
				nextRun: null,
				tools: ["read", "write", "edit", "bash", "memory", "ask_bot", "routine", "job", "propose_bot", "skill"],
			}}
			detail="simple"
			onDetail={() => {}}
			working={false}
			onChanged={() => {}}
			onDeleted={() => {}}
			onUnauthorized={() => {}}
		/>,
	);
}
`,
		);
		await build({
			entryPoints: [entry],
			bundle: true,
			platform: "node",
			format: "cjs",
			outfile,
			jsx: "automatic",
			nodePaths: [path.resolve(import.meta.dirname, "../../node_modules")],
		});
		const require = createRequire(import.meta.url);
		const ssr = require(outfile) as {
			renderConnectCard: (withHandler: boolean) => string;
			renderAboutTools: (inGroupChat?: boolean) => string;
			renderCard: (card: unknown, handlers: unknown) => string;
		};

		// Available: the title and the button say the app's name; without a handler the button is still there, disabled.
		const enabledHtml = ssr.renderConnectCard(true);
		assert.match(enabledHtml, /Connect Gmail/);
		assert.doesNotMatch(enabledHtml, /disabled=""/);

		const disabledHtml = ssr.renderConnectCard(false);
		assert.match(disabledHtml, /Connect Gmail/);
		assert.match(disabledHtml, /disabled/);

		const aboutHtml = ssr.renderAboutTools();
		assert.match(
			aboutHtml,
			/<summary>What it does<\/summary>.*<summary>Tools<\/summary><div class="notify-details-body"><p class="quiet about-tools">read files, write files, edit files, run commands, remember notes, ask another bot, schedule routines, run background jobs, propose new bots, use skills<\/p>/s,
		);
		assert.doesNotMatch(
			ssr.renderAboutTools(true),
			/propose_bot|propose new bots|run background jobs/,
		);

		// The card names the bot, and its class no longer collides with app.css `.connect-card`.
		const named = ssr.renderCard({ connect: "gmail" }, { onConnect: () => {}, botName: "Pi Bot" });
		assert.match(named, /Connect Gmail to Pi Bot/);
		assert.match(named, /connect-choice/);
		assert.doesNotMatch(named, /connect-card/);
		assert.match(
			named,
			/<div class="choices connect-choice" role="group" aria-label="Connect Gmail">/,
			"the group is named after the app",
		);
		assert.match(
			named,
			/<p class="choices-question">Connect Gmail<\/p>/,
			"one title, with the app's name",
		);
		// No bot name: "Connect <App>", for a hyphenated id too.
		const drive = ssr.renderCard({ connect: "google-drive" }, { onConnect: () => {} });
		assert.match(drive, /aria-label="Connect Google Drive"/);
		assert.match(drive, />Connect Google Drive<\/button>/);
		assert.doesNotMatch(drive, / to /, "no bot name, so nothing to connect it to");
		// An app that is not set up on this install: no raised card, no title, no button — one quiet line with the
		// apps icon (React writes the apostrophe as &#x27;).
		const gone = ssr.renderCard(
			{ connect: "old", unavailable: true },
			{ onConnect: () => {}, botName: "Pi Bot" },
		);
		assert.match(
			gone,
			/^<p class="connect-note quiet"><svg class="icon"[^>]*aria-hidden="true"><path d="M2\.5 2\.5h4v4h-4z M9\.5 2\.5h4v4h-4z M2\.5 9\.5h4v4h-4z M11\.5 9\.5v4 M9\.5 11\.5h4"><\/path><\/svg><span>Old isn&#x27;t set up here yet\.<\/span><\/p>$/,
		);
		assert.doesNotMatch(gone, /<button/);
		assert.doesNotMatch(gone, /disabled/);
		assert.doesNotMatch(gone, /choices|connect-choice/, "no raised card and no title");
		assert.doesNotMatch(gone, /Pi Bot/, "nothing names the bot: there is nothing to connect");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
