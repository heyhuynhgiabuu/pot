// M2.2a turn model (web/src/turns.ts): transcript entries → turns, commentary vs answer, merged plain-language steps,
// summary sentences, titles, error explanations, durations, the running turn, and plain failure messages.
// Pure functions: tested directly. Wire shapes mirror src/web/dto.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { EntryId } from "@earendil-works/pi-durable";
import { connectorToolName } from "../../src/core/connectors-store.ts";
import { isQuietAnswer as coreIsQuietAnswer } from "../../src/core/routines.ts";
import { entryDto } from "../../src/web/dto.ts";
import type { AppCallDto } from "../../web/src/api.ts";
import {
	DESK_LOAD_FAILED_MESSAGE,
	DESK_NOT_FOUND_MESSAGE,
	findEntryTarget,
	nextEntryJumpStep,
	type QueryTarget,
	settleOpenEntry,
} from "../../web/src/desk.ts";
import {
	pausedSentence,
	routineState,
	runLine,
	switchLabel,
	switchText,
} from "../../web/src/routines.ts";
import {
	applySnapshot,
	applyUpdate,
	type EntryDto,
	emptyChat,
	IDLE_LIVE,
	type LiveDto,
} from "../../web/src/state.ts";
import {
	askCancelledNotice,
	basename,
	buildTimeline,
	failureMessage,
	formatDuration,
	isQuietAnswer,
	mayBecomeQuiet,
	pausedNotice,
	statusLine,
	stepsExpanded,
	type TimelineItem,
	type Turn,
	webHost,
	workingPhrase,
} from "../../web/src/turns.ts";

test("step groups follow their turn until manually toggled, without changing other turns", () => {
	const running = { key: "current", open: true };
	const finished = { ...running, open: false };
	const history = { key: "history", open: false };
	const choices = new Map<string, boolean>();
	assert.equal(stepsExpanded(running, choices), true);
	assert.equal(stepsExpanded(finished, choices), false);
	assert.equal(stepsExpanded(history, choices), false);
	choices.set(running.key, !stepsExpanded(running, choices));
	assert.equal(stepsExpanded(running, choices), false);
	assert.equal(stepsExpanded(finished, choices), false);
	choices.set(running.key, !stepsExpanded(running, choices));
	assert.equal(stepsExpanded(running, choices), true);
	assert.equal(stepsExpanded(finished, choices), true);
	assert.equal(stepsExpanded(history, choices), false);
});

// ── fixtures ──

let nextId = 1;
const id = () => nextId++;
const user = (text: string, at?: number): EntryDto => ({
	id: id(),
	kind: "user",
	text,
	...(at ? { at } : {}),
});
const ask = (from: string, text: string, at?: number): EntryDto => ({
	id: id(),
	kind: "ask",
	from,
	text,
	...(at ? { at } : {}),
});
const reset = (): EntryDto => ({ id: id(), kind: "reset" });
const routine = (name = "Morning news", at?: number, test = false): EntryDto => ({
	id: id(),
	kind: "routine",
	name,
	routineId: "r1",
	test,
	...(at ? { at } : {}),
});
const paused = (name = "Morning news", failures = 3): EntryDto => ({
	id: id(),
	kind: "routine-paused",
	name,
	routineId: "r1",
	failures,
});
const said = (
	text: string,
	calls: { callId: string; name: string; args: unknown }[] = [],
	at?: number,
	error?: string,
): EntryDto => ({
	id: id(),
	kind: "assistant",
	text,
	toolCalls: calls.map((call) => ({ ...call, args: JSON.stringify(call.args) })),
	...(at ? { at } : {}),
	...(error ? { error } : {}),
});
/** The server's "Stopped." marker (core stopped.ts), written right after the run the owner stopped. */
const stopped = (at?: number): EntryDto => ({ id: id(), kind: "stopped", ...(at ? { at } : {}) });
const result = (callId: string, name: string, text: string, ok = true): EntryDto => ({
	id: id(),
	kind: "tool",
	callId,
	name,
	ok,
	text,
});
const call = (callId: string, name: string, args: unknown) => ({ callId, name, args });
const busy = (extra: Partial<LiveDto> = {}): LiveDto => ({ busy: true, tools: [], ...extra });

function appStep(index: number, extra: Partial<AppCallDto> = {}): AppCallDto {
	return {
		id: `script/c${index}`,
		parentCallId: "script",
		server: "app-notion",
		app: "Notion",
		tool: "notion-search",
		verb: "read",
		object: "page",
		status: "done",
		...extra,
	};
}

test("stored Notion and Todoist calls replace the script with plain rows and an app summary", () => {
	const nested = entryDto({
		id: id() as EntryId,
		conversationId: 1 as never,
		kind: "pi.tool-result",
		data: { diagnostics: [] },
		model: [
			{
				role: "toolResult",
				toolCallId: "script",
				toolName: "codemode",
				isError: false,
				timestamp: 6,
				content: [],
				details: {
					calls: [
						{
							id: 1,
							name: connectorToolName("app-notion", "notion-create-pages"),
							args: '{"pages":[{"title":"Meeting notes"}]}',
							status: "ok",
						},
						{
							id: 2,
							name: connectorToolName("app-todoist", "add-tasks"),
							args: '{"tasks":[{"content":"Send the agenda"}]}',
							status: "ok",
						},
					],
				},
			},
		],
	});
	assert.equal(nested?.kind, "tool");
	const entries = [
		user("Make a page and a task"),
		said("", [call("script", "codemode", {})]),
		nested,
		said("Both are ready."),
	];
	const turn = oneTurn(entries);
	assert.deepEqual(
		turn.steps.map(({ family, title, detail }) => [family, title, detail]),
		[
			["app", "Created a page in Notion", "Meeting notes"],
			["app", "Created a task in Todoist", "Send the agenda"],
		],
	);
	assert.equal(turn.summary, "Used Notion and Todoist");
	assert.doesNotMatch(
		JSON.stringify({
			titles: turn.steps.map(({ title, detail }) => [title, detail]),
			summary: turn.summary,
		}),
		/mcp__|notion-create-pages|add-tasks/,
	);
	assert.equal(
		oneTurn([entries[0], { ...nested, calls: nested.calls?.slice(0, 1) }]).summary,
		"Created a page in Notion",
	);
});

test("a script failure after a successful app call remains visible", () => {
	const turn = oneTurn([
		user("Create a page"),
		said("", [call("script", "codemode", {})]),
		{
			...result("script", "codemode", "", false),
			calls: [appStep(1, { verb: "create" })],
		} as EntryDto,
	]);
	assert.deepEqual(
		turn.steps.map(({ family, title }) => [family, title]),
		[
			["app", "Created a page in Notion"],
			["script", "That didn't work"],
		],
	);
	assert.equal(turn.summary, "Created a page in Notion and 1 step didn't work");
});

test("a script rejected by a connected-app approval does not count as a failed step", () => {
	const turn = oneTurn([
		user("Create a page"),
		{
			...result("script", "codemode", "", false),
			calls: [appStep(1, { verb: "create", status: "asked" })],
			scriptFailureCovered: true,
		} as EntryDto,
	]);
	assert.deepEqual(
		turn.steps.map(({ status }) => status),
		["asked"],
	);
	assert.equal(turn.summary, "");
});

test("an independent script failure remains visible after a caught app error", () => {
	const turn = oneTurn([
		user("Look up a page"),
		{
			...result("script", "codemode", "", false),
			calls: [appStep(1, { status: "error" })],
		} as EntryDto,
	]);
	assert.deepEqual(
		turn.steps.map(({ family }) => family),
		["app", "script"],
	);
	assert.equal(turn.summary, "2 steps didn't work");
});

test("only consecutive same-app reads of the same status merge", () => {
	const calls: AppCallDto[] = [
		appStep(1),
		appStep(2),
		appStep(3, { verb: "create", count: 3 }),
		appStep(4, { verb: "create" }),
		appStep(5, { status: "error" }),
		appStep(6, { status: "error" }),
		appStep(7, { status: "asked" }),
		appStep(8, { status: "asked" }),
		appStep(9, { app: "Todoist", server: "app-todoist", object: "task" }),
		appStep(10, { app: "Todoist", server: "app-todoist", object: "project" }),
	];
	const turn = oneTurn([
		user("Use the apps"),
		{ ...result("script", "codemode", ""), calls } as EntryDto,
	]);
	assert.deepEqual(
		turn.steps.map(({ title }) => title),
		[
			"Looked at 2 pages in Notion",
			"Created 3 pages in Notion",
			"Created a page in Notion",
			"Couldn't look at a page in Notion",
			"Couldn't look at a page in Notion",
			"Waiting to look at a page in Notion",
			"Waiting to look at a page in Notion",
			"Looked in Todoist 2 times",
		],
	);
	assert.equal(turn.steps[5]?.explanation?.text, "Waiting for your answer on the card");
	assert.equal(
		turn.summary,
		"Used Notion 4 times and used Todoist 2 times and 2 steps didn't work",
	);
	const three = oneTurn([
		user("Read"),
		{
			...result("script", "codemode", ""),
			calls: [appStep(1), appStep(2), appStep(3)],
		} as EntryDto,
	]);
	assert.equal(three.summary, "Used Notion 3 times");
});

test("live nested calls stay with their parent and a committed result wins over stale live data", () => {
	const entries = [user("Find it"), said("", [call("script", "codemode", {})])];
	const live = busy({
		nested: [
			appStep(1, { status: "done" }),
			appStep(2, { status: "running" }),
			appStep(3, { status: "running", parentCallId: "other", verb: "use", object: "" }),
		],
	});
	const during = oneTurn(entries, live);
	assert.deepEqual(
		during.steps.map(({ status, title }) => [status, title]),
		[
			["done", "Looked at a page in Notion"],
			["running", "Looking at a page in Notion…"],
			["running", "Using Notion…"],
		],
	);
	const after = oneTurn(
		[
			...entries,
			{ ...result("script", "codemode", ""), calls: [appStep(1, { status: "asked" })] } as EntryDto,
		],
		busy({ nested: [appStep(2, { status: "running" })] }),
	);
	assert.deepEqual(
		after.steps.map(({ status }) => status),
		["asked"],
	);
	assert.equal(after.summary, "");
	assert.equal(oneTurn(entries, busy()).steps[0]?.title, "Working it out…");
	assert.equal(
		oneTurn([...entries, result("script", "codemode", ""), said("Done")]).summary,
		"Worked something out",
	);
	assert.equal(
		oneTurn([...entries, result("script", "codemode", "", false)]).steps[0]?.title,
		"That didn't work",
	);
});

test("job wakes start separate turns and do not join a quiet routine run", () => {
	const wake: EntryDto = { id: id(), kind: "job-wake", text: "Job 'Research' finished" };
	const turns = buildTimeline([user("Start"), said("Working"), wake, said("The result")]).filter(
		(item): item is Turn => item.type === "turn",
	);
	assert.equal(turns.length, 2);
	assert.equal(turns[1]?.prompt?.kind, "job-wake");
	assert.equal(turns[1]?.answer?.text, "The result");
	const quiet = buildTimeline([routine(), said("NOTHING_NEW"), wake, said("Reported")]).filter(
		(item): item is Turn => item.type === "turn",
	);
	assert.equal(quiet.length, 1);
	assert.equal(quiet[0]?.prompt?.kind, "job-wake");
	assert.equal(quiet[0]?.answer?.text, "Reported");
	const interrupted = buildTimeline([routine(), wake, said("Reported")]).filter(
		(item): item is Turn => item.type === "turn",
	);
	assert.equal(interrupted.length, 1, "no bare routine provenance remains");
	assert.equal(interrupted[0]?.prompt?.kind, "job-wake");
	assert.equal(interrupted[0]?.answer?.text, "Reported");
	const quietInterrupted = buildTimeline([routine(), wake, said("NOTHING_NEW")]).filter(
		(item): item is Turn => item.type === "turn",
	);
	assert.equal(quietInterrupted.length, 1);
	assert.equal(quietInterrupted[0]?.prompt?.kind, "job-wake");
	assert.equal(quietInterrupted[0]?.answer, undefined);
});

/** The only turn of `entries`. */
function oneTurn(entries: EntryDto[], live?: LiveDto): Turn {
	const timeline = buildTimeline(entries, live);
	const turns = timeline.filter((item): item is Turn => item.type === "turn");
	assert.equal(turns.length, 1, "exactly one turn");
	return turns[0] as Turn;
}

/** Entries of a finished turn made of the given calls (each answered ok), then the answer. */
function worked(
	calls: { callId: string; name: string; args: unknown }[],
	outputs: string[] = [],
): EntryDto[] {
	return [
		user("do it"),
		said("", calls),
		...calls.map((c, i) => result(c.callId, c.name, outputs[i] ?? "ok")),
		said("All done."),
	];
}

// ── grouping ──

const newerTools = [
	["web_search", {}, "Searching the web…", "Searched the web", "Couldn't search the web"],
	[
		"web_fetch",
		{ url: "https://Example.com/page" },
		"Opening example.com…",
		"Opened example.com",
		"Couldn't open example.com",
	],
	[
		"browser",
		{ action: "open", url: "https://Shop.Example.com/orders" },
		"Opening shop.example.com…",
		"Opened shop.example.com",
		"Couldn't open shop.example.com",
	],
	[
		"start_job",
		{ title: "Daily news" },
		'Starting "Daily news"…',
		"Started a background job",
		"Couldn't start that job",
	],
	[
		"follow_up_job",
		{},
		"Updating a background job…",
		"Updated a background job",
		"Couldn't update that job",
	],
	[
		"read_job",
		{},
		"Checking a background job…",
		"Checked a background job",
		"Couldn't check that job",
	],
	["routine", {}, "Setting up a routine…", "Updated a routine", "Couldn't change that routine"],
] as const;

for (const [name, args, running, done, error] of newerTools) {
	for (const [status, expected] of [
		["running", running],
		["done", done],
		["error", error],
	] as const) {
		test(`new tools: ${name} ${status} title`, () => {
			const entries = [user("go"), said("", [call("new", name, args)])];
			if (status !== "running") entries.push(result("new", name, "output", status === "done"));
			const turn = oneTurn(entries, status === "running" ? busy() : undefined);
			assert.equal(turn.steps[0]?.title, expected);
		});
	}
	test(`new tools: ${name} calls never merge`, () => {
		const turn = oneTurn(worked([call("a", name, args), call("b", name, args)]));
		assert.equal(turn.steps.length, 2);
		assert.ok(turn.steps.every((step) => step.family === name));
	});
}

test("new tools: web_fetch reads a host from clipped args", () => {
	const turn = oneTurn(
		[user("go")],
		busy({
			tools: [
				{
					callId: "clip",
					name: "web_fetch",
					status: "running",
					args: '{"url":"https://Example.org/page…',
				},
			],
		}),
	);
	assert.equal(turn.steps[0]?.title, "Opening example.org…");
});

test("new tools: web_fetch missing or unreadable host uses a site", () => {
	for (const args of [{}, { url: "not a URL" }]) {
		assert.equal(oneTurn(worked([call("f", "web_fetch", args)])).steps[0]?.title, "Opened a site");
		assert.equal(oneTurn(worked([call("f", "web_fetch", args)])).summary, "Opened a site");
	}
});

test("new tools: start_job clips its title and handles an absent title", () => {
	for (const [args, expected] of [
		[{ title: "x".repeat(61) }, `Starting "${"x".repeat(60)}…"…`],
		[{}, "Starting a background job…"],
	] as const) {
		assert.equal(
			oneTurn([user("go"), said("", [call("j", "start_job", args)])], busy()).steps[0]?.title,
			expected,
		);
	}
	assert.equal(
		oneTurn([user("go"), said("", [call("j", "job", { action: "start", title: "Audit" })])], busy())
			.steps[0]?.title,
		'Starting "Audit"…',
	);
	assert.equal(
		oneTurn(worked([call("j", "job", { action: "cancel", id: "j1" })])).steps[0]?.title,
		"Cancelled a background job",
	);
});

test("new tools: web_fetch HTTP 403 does not trigger edit-hosts because web_fetch ignores VM allowHosts", () => {
	const step = oneTurn([
		user("go"),
		said("", [call("f", "web_fetch", { url: "https://example.com" })]),
		result("f", "web_fetch", "403 blocked by request policy", false),
	]).steps[0];
	assert.equal(step?.status, "error");
	assert.equal(step?.title, "Couldn't open example.com");
	assert.equal(step?.explanation, undefined);
});

test("new tools: a fetched page mentioning blocked by request policy is still done", () => {
	const step = oneTurn(
		worked(
			[call("f", "web_fetch", { url: "https://example.com" })],
			[
				'<untrusted_web_content url="https://example.com">A guide to blocked by request policy errors.</untrusted_web_content>',
			],
		),
	).steps[0];
	assert.equal(step?.status, "done");
	assert.equal(step?.title, "Opened example.com");
	assert.equal(step?.explanation, undefined);
});

for (const [name, phrase] of [
	["web_search", "Searched the web"],
	["start_job", "Started a background job"],
	["follow_up_job", "Updated a background job"],
	["read_job", "Checked a background job"],
	["routine", "Updated a routine"],
] as const) {
	test(`new tools: ${name} summary phrases`, () => {
		assert.equal(oneTurn(worked([call("a", name, {})])).summary, phrase);
		const repeated =
			name === "start_job"
				? "Started 2 background jobs"
				: name === "follow_up_job"
					? "Updated 2 background jobs"
					: phrase;
		assert.equal(oneTurn(worked([call("a", name, {}), call("b", name, {})])).summary, repeated);
	});
}

test("new tools: web_fetch and curl share unique hosts in the summary", () => {
	const calls = [
		call("a", "web_fetch", { url: "https://example.com/a" }),
		call("b", "bash", { command: "curl https://example.com/b" }),
	];
	assert.equal(oneTurn(worked(calls)).summary, "Opened example.com");
	assert.equal(
		oneTurn(worked([...calls, call("c", "web_fetch", { url: "https://other.org" })])).summary,
		"Opened 2 sites",
	);
});

/** An approval raised or updated in the transcript. */
function approvalEntry(
	status: "pending" | "allowed" | "denied" | "expired" = "pending",
	update = false,
): EntryDto {
	return {
		id: id(),
		kind: update ? "approval-update" : "approval",
		approval: {
			id: "a1",
			bot: "pi",
			conversation: 1,
			origin: "chat",
			kind: "egress",
			method: "POST",
			host: "example.com",
			pathPreview: "/",
			status,
			decidedBy: "",
			decidedAt: null,
			createdAt: 1,
			expiresAt: null,
		},
	};
}

test("approval wait: pending in the open turn overrides the running step and is announced", () => {
	const turn = oneTurn([user("go"), said("", [call("b", "bash", {})]), approvalEntry()], busy());
	assert.equal(turn.waitingApproval, true);
	assert.equal(statusLine(turn), "Waiting for your approval…");
	assert.equal(workingPhrase(turn), "Waiting for your approval…");
	assert.equal(workingPhrase({ ...turn, steps: [] }), "Waiting for your approval…");
});

test("a decided app card updates only the matching asked step", () => {
	const card = approvalEntry();
	assert.equal(card.kind, "approval");
	const approval = {
		...card.approval,
		kind: "tool" as const,
		toolCallId: "script/c1",
		host: "app-notion",
		method: "notion-create-pages",
	};
	const turn = oneTurn([
		user("Create the pages"),
		{ ...card, approval },
		{
			...result("script", "codemode", ""),
			calls: [
				appStep(1, { verb: "create", status: "asked" }),
				appStep(2, { verb: "create", status: "asked" }),
			],
		} as EntryDto,
		{ id: id(), kind: "approval-update", approval: { ...approval, status: "allowed" } },
	]);
	assert.deepEqual(
		turn.steps.map((step) => [step.title, step.explanation?.text]),
		[
			["Asked to create a page in Notion", "You approved this on the card"],
			["Waiting to create a page in Notion", "Waiting for your answer on the card"],
		],
	);
	assert.equal(turn.summary, "");
});

test("resolved app approvals absorbed into an asked step do not duplicate below the turn; pending and unmatched cards stay", () => {
	const card = approvalEntry();
	assert.equal(card.kind, "approval");
	const appApproval = {
		...card.approval,
		id: "app-1",
		kind: "tool" as const,
		toolCallId: "script/c1",
		host: "app-notion",
		method: "notion-create-pages",
	};
	const pendingApproval = {
		...card.approval,
		id: "app-2",
		kind: "tool" as const,
		toolCallId: "script/c2",
		host: "app-notion",
		method: "notion-create-pages",
	};
	const unmatchedApproval = {
		...card.approval,
		id: "app-3",
		kind: "tool" as const,
		toolCallId: "missing/c9",
		host: "app-notion",
		method: "notion-create-pages",
	};
	const resolvedTimeline = buildTimeline([
		user("Create a page"),
		{ id: id(), kind: "approval", approval: appApproval },
		{ id: id(), kind: "approval", approval: pendingApproval },
		{ id: id(), kind: "approval", approval: unmatchedApproval },
		{
			...result("script", "codemode", ""),
			calls: [
				appStep(1, { verb: "create", status: "asked" }),
				appStep(2, { verb: "create", status: "asked" }),
			],
		} as EntryDto,
		{ id: id(), kind: "approval-update", approval: { ...appApproval, status: "allowed" } },
		{ id: id(), kind: "approval-update", approval: { ...unmatchedApproval, status: "allowed" } },
	]);
	const approvalIds = resolvedTimeline
		.filter((item) => item.type === "approval")
		.map((item) => item.approval.id);
	assert.deepEqual(
		approvalIds,
		["app-2", "app-3"],
		"absorbed resolved app approval is omitted; pending and unmatched cards remain",
	);
});

test("approval wait: retrying takes priority", () => {
	const turn = oneTurn([user("go"), approvalEntry()], busy({ retry: { at: 0, error: "retry" } }));
	assert.equal(turn.waitingApproval, true);
	assert.equal(statusLine(turn), "Having trouble — trying again…");
	assert.equal(workingPhrase(turn), "Having trouble — trying again…");
});

test("approval wait: a mirrored job card never marks the parent turn waiting", () => {
	const card = approvalEntry();
	assert.equal(card.kind, "approval");
	if (card.kind !== "approval") throw new Error("expected an approval fixture");
	card.approval.jobId = "job-1";
	for (const running of [false, true]) {
		const entries = [user("go")];
		if (running) entries.push(said("", [call("b", "bash", {})]));
		entries.push(card);
		const turn = oneTurn(entries, busy());
		assert.equal(workingPhrase(turn), running ? "Running a command…" : "Thinking…");
		assert.equal(turn.waitingApproval, false);
	}
});

for (const status of ["allowed", "denied", "expired"] as const) {
	test(`approval wait: ${status} returns to the step title`, () => {
		const turn = oneTurn(
			[user("go"), said("", [call("b", "bash", {})]), approvalEntry(), approvalEntry(status, true)],
			busy(),
		);
		assert.equal(turn.waitingApproval, false);
		assert.equal(statusLine(turn), "Running a command…");
		assert.equal(workingPhrase(turn), "Running a command…");
	});
}

test("approval wait: earlier-turn pending cards never affect a new turn", () => {
	const turns = buildTimeline(
		[user("first"), approvalEntry(), said("done"), user("next")],
		busy(),
	).filter((item): item is Turn => item.type === "turn");
	assert.equal(turns[0]?.waitingApproval, false);
	assert.equal(turns[1]?.waitingApproval, false);
	assert.equal(workingPhrase(turns[1]), "Thinking…");
});

test("turns: a user or ask message starts a turn that runs until the next user/ask message or reset", () => {
	nextId = 1;
	const timeline = buildTimeline([
		user("first"),
		said("one"),
		ask("coder", "question?"),
		said("answer to ask"),
		reset(),
		user("after reset"),
		said("two"),
	]);
	assert.deepEqual(
		timeline.map((item) =>
			item.type === "turn" ? `${item.prompt?.kind}:${item.prompt?.text}` : item.type,
		),
		["user:first", "ask:question?", "reset", "user:after reset"],
	);
	const turns = timeline.filter((item): item is Turn => item.type === "turn");
	assert.equal(turns[0]?.answer?.text, "one");
	assert.equal(turns[1]?.prompt?.from, "coder");
	assert.equal(turns[1]?.answer?.text, "answer to ask");
	assert.equal(turns[2]?.answer?.text, "two");
	assert.ok(turns.every((turn) => !turn.open));
	assert.deepEqual(buildTimeline([]), []);
});

test("turns: entries before the first loaded user message form a turn without a prompt; orphan tool results become steps", () => {
	nextId = 100;
	const turn = oneTurn([result("gone", "bash", "late output"), said("the answer")]);
	assert.equal(turn.prompt, undefined);
	assert.equal(turn.steps.length, 1);
	assert.equal(turn.steps[0]?.title, "Ran a command");
	assert.equal(turn.answer?.text, "the answer");
});

test("turns: commentary is text before the last tool call, the answer is the text after it", () => {
	nextId = 1;
	const turn = oneTurn([
		user("go"),
		said("I'll look at the files first.", [call("a", "read", { path: "/w/a.ts" })]),
		result("a", "read", "x"),
		said("Now running the tests.", [call("b", "bash", { command: "npm test" })]),
		result("b", "bash", "pass"),
		said("   "),
		said("Everything passes."),
	]);
	assert.deepEqual(
		turn.items.map((item) =>
			item.type === "commentary" ? `c:${item.text}` : `s:${item.step.title}`,
		),
		[
			"c:I'll look at the files first.",
			"s:Looked at a file",
			"c:Now running the tests.",
			"s:Ran a command",
		],
	);
	assert.equal(turn.answer?.text, "Everything passes.");
	assert.equal(turn.steps.length, 2);
});

test("job results remain visible without turning into owner prompts or splitting a turn", () => {
	const result = {
		id: 9999,
		kind: "job-result" as const,
		title: "Daily check",
		status: "failed",
		summary: "Not available",
	};
	assert.deepEqual(buildTimeline([result]), [
		{
			type: "job",
			key: "job-9999",
			entry: 9999,
			jobId: undefined,
			title: result.title,
			status: result.status,
			summary: result.summary,
		},
	]);
	const timeline = buildTimeline([user("Keep working"), result, said("Done")]);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "job"],
	);
	assert.equal((timeline[0] as Turn).answer?.text, "Done");
});

test("routine starts stay quiet before their result arrives, while Test and user starts remain visible", () => {
	const started: EntryDto = {
		id: 1,
		kind: "job-started",
		jobId: "j1",
		title: "Daily check",
		routine: true,
	};
	assert.deepEqual(buildTimeline([started], { busy: false, tools: [] }), []);
	for (const visible of [
		{ ...started, test: true },
		{ ...started, routine: false },
	])
		assert.deepEqual(
			buildTimeline([visible], { busy: false, tools: [] }).map((item) => item.type),
			["job"],
		);
	assert.deepEqual(
		buildTimeline([
			started,
			{
				id: 2,
				kind: "job-result",
				jobId: "j1",
				title: "Daily check",
				status: "failed",
				summary: "Could not finish",
			},
		]).map((item) => (item.type === "job" ? item.entry : -1)),
		[2],
	);
});

test("incremental SSE keeps an active scheduled job hidden through a quiet result", () => {
	const started: EntryDto = {
		id: 1,
		kind: "job-started",
		jobId: "j1",
		routine: true,
		title: "Scheduled",
	};
	const result: EntryDto = {
		id: 2,
		kind: "job-result",
		jobId: "j1",
		status: "done",
		title: "Scheduled",
		summary: "Nothing new",
		quiet: true,
	};
	const initial = applySnapshot(emptyChat(), { entries: [], live: IDLE_LIVE, gap: false });
	const active = applyUpdate(initial, { entries: [started], live: IDLE_LIVE });
	assert.deepEqual(active.entries, [started]);
	assert.deepEqual(buildTimeline(active.entries, active.live), []);
	const done = applyUpdate(active, { entries: [result], live: IDLE_LIVE });
	assert.deepEqual(done.entries, [started, result]);
	assert.deepEqual(buildTimeline(done.entries, done.live), []);
	const loud = applyUpdate(active, {
		entries: [{ ...result, quiet: false, summary: "An update" }],
		live: IDLE_LIVE,
	});
	assert.deepEqual(
		buildTimeline(loud.entries, loud.live).map((item) => item.type === "job" && item.entry),
		[2],
	);
});

test("quiet job results hide their start notice, but Test results remain visible", () => {
	const started: EntryDto = { id: 1, kind: "job-started", jobId: "j1", title: "Daily check" };
	const quiet: EntryDto = {
		id: 2,
		kind: "job-result",
		jobId: "j1",
		title: "Daily check",
		status: "done",
		summary: "NOTHING_NEW",
		quiet: true,
	};
	assert.deepEqual(buildTimeline([started, quiet], { busy: false, tools: [] }), []);
	assert.deepEqual(
		buildTimeline([started, { ...quiet, quiet: false }], { busy: false, tools: [] }).map(
			(item) => item.type,
		),
		["job"],
	);
});

test("start and missed notices are passive and cannot mask an unanswered turn's failure", () => {
	const timeline = buildTimeline(
		[
			user("Do it"),
			{ id: 100, kind: "job-started", jobId: "j1", title: "Daily check" },
			{
				id: 101,
				kind: "routine-missed",
				routineId: "r1",
				name: "Daily check",
				at: 10,
				timezone: "Asia/Ho_Chi_Minh",
				pending: true,
			},
		],
		{ busy: false, tools: [], failure: { reason: "model_error" } },
	);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "job", "routine-missed"],
	);
	assert.deepEqual((timeline[0] as Turn).failure, { reason: "model_error" });
	assert.ok(timeline[2].type === "routine-missed");
	assert.equal(timeline[2].timezone, "Asia/Ho_Chi_Minh");
});

test("a passive job result cannot mask an unanswered turn's failure", () => {
	const timeline = buildTimeline(
		[
			user("Do it"),
			{ id: 9999, kind: "job-result", title: "Daily check", status: "done", summary: "All good" },
		],
		{ busy: false, tools: [], failure: { reason: "model_error", detail: "provider 503" } },
	);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["turn", "job"],
	);
	assert.deepEqual((timeline[0] as Turn).failure, {
		reason: "model_error",
		detail: "provider 503",
	});
});

test("turns: a turn without tool calls is just an answer; a turn with tools but no closing text has no answer", () => {
	nextId = 1;
	const plain = oneTurn([user("hi"), said("hello")]);
	assert.equal(plain.answer?.text, "hello");
	assert.equal(plain.steps.length, 0);
	assert.equal(plain.summary, "");
	nextId = 1;
	const dangling = oneTurn([
		user("hi"),
		said("looking", [call("a", "read", { path: "a.ts" })]),
		result("a", "read", "x"),
	]);
	assert.equal(dangling.answer, undefined);
	assert.equal(
		dangling.items[0]?.type,
		"commentary",
		"text before a tool call is commentary even without a closing answer",
	);
});

test("turns: text in several assistant entries after the last tool call is joined into one answer", () => {
	nextId = 1;
	const turn = oneTurn([user("q"), said("part one"), said("part two")]);
	assert.equal(turn.answer?.text, "part one\n\npart two");
});

// ── sub-merges (spec B) ──

test("steps: consecutive reads merge into one row (names joined, +N more after 5); unique files are counted", () => {
	nextId = 1;
	const paths = ["/w/a.ts", "/w/b.ts", "/w/c.ts", "/w/d.ts", "/w/e.ts", "/w/f.ts", "/w/a.ts"];
	const calls = paths.map((path, i) => call(`r${i}`, "read", { path }));
	const turn = oneTurn(worked(calls));
	assert.equal(turn.steps.length, 1);
	const step = turn.steps[0];
	assert.equal(step?.title, "Looked at 6 files", "a.ts twice is one file");
	assert.equal(step?.detail, "a.ts, b.ts, c.ts, d.ts, e.ts +1 more");
	assert.equal(step?.calls.length, 7);
	assert.doesNotMatch(`${step?.title} ${step?.detail}`, /\/w\//, "basenames only");
});

test("steps: write and edit calls in a row are one file-change row; remember calls merge; bash, subagent and team_ask never do", () => {
	nextId = 1;
	const change = oneTurn(
		worked([
			call("w", "write", { path: "/w/new.ts", content: "x" }),
			call("e", "edit", { path: "/w/old.ts" }),
			call("e2", "edit", { path: "/w/old.ts" }),
		]),
	);
	assert.equal(change.steps.length, 1);
	assert.equal(change.steps[0]?.title, "Changed 2 files");
	assert.equal(change.steps[0]?.detail, "new.ts, old.ts");

	nextId = 1;
	const savedViaMemory = oneTurn(
		worked([
			call("a", "memory", { action: "add", scope: "bot", text: "likes tea" }),
			call("b", "memory", { action: "add", scope: "user", text: "lives in Oslo" }),
		]),
	);
	assert.equal(savedViaMemory.steps.length, 1);
	assert.equal(savedViaMemory.steps[0]?.title, "Remembered 2 notes");
	const remembered = oneTurn(
		worked([
			call("a", "remember", { text: "likes tea" }),
			call("b", "remember", { text: "lives in Oslo" }),
		]),
	);
	assert.equal(remembered.steps.length, 1);
	assert.equal(remembered.steps[0]?.title, "Remembered 2 notes");

	nextId = 1;
	const never = oneTurn(
		worked([
			call("1", "bash", { command: "ls" }),
			call("2", "bash", { command: "pwd" }),
			call("3", "subagent", { task: "t" }),
			call("4", "subagent", { task: "u" }),
			call("5", "team_ask", { bot: "scout", question: "q" }),
			call("6", "team_ask", { bot: "scout", question: "q" }),
		]),
	);
	assert.equal(never.steps.length, 6);
});

test("steps: a different family, a failed call or a text in between ends a merge", () => {
	nextId = 1;
	const mixed = oneTurn(
		worked([
			call("1", "read", { path: "a" }),
			call("2", "bash", { command: "ls" }),
			call("3", "read", { path: "b" }),
		]),
	);
	assert.deepEqual(
		mixed.steps.map((step) => step.title),
		["Looked at a file", "Ran a command", "Looked at a file"],
	);

	nextId = 1;
	const failed = oneTurn([
		user("go"),
		said("", [
			call("1", "read", { path: "a" }),
			call("2", "read", { path: "missing" }),
			call("3", "read", { path: "c" }),
		]),
		result("1", "read", "x"),
		result("2", "read", "ENOENT", false),
		result("3", "read", "x"),
		said("done"),
	]);
	assert.deepEqual(
		failed.steps.map((step) => `${step.status}:${step.title}`),
		["done:Looked at a file", "error:Couldn't open that file", "done:Looked at a file"],
	);

	nextId = 1;
	const split = oneTurn([
		user("go"),
		said("first", [call("1", "read", { path: "a" })]),
		result("1", "read", "x"),
		said("second", [call("2", "read", { path: "b" })]),
		result("2", "read", "x"),
		said("done"),
	]);
	assert.equal(split.steps.length, 2, "commentary between two reads keeps them apart");
});

// ── titles (spec C) ──

test("titles: every tool has a running, done and error title in plain words", () => {
	const cases: { name: string; args: unknown; running: string; done: string; error: string }[] = [
		{
			name: "bash",
			args: { command: "ls" },
			running: "Running a command…",
			done: "Ran a command",
			error: "A command didn't work",
		},
		{
			name: "read",
			args: { path: "/a/b.txt" },
			running: "Reading a file…",
			done: "Looked at a file",
			error: "Couldn't open that file",
		},
		{
			name: "write",
			args: { path: "/a/app.ts" },
			running: "Creating a file…",
			done: "Created app.ts",
			error: "Couldn't create that file",
		},
		{
			name: "edit",
			args: { path: "/a/app.ts" },
			running: "Editing a file…",
			done: "Edited app.ts",
			error: "Couldn't make that change",
		},
		{
			name: "subagent",
			args: { task: "t" },
			running: "Asking a helper…",
			done: "A helper looked into it",
			error: "The helper couldn't finish",
		},
		{
			name: "remember",
			args: { scope: "bot", text: "likes tea" },
			running: "Saving that…",
			done: "Remembered: likes tea",
			error: "Couldn't save that",
		},
		{
			name: "forget",
			args: { id: "b3" },
			running: "Removing that…",
			done: "Forgot a note",
			error: "Couldn't remove that",
		},
		{
			name: "memory_list",
			args: {},
			running: "Checking notes…",
			done: "Checked notes",
			error: "Couldn't check notes",
		},
		{
			name: "search_chat",
			args: { query: "chot gia" },
			running: "Searching this chat…",
			done: "Searched this chat",
			error: "Couldn't search this chat",
		},
		{
			name: "team_list",
			args: {},
			running: "Checking the team…",
			done: "Checked the team",
			error: "Couldn't check the team",
		},
		{
			name: "team_ask",
			args: { bot: "scout", question: "q" },
			running: "Asking scout…",
			done: "Asked scout",
			error: "scout couldn't answer",
		},
		// M2.3 names: same plain words as the old ones they replace.
		{
			name: "ask_bot",
			args: { bot: "scout", question: "q" },
			running: "Asking scout…",
			done: "Asked scout",
			error: "scout couldn't answer",
		},
		{
			name: "memory",
			args: { action: "add", scope: "bot", text: "likes tea" },
			running: "Saving that…",
			done: "Remembered: likes tea",
			error: "Couldn't save that",
		},
		{
			name: "memory",
			args: { action: "remove", id: "b3" },
			running: "Removing that…",
			done: "Forgot a note",
			error: "Couldn't remove that",
		},
		{
			name: "some_new_tool",
			args: { x: 1 },
			running: "Working…",
			done: "Did a step",
			error: "A step didn't work",
		},
	];
	for (const c of cases) {
		nextId = 1;
		const running = oneTurn([user("x"), said("", [call("c", c.name, c.args)])], busy());
		assert.equal(running.steps[0]?.title, c.running, `${c.name} running`);
		nextId = 1;
		const done = oneTurn([
			user("x"),
			said("", [call("c", c.name, c.args)]),
			result("c", c.name, "fine"),
			said("ok"),
		]);
		assert.equal(done.steps[0]?.title, c.done, `${c.name} done`);
		nextId = 1;
		const failed = oneTurn([
			user("x"),
			said("", [call("c", c.name, c.args)]),
			result("c", c.name, "boom", false),
			said("ok"),
		]);
		assert.equal(failed.steps[0]?.title, c.error, `${c.name} error`);
		assert.equal(failed.steps[0]?.status, "error");
		for (const title of [c.running, c.done, c.error]) {
			assert.doesNotMatch(
				title,
				/\b(bash|memory|memory_list|team_list|team_ask|ask_bot|subagent|exit|ENOENT|JSON)\b/i,
				`${c.name}: no jargon in "${title}"`,
			);
		}
	}
});

test("titles: bash curl/wget of a URL is 'Opened <host>' (credentials, port, path and query dropped); other commands stay generic", () => {
	assert.equal(webHost("curl -s https://Example.com:8443/a/b?x=1"), "example.com");
	assert.equal(webHost("wget -q http://user:secret@files.example.org/x.zip"), "files.example.org");
	assert.equal(webHost("curl https://[::1]:3000/"), "[::1]");
	assert.equal(webHost("echo https://example.com"), undefined, "not a download command");
	assert.equal(webHost("curl localhost"), undefined);
	nextId = 1;
	const calls = [call("a", "bash", { command: "curl -s https://api.example.com/v1/items" })];
	const running = oneTurn([user("x"), said("", calls)], busy());
	assert.equal(running.steps[0]?.title, "Opening api.example.com…");
	const done = oneTurn(worked(calls, ["{}"]));
	assert.equal(done.steps[0]?.title, "Opened api.example.com");
	assert.doesNotMatch(
		JSON.stringify([done.steps[0]?.title, done.steps[0]?.detail, done.summary]),
		/secret|v1\/items/,
	);
	nextId = 1;
	const failed = oneTurn([
		user("x"),
		said("", calls),
		result("a", "bash", "curl: (6) Could not resolve host", false),
		said("sorry"),
	]);
	assert.equal(failed.steps[0]?.title, "Couldn't open api.example.com");
	nextId = 1;
	const generic = oneTurn(worked([call("a", "bash", { command: "ls -la /secret/path" })]));
	assert.equal(generic.steps[0]?.title, "Ran a command");
	assert.equal(generic.steps[0]?.detail, undefined, "the command is only in the expanded details");
	assert.equal(generic.steps[0]?.calls[0]?.command, "ls -la /secret/path");
});

test("titles: bot names, note text and file names; directories never appear; clipped JSON arguments still work", () => {
	assert.equal(basename("/Users/me/project/src/app.ts"), "app.ts");
	assert.equal(basename("C:\\Users\\me\\file.txt"), "file.txt");
	assert.equal(basename("dir/"), "dir");
	nextId = 1;
	const long = "x".repeat(200);
	const note = oneTurn(worked([call("a", "remember", { scope: "user", text: long })]));
	assert.match(
		note.steps[0]?.title ?? "",
		/^Remembered: x{60}…$/,
		"notes are cut to 60 characters",
	);
	// The server clips argument JSON at 500 characters: the closing brace and quote may be missing.
	nextId = 1;
	const clipped: EntryDto = {
		id: id(),
		kind: "assistant",
		text: "",
		toolCalls: [
			{
				callId: "c",
				name: "bash",
				args: `{"command":"curl -s https://clipped.example/${"a".repeat(30)}…`,
			},
		],
	};
	const turn = oneTurn([user("x"), clipped, result("c", "bash", "ok"), said("done")]);
	assert.equal(turn.steps[0]?.title, "Opened clipped.example");
	nextId = 1;
	const garbage: EntryDto = {
		id: id(),
		kind: "assistant",
		text: "",
		toolCalls: [{ callId: "c", name: "read", args: "not json" }],
	};
	assert.equal(
		oneTurn([user("x"), garbage, result("c", "read", "ok"), said("d")]).steps[0]?.title,
		"Looked at a file",
	);
});

// ── summaries (spec G) ──

test("summary: outcome grammar — verbs joined with 'and', unique files, command counts, first appearance order", () => {
	const summary = (calls: { callId: string; name: string; args: unknown }[]) => {
		nextId = 1;
		return oneTurn(worked(calls)).summary;
	};
	assert.equal(
		summary([
			call("1", "read", { path: "a" }),
			call("2", "read", { path: "b" }),
			call("3", "read", { path: "c" }),
		]),
		"Looked at 3 files",
	);
	assert.equal(
		summary([call("1", "read", { path: "a" }), call("2", "read", { path: "a" })]),
		"Looked at a file",
		"unique files",
	);
	assert.equal(
		summary([
			call("1", "edit", { path: "a" }),
			call("2", "edit", { path: "b" }),
			call("3", "bash", { command: "x" }),
			call("4", "bash", { command: "y" }),
			call("5", "bash", { command: "z" }),
		]),
		"Edited 2 files and ran 3 commands",
	);
	assert.equal(summary([call("1", "bash", { command: "ls" })]), "Ran a command");
	assert.equal(
		summary([call("1", "write", { path: "a" }), call("2", "edit", { path: "a" })]),
		"Created a file and edited a file",
	);
	assert.equal(
		summary([
			call("1", "read", { path: "a" }),
			call("2", "bash", { command: "x" }),
			call("3", "team_ask", { bot: "scout" }),
		]),
		"Looked at a file, ran a command and asked scout",
	);
	assert.equal(
		summary([
			call("1", "read", { path: "a" }),
			call("2", "bash", { command: "x" }),
			call("3", "team_ask", { bot: "scout" }),
			call("4", "remember", { text: "t" }),
			call("5", "subagent", { task: "t" }),
		]),
		"Looked at a file, ran a command, asked scout and 2 more",
		"at most three phrases, then 'and N more'",
	);
	assert.equal(
		summary([
			call("1", "bash", { command: "curl https://a.example" }),
			call("2", "bash", { command: "curl https://b.example" }),
		]),
		"Opened 2 sites",
	);
	assert.equal(summary([call("1", "subagent", { task: "t" })]), "Asked a helper");
	assert.equal(
		summary([
			call("1", "ask_bot", { bot: "scout" }),
			call("2", "memory", { action: "add", text: "t" }),
			call("3", "memory", { action: "remove", id: "b1" }),
		]),
		"Asked scout, remembered a note and forgot a note",
	);
	assert.equal(
		summary([call("1", "team_ask", { bot: "scout" }), call("2", "team_ask", { bot: "coder" })]),
		"Asked 2 bots",
	);
	assert.equal(
		summary([call("1", "team_list", {}), call("2", "memory_list", {})]),
		"Checked the team and checked notes",
	);
	assert.equal(summary([call("1", "search_chat", { query: "x" })]), "Searched this chat");
	assert.equal(summary([]), "");
});

test("summary: a failed call is not an outcome; it is counted as 'didn't work'", () => {
	nextId = 1;
	const turn = oneTurn([
		user("x"),
		said("", [
			call("1", "bash", { command: "a" }),
			call("2", "bash", { command: "b" }),
			call("3", "read", { path: "p" }),
		]),
		result("1", "bash", "ok"),
		result("2", "bash", "no", false),
		result("3", "read", "ENOENT", false),
		said("hm"),
	]);
	assert.equal(turn.summary, "Ran a command and 2 steps didn't work");
	nextId = 1;
	const one = oneTurn([
		user("x"),
		said("", [call("1", "bash", { command: "a" })]),
		result("1", "bash", "no", false),
		said("hm"),
	]);
	assert.equal(one.summary, "1 step didn't work");
});

// ── errors (spec D) ──

test("errors: an egress policy block is explained with the host and an action that opens the hosts editor", () => {
	nextId = 1;
	const blocked = oneTurn([
		user("x"),
		said("", [call("a", "bash", { command: "curl -s https://blocked.example/data" })]),
		result(
			"a",
			"bash",
			"curl: (22) The requested URL returned error: 403 blocked by request policy",
			false,
		),
		said("I could not."),
	]);
	const step = blocked.steps[0];
	assert.equal(step?.status, "error");
	assert.equal(step?.title, "Couldn't open blocked.example");
	assert.equal(
		step?.explanation?.text,
		"This bot isn't allowed to reach blocked.example from commands. Add it under Websites scripts & commands may reach.",
	);
	assert.equal(step?.explanation?.action, "edit-hosts");
	assert.doesNotMatch(
		`${step?.title} ${step?.explanation?.text}`,
		/403|curl|policy|exit/i,
		"no HTTP code or tool text in the plain words",
	);
	assert.match(
		step?.calls[0]?.output ?? "",
		/blocked by request policy/,
		"the raw output stays in the details",
	);

	// `curl -s` exits 0 with the policy's body: the step still counts as a failure.
	nextId = 1;
	const silent = oneTurn([
		user("x"),
		said("", [call("a", "bash", { command: "curl -s https://blocked.example/data" })]),
		result("a", "bash", "blocked by request policy", true),
		said("no"),
	]);
	assert.equal(silent.steps[0]?.status, "error");
	assert.equal(silent.steps[0]?.explanation?.action, "edit-hosts");

	// A command that merely prints the phrase (not opening a site) and succeeded is not a block.
	nextId = 1;
	const printed = oneTurn([
		user("x"),
		said("", [call("a", "bash", { command: "cat docs/ux-tool-groups.md" })]),
		result("a", "bash", "... blocked by request policy ...", true),
		said("here"),
	]);
	assert.equal(printed.steps[0]?.status, "done");
	assert.equal(printed.steps[0]?.explanation, undefined);

	// Not a curl command (host unknown) that failed: still explained.
	nextId = 1;
	const other = oneTurn([
		user("x"),
		said("", [call("a", "bash", { command: "git clone repo" })]),
		result("a", "bash", "fatal: blocked by request policy", false),
		said("no"),
	]);
	assert.equal(
		other.steps[0]?.explanation?.text,
		"This bot isn't allowed to reach that site from commands. Add it under Websites scripts & commands may reach.",
	);
	assert.equal(other.steps[0]?.title, "A command didn't work");
});

test("errors: a busy team member is explained; unknown failures get a muted title and no invented explanation", () => {
	nextId = 1;
	const busyBot = oneTurn([
		user("x"),
		said("", [call("a", "team_ask", { bot: "scout", question: "q" })]),
		result("a", "team_ask", "bot scout is busy, try later", false),
		said("later"),
	]);
	assert.equal(busyBot.steps[0]?.title, "scout is busy right now");
	assert.equal(
		busyBot.steps[0]?.explanation?.text,
		"scout is busy right now — try again in a moment.",
	);
	assert.equal(busyBot.steps[0]?.explanation?.action, undefined);

	nextId = 1;
	const unknown = oneTurn([
		user("x"),
		said("", [call("a", "bash", { command: "false" })]),
		result("a", "bash", "exit code 1\nECONNREFUSED", false),
		said("no"),
	]);
	assert.equal(unknown.steps[0]?.explanation, undefined);
	assert.doesNotMatch(unknown.steps[0]?.title ?? "", /exit|ECONNREFUSED|\b1\b/);
});

test("errors: a turn with no answer after a model error or a failed run carries the technical reason for 'Details' only", () => {
	nextId = 1;
	const modelError = oneTurn([user("x"), said("", [], 5, "provider 503 overloaded")]);
	assert.equal(modelError.answer, undefined);
	assert.deepEqual(modelError.failure, { reason: "error", detail: "provider 503 overloaded" });
	nextId = 1;
	const liveFailure = oneTurn([user("x")], {
		busy: false,
		tools: [],
		failure: { reason: "aborted", detail: "by user" },
	});
	assert.deepEqual(liveFailure.failure, { reason: "aborted", detail: "by user" });
	nextId = 1;
	const answered = oneTurn([user("x"), said("fine")], {
		busy: false,
		tools: [],
		failure: { reason: "old" },
	});
	assert.equal(answered.failure, undefined, "an answered turn is not a failure");
	nextId = 1;
	const retried = oneTurn([user("x"), said("", [], 5, "overloaded"), said("worked on retry")]);
	assert.equal(retried.failure, undefined);
});

test("Stopped. stays: the server's `stopped` marker keeps the line under its turn — across later messages, as a reload reads the page, and under a cut-off answer (Devin QA 2026-11-23)", () => {
	// The repro: Stop while the bot answers, then send another message. Before the marker the line came from `live.failure`
	// alone, which the next run drops and which only the newest turn ever had.
	nextId = 1;
	const first = oneTurn([
		user("x"),
		said("Let me check", [call("a", "bash", { command: "ls" })]),
		result("a", "bash", "aborted", false),
		stopped(9_000),
	]);
	assert.deepEqual(first.failure, { reason: "aborted" });
	assert.equal(first.answer, undefined);
	assert.equal(failureMessage(first.failure as { reason: string }), "Stopped.");
	// Two turns read as a reload reads the page (no live failure): the first keeps its line, the second is an ordinary answer.
	nextId = 1;
	const timeline = buildTimeline(
		[
			user("a"),
			said("Let me check", [call("a", "bash", { command: "ls" })]),
			result("a", "bash", "aborted", false),
			stopped(9_000),
			user("b"),
			said("Done"),
		],
		IDLE_LIVE,
	);
	const turns = timeline.filter((item): item is Turn => item.type === "turn");
	assert.equal(turns.length, 2);
	assert.deepEqual(turns[0]?.failure, { reason: "aborted" }, "the stopped turn keeps its line");
	assert.equal(turns[0]?.answer, undefined);
	assert.equal(turns[1]?.failure, undefined, "the next turn is not a failure");
	assert.equal(turns[1]?.answer?.text, "Done");
	// The answer that was cut off stays, with "Stopped." under it.
	nextId = 1;
	const cut = oneTurn([user("a"), said("Word Word Wor"), stopped()]);
	assert.equal(cut.answer?.text, "Word Word Wor");
	assert.deepEqual(cut.failure, { reason: "aborted" });
	// Without a marker (a Stop before this fix), the live failure still marks the newest unanswered turn, as before.
	nextId = 1;
	const legacy = oneTurn([user("x")], { busy: false, tools: [], failure: { reason: "aborted" } });
	assert.deepEqual(legacy.failure, { reason: "aborted" });
});

// ── duration ──

test("duration: first entry timestamp → answer timestamp when both exist", () => {
	nextId = 1;
	const turn = oneTurn([
		user("x", 1_000),
		said("", [call("a", "read", { path: "p" })], 3_000),
		result("a", "read", "x"),
		said("done", [], 33_000),
	]);
	assert.equal(turn.startedAt, 1_000);
	assert.equal(turn.durationMs, 32_000);
	nextId = 1;
	const noAnswerAt = oneTurn([user("x", 1_000), said("done")]);
	assert.equal(noAnswerAt.durationMs, undefined);
	assert.equal(noAnswerAt.startedAt, 1_000);
	nextId = 1;
	const noStart = oneTurn([user("x"), said("done", [], 9_000)]);
	assert.equal(noStart.durationMs, undefined);
	nextId = 1;
	const assistantStart = oneTurn([
		user("x"),
		said("a", [call("a", "read", { path: "p" })], 2_000),
		result("a", "read", "x"),
		said("b", [], 5_000),
	]);
	assert.equal(assistantStart.startedAt, 2_000, "no user timestamp: the first entry that has one");
	assert.equal(assistantStart.durationMs, 3_000);
	assert.equal(formatDuration(32_000), "32s");
	assert.equal(formatDuration(65_000), "1m 5s");
	assert.equal(formatDuration(120_000), "2m");
	assert.equal(formatDuration(3_780_000), "1h 3m");
	assert.equal(formatDuration(100), "1s", "never 0s");
});

// ── the running turn ──

test("running turn: the last turn is open while busy; calls without a result run; live slots add steps; partial and retry are carried", () => {
	nextId = 1;
	const entries = [
		user("go", 1_000),
		said("Checking.", [call("a", "read", { path: "/w/a.ts" })]),
		result("a", "read", "x"),
		said("", [call("b", "bash", { command: "npm test" })]),
	];
	const live: LiveDto = busy({
		partial: "Streaming **text",
		tools: [
			{ callId: "b", name: "bash", status: "running", args: "{}" },
			{ callId: "c", name: "team_ask", status: "running", args: '{"bot":"scout","question":"q"}' },
		],
	});
	const timeline = buildTimeline(entries, live);
	const turn = timeline.at(-1) as Turn;
	assert.equal(turn.open, true);
	assert.deepEqual(
		turn.steps.map((step) => `${step.status}:${step.title}`),
		["done:Looked at a file", "running:Running a command…", "running:Asking scout…"],
	);
	assert.equal(turn.partial, "Streaming **text");
	assert.equal(turn.retrying, false);
	assert.equal(statusLine(turn), "Asking scout…", "the newest running step is the status");

	const retrying = buildTimeline(entries, busy({ retry: { at: 0, error: "overloaded 529" } })).at(
		-1,
	) as Turn;
	assert.equal(retrying.retrying, true);
	assert.equal(statusLine(retrying), "Having trouble — trying again…");
	assert.doesNotMatch(statusLine(retrying), /overloaded|529/);

	nextId = 1;
	const finished = buildTimeline(entries).at(-1) as Turn;
	assert.equal(finished.open, false);
	assert.equal(
		finished.steps[1]?.status,
		"done",
		"an interrupted call in a finished turn is not shown as running",
	);
});

test("running turn: busy before the first entry arrives (or after a reset) gives a synthetic open turn; earlier turns stay finished", () => {
	nextId = 1;
	const fresh = buildTimeline([], busy());
	assert.equal(fresh.length, 1);
	assert.equal((fresh[0] as Turn).open, true);
	assert.equal(statusLine(fresh[0] as Turn), "Working…");
	nextId = 1;
	const afterReset = buildTimeline([user("old"), said("older answer"), reset()], busy());
	assert.deepEqual(
		afterReset.map((item: TimelineItem) =>
			item.type === "turn" ? `turn:${item.open}` : item.type,
		),
		["turn:false", "reset", "turn:true"],
	);
	nextId = 1;
	const twoTurns = buildTimeline([user("a"), said("one"), user("b")], busy());
	assert.deepEqual(
		twoTurns.map((item) => (item.type === "turn" ? item.open : "reset")),
		[false, true],
	);
});

// ── plain failure messages ──

test("failureMessage: maps overloaded/rate-limit, auth/credentials, aborted and fallback to plain sentences", () => {
	const busy = "The AI service is busy right now. Try again in a moment.";
	const auth = "The AI account needs attention. Check AI accounts in Settings.";
	const fallback = "Something went wrong on our side. Try again.";

	// Leading HTTP statuses (Anthropic/OpenAI SDK and pi-ai formatProviderError)
	assert.equal(
		failureMessage({ reason: "model_error", detail: "HTTP 429 too many requests" }),
		busy,
	);
	assert.equal(failureMessage({ reason: "model_error", detail: "529 overloaded_error" }), busy);
	assert.equal(failureMessage({ reason: "model_error", detail: "503 Service Unavailable" }), busy);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "OpenAI API error (429): rate limit" }),
		busy,
	);
	assert.equal(failureMessage({ reason: "model_error", detail: "401 Unauthorized" }), auth);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "OpenAI API error (401): Incorrect API key" }),
		auth,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "403 authentication failed" }),
		auth,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "403 Forbidden: invalid api key" }),
		auth,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "403 Forbidden: model not allowed" }),
		fallback,
	);

	// 400 bodies containing 5xx/401/credential substrings must stay generic
	assert.equal(
		failureMessage({
			reason: "model_error",
			detail:
				'400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.561.content: invalid"},"request_id":"req_01-500-abc"}',
		}),
		fallback,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "400 max_tokens <= 512" }),
		fallback,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "400 messages.401.content: bad" }),
		fallback,
	);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "400 tool credential_lookup failed" }),
		fallback,
	);
	assert.equal(
		failureMessage({
			reason: "model_error",
			detail: "OpenAI API error (400): invalid_request_error",
		}),
		fallback,
	);

	// Keyword fallback only when there is no leading HTTP status
	assert.equal(failureMessage({ reason: "model_error", detail: "overloaded_error" }), busy);
	assert.equal(failureMessage({ reason: "model_error", detail: "rate_limit_error" }), busy);
	assert.equal(failureMessage({ reason: "model_error", detail: "Rate limit exceeded" }), busy);
	assert.equal(failureMessage({ reason: "model_error", detail: "authentication_error" }), auth);
	assert.equal(failureMessage({ reason: "model_error", detail: "invalid x-api-key" }), auth);
	assert.equal(failureMessage({ reason: "model_error", detail: "invalid api key" }), auth);
	assert.equal(failureMessage({ reason: "model_error", detail: "no api key" }), auth);
	assert.equal(
		failureMessage({ reason: "model_error", detail: "credential_lookup failed" }),
		fallback,
	);

	assert.equal(
		failureMessage({ reason: "error", detail: "invalid_request_error request_id=req_123" }),
		fallback,
	);
	assert.equal(failureMessage({ reason: "faulted" }), fallback);
	assert.equal(failureMessage({ reason: "aborted", detail: "by user" }), "Stopped.");
});

// ── routines (M3a-2) ──

test("routines: a routine's prompt starts a turn as a quiet provenance line, not a user bubble", () => {
	const timeline = buildTimeline([
		routine("Morning news", 1000),
		said("Here is the news.", [], 2000),
	]);
	assert.equal(timeline.length, 1);
	const turn = timeline[0] as Turn;
	assert.equal(turn.prompt?.kind, "routine");
	assert.equal(turn.prompt?.name, "Morning news");
	assert.equal(turn.prompt?.test, false);
	assert.equal(turn.prompt?.at, 1000);
	assert.equal(turn.answer?.text, "Here is the news.");
	assert.equal(turn.open, false);

	const test = buildTimeline([routine("Morning news", 1000, true), said("All good.", [], 2000)]);
	assert.equal((test[0] as Turn).prompt?.test, true);
});

test("routines: a quiet run leaves no trace — its prompt and its 'nothing new' answer are hidden", () => {
	const quiet = buildTimeline([
		user("hello", 500),
		said("Hi.", [], 600),
		routine("Morning news", 1000),
		said("NOTHING_NEW", [], 2000),
		user("thanks", 3000),
		said("You're welcome.", [], 4000),
	]);
	assert.deepEqual(
		quiet.map((item) =>
			item.type === "turn" ? `${item.prompt?.kind}:${item.answer?.text}` : item.type,
		),
		["user:Hi.", "user:You're welcome."],
	);
	// A routine run that did find something stays, with its provenance line.
	const found = buildTimeline([routine(), said("Three new articles.")]);
	assert.equal(found.length, 1);
	// The sentinel alone is quiet; a sentence that merely starts with it is a real answer.
	assert.equal(buildTimeline([routine(), said("NOTHING_NEW: all quiet on the site.")]).length, 1);
});

test("routines: a paused routine is a quiet line of the app, and the newest turn still drives the header", () => {
	const timeline = buildTimeline([routine(), said("NOTHING_NEW"), paused("Morning news", 3)]);
	assert.deepEqual(
		timeline.map((item) => item.type),
		["notice"],
	);
	const notice = timeline[0];
	assert.equal(
		notice?.type === "notice" ? notice.text : "",
		'Routine "Morning news" paused after 3 failed runs in a row. You can turn it back on in About.',
	);
	assert.match(pausedNotice("Daily digest", 1), /after 1 failed run in a row/);
});

test("routines: a TEST run that answers NOTHING_NEW is shown — only scheduled runs are hidden", () => {
	const timeline = buildTimeline([
		routine("Morning news", 1000, true),
		said("NOTHING_NEW", [], 2000),
	]);
	assert.equal(timeline.length, 1);
	const turn = timeline[0] as Turn;
	assert.equal(turn.prompt?.test, true);
	assert.equal(turn.answer?.text, "NOTHING_NEW");
});

test("routines: the paused notice does not split a user's open turn; it comes after the turn", () => {
	// The run is recorded (and the notice written) after the user's follow-up was already placed.
	const timeline = buildTimeline([
		routine("Morning news", 1000),
		said("", [], 1500, "the model failed"),
		user("are you there?", 2000),
		paused("Morning news", 3),
		said("Yes, I am.", [], 3000),
	]);
	assert.deepEqual(
		timeline.map((item) => (item.type === "turn" ? `turn:${item.prompt?.kind}` : item.type)),
		["turn:routine", "turn:user", "notice"],
	);
	const answered = timeline[1] as Turn;
	assert.equal(
		answered.answer?.text,
		"Yes, I am.",
		"the user's message and its answer stay together",
	);
	// Still running: the notice waits for the open turn too.
	const open = buildTimeline([user("hi", 1), paused(), said("Hello", [], 2)], busy());
	assert.deepEqual(
		open.map((item) => item.type),
		["turn", "notice"],
	);
	assert.equal((open[0] as Turn).open, true);
});

test("routines: a steer that lands inside a scheduled run: no raw NOTHING_NEW, no bare provenance line", () => {
	// A steer is placed between the run's tool rounds (pi-durable harness/inbox.d.ts:49-52, `postTools`), so the user's
	// message sits between the routine input and the run's final answer. (A follow-up is placed after the answer.)
	const steered = buildTimeline([
		routine("Morning news", 1000),
		said("", [call("c1", "read", { path: "a.txt" })], 1100),
		result("c1", "read", "x"),
		user("also check b", 1200),
		said("NOTHING_NEW", [], 1300),
	]);
	assert.deepEqual(
		steered.map((item) =>
			item.type === "turn" ? `${item.prompt?.kind}:${item.answer?.text}` : item.type,
		),
		["routine:undefined", "user:undefined"],
		"the steps stay under their provenance line; the user's message stays; the sentinel is gone",
	);
	// A bare provenance line (nothing happened before the steer) is dropped.
	const bare = buildTimeline([
		routine("Morning news", 1000),
		user("hi", 1100),
		said("NOTHING_NEW", [], 1200),
	]);
	assert.deepEqual(
		bare.map((item) =>
			item.type === "turn" ? `${item.prompt?.kind}:${item.answer?.text}` : item.type,
		),
		["user:undefined"],
	);
	// A real answer after the steer is shown.
	const real = buildTimeline([
		routine("Morning news", 1000),
		user("hi", 1100),
		said("Hello!", [], 1200),
	]);
	assert.equal((real.at(-1) as Turn).answer?.text, "Hello!");
	// A follow-up AFTER a finished run is an ordinary user turn: its "NOTHING_NEW" is not special.
	const after = buildTimeline([
		routine(),
		said("Three articles."),
		user("thanks"),
		said("NOTHING_NEW"),
	]);
	assert.equal((after.at(-1) as Turn).answer?.text, "NOTHING_NEW");
});

test("routines: a scheduled run's streamed text is held back while it could still become NOTHING_NEW", () => {
	const turn = (items: ReturnType<typeof buildTimeline>) =>
		items.findLast((item) => item.type === "turn") as Turn;
	for (const partial of ["N", "NOTHING", "nothing_ne", '"NOTHING_NEW', "NOTHING_NEW"]) {
		const held = buildTimeline([routine("Morning news", 1000)], busy({ partial }));
		assert.equal(turn(held).partial, undefined, partial);
		assert.equal(turn(held).open, true);
	}
	const shown = buildTimeline(
		[routine("Morning news", 1000)],
		busy({ partial: "Three new articles" }),
	);
	assert.equal(turn(shown).partial, "Three new articles");
	// A test run and an ordinary chat show their text as it comes.
	const test = buildTimeline([routine("Morning news", 1000, true)], busy({ partial: "NOTHING" }));
	assert.equal(turn(test).partial, "NOTHING");
	const chat = buildTimeline([user("hi")], busy({ partial: "NOTHING" }));
	assert.equal(turn(chat).partial, "NOTHING");
	assert.ok(
		mayBecomeQuiet("NOT") &&
			!mayBecomeQuiet("NOW") &&
			!mayBecomeQuiet("") &&
			!mayBecomeQuiet("NOTHING_NEWS"),
	);
});

test("routines: the browser's quiet rule is the core's (the bundle cannot import server code)", () => {
	for (const answer of [
		"NOTHING_NEW",
		" nothing_new ",
		'"Nothing new"',
		"**NOTHING_NEW**.",
		"Nothing new today",
		"",
		"NEWS: nothing happened",
	]) {
		assert.equal(isQuietAnswer(answer), coreIsQuietAnswer(answer), JSON.stringify(answer));
	}
});

test("routines: state, run and paused sentences are plain words (no status codes, no JSON)", () => {
	const base = {
		id: "r1",
		name: "Morning news",
		schedule: "Every weekday at 7:00",
		enabled: true,
		nextRunAt: 1000,
		nextRun: "tomorrow at 7:00",
		pausedNote: "",
		testing: false,
		lastRuns: [],
	};
	assert.equal(routineState(base), "Next run tomorrow at 7:00");
	assert.equal(routineState({ ...base, enabled: false, nextRun: null }), "Off");
	assert.equal(
		routineState({ ...base, enabled: false, nextRun: null, pausedNote: "paused itself after 3" }),
		"Paused",
	);
	assert.equal(switchLabel(base), 'Run "Morning news" on its schedule');
	assert.equal(switchText(base), "On");
	assert.equal(switchText({ ...base, enabled: false, nextRun: null }), "Off");
	assert.equal(
		switchText({ ...base, enabled: false, nextRun: null, pausedNote: "paused" }),
		"Paused",
	);
	const run = (status: "done" | "quiet" | "skipped" | "failed" | "test", note: string) =>
		runLine({ at: 1000, atText: "Mon 16 Nov, 7:00", status, note });
	assert.equal(run("quiet", "nothing new"), "Nothing new");
	assert.equal(run("done", "3 new articles"), "Reported: 3 new articles");
	assert.equal(run("skipped", "computer was asleep"), "Skipped: computer was asleep");
	assert.equal(run("failed", "the bot gave no answer"), "Didn't work: the bot gave no answer");
	assert.equal(run("test", "all good"), "Test: all good");
	assert.equal(run("done", ""), "Reported something");
	assert.equal(
		pausedSentence("paused itself after 3 failed runs in a row; last problem: no model"),
		"Paused itself after 3 failed runs in a row. Last problem: no model.",
	);
	assert.equal(pausedSentence(""), "");
});

test("workingPhrase: retry, approval and running steps name themselves; partial text says 'Writing…'; otherwise 'Thinking…'", () => {
	nextId = 1;
	const idle = buildTimeline([], busy())[0] as Turn;
	assert.equal(workingPhrase(idle), "Thinking…");
	assert.equal(workingPhrase(undefined), "Thinking…");
	assert.equal(
		workingPhrase({ ...idle, partial: "Here is the start" }),
		"Writing…",
		"streamed text without a running step says Writing…",
	);
	const step = {
		key: "s",
		family: "read",
		status: "running",
		title: "Looking at 3 files…",
		calls: [],
		names: [],
	};
	const running = { ...idle, steps: [step] } as Turn;
	assert.equal(workingPhrase(running), "Looking at 3 files…", "a running step names the line");
	assert.equal(
		workingPhrase({ ...running, partial: "Here is the start" }),
		"Looking at 3 files…",
		"a running step outranks Writing…",
	);
	assert.equal(
		workingPhrase({ ...running, retrying: true }),
		"Having trouble — trying again…",
		"a retry beats a running step",
	);
	const done = { ...idle, steps: [{ ...step, status: "done" }] } as Turn;
	assert.equal(
		workingPhrase(done),
		"Thinking…",
		"a finished step falls back to the stable phrase (owner decision 2026-11-22: no time-based rotation)",
	);
});

test("Desk jump: user job on an older page is found via fallback result entry until start entry loads, and missing targets notify without leaving chat", () => {
	const started: EntryDto = {
		id: 12,
		kind: "job-started",
		jobId: "j1",
		title: "Check suppliers",
	};
	const result: EntryDto = {
		id: 50,
		kind: "job-result",
		jobId: "j1",
		title: "Check suppliers",
		status: "done",
		summary: "Found 3.",
	};

	// Before the older page with job-started loads, buildTimeline renders the result entry (#job-card-50).
	const resultOnly = buildTimeline([result]);
	assert.equal(resultOnly[0]?.type, "job");
	assert.equal(resultOnly[0]?.type === "job" ? resultOnly[0].entry : undefined, 50);

	// Once the older page loads, buildTimeline merges them onto job-started (#job-card-12).
	const bothPages = buildTimeline([started, result]);
	assert.equal(bothPages.length, 1);
	assert.equal(bothPages[0]?.type, "job");
	assert.equal(bothPages[0]?.type === "job" ? bothPages[0].entry : undefined, 12);

	const fakeContainer = (ids: string[]): QueryTarget<{ id: string }> => ({
		querySelector: (selector: string) => {
			for (const part of selector.split(",").map((s) => s.trim().slice(1))) {
				if (ids.includes(part)) return { id: part };
			}
			return null;
		},
	});

	assert.equal(
		findEntryTarget(fakeContainer(["job-card-50"]), { id: 12, fallbackId: 50 })?.id,
		"job-card-50",
		"finds fallback result card when start card is on an unloaded page",
	);
	assert.equal(
		findEntryTarget(fakeContainer(["job-card-12", "job-card-50"]), { id: 12, fallbackId: 50 })?.id,
		"job-card-12",
		"prefers start card once older page is loaded",
	);
	assert.equal(
		findEntryTarget(fakeContainer(["job-card-99"]), { id: 12, fallbackId: 50 }),
		null,
		"returns null when neither anchor is in the transcript",
	);

	// Verify useChatScroll & App notify with DESK_NOT_FOUND_MESSAGE when pages run out or fail, settle openEntry, and close narrow info pane.
	const root = path.resolve(import.meta.dirname, "../..");
	const scrollSrc = readFileSync(path.join(root, "web/src/useChatScroll.ts"), "utf8");
	assert.match(scrollSrc, /const step = nextEntryJumpStep\(/);
	assert.match(
		scrollSrc,
		/const entrySettled = useRef\(onEntrySettled\);\s*entrySettled\.current = onEntrySettled;/,
	);
	const focusBranch =
		/if \(step\.kind === "focus" && question\) \{([\s\S]*?)\n\t\t\} else if \(step\.kind === "load-older"\)/.exec(
			scrollSrc,
		)?.[1];
	assert.ok(focusBranch, "focus branch exists");
	assert.match(focusBranch, /entrySettled\.current\?\.\(openEntry\.nonce\);/);

	const loadFailedBranch =
		/else if \(step\.kind === "load-failed"\) \{([\s\S]*?)\n\t\t\} else if \(step\.kind === "not-found"\)/.exec(
			scrollSrc,
		)?.[1];
	assert.ok(loadFailedBranch, "load-failed branch exists");
	assert.match(loadFailedBranch, /entryLoadFailed\.current\?\.\(\);/);
	assert.match(loadFailedBranch, /entrySettled\.current\?\.\(openEntry\.nonce\);/);

	const notFoundBranch = /else if \(step\.kind === "not-found"\) \{([\s\S]*?)\n\t\t\}/.exec(
		scrollSrc,
	)?.[1];
	assert.ok(notFoundBranch, "not-found branch exists");
	assert.match(notFoundBranch, /entryNotFound\.current\?\.\(\);/);
	assert.match(notFoundBranch, /entrySettled\.current\?\.\(openEntry\.nonce\);/);
	const appSrc = readFileSync(path.join(root, "web/src/App.tsx"), "utf8");
	assert.match(appSrc, /if \(infoOpen && !wide\) changeInfo\(false, false\);/);
	assert.match(appSrc, /setWarnNotice\(DESK_NOT_FOUND_MESSAGE\)/);
	assert.match(appSrc, /setWarnNotice\(DESK_LOAD_FAILED_MESSAGE\)/);
	// Each pass-through of the load-failed callback: drop one and the jump settles with no notice.
	assert.match(appSrc, /onEntryLoadFailed=\{notifyEntryLoadFailed\}/);
	assert.match(appSrc, /onEntryLoadFailed=\{props\.onEntryLoadFailed\}/);
	const chatSource = readFileSync(path.join(root, "web/src/Chat.tsx"), "utf8");
	assert.match(chatSource, /onEntryLoadFailed: props\.onEntryLoadFailed,/);
	assert.match(chatSource, /needsRefetch: chat\.needsRefetch,/);
	assert.match(appSrc, /settleOpenEntry\(current, nonce\)/);
	assert.equal(DESK_NOT_FOUND_MESSAGE, "That task is no longer in this chat.");
	assert.equal(DESK_LOAD_FAILED_MESSAGE, "That task couldn't be opened right now. Try again.");
});

test("nextEntryJumpStep and settleOpenEntry: stale error retries once on a new nonce, fails on second error for same nonce, and clears settled openEntry", () => {
	const base = {
		nonce: 2,
		loaded: true,
		needsRefetch: false,
		settledNonce: undefined,
		triedLoadNonce: undefined,
		found: false,
		loadingOlder: false,
		error: undefined,
		nextBefore: 40,
	};

	// Stale error from an earlier scroll on a new jump (triedLoadNonce !== nonce) still attempts loadOlder once.
	assert.deepEqual(
		nextEntryJumpStep({ ...base, error: "HTTP 500" }),
		{ kind: "load-older" },
		"stale error plus new nonce tries loadOlder once",
	);

	// Second failure for the same nonce with older pages still to try is final ("load-failed").
	assert.deepEqual(
		nextEntryJumpStep({ ...base, triedLoadNonce: 2, error: "HTTP 500" }),
		{ kind: "load-failed" },
		"error after trying for this nonce settles as load-failed",
	);

	// Pages ran out (nextBefore === undefined) -> not-found regardless of triedLoadNonce.
	assert.deepEqual(nextEntryJumpStep({ ...base, nextBefore: undefined }), { kind: "not-found" });
	// Same nonce already tried and an error left over, but no more pages: the card is absent, not a failed load.
	assert.deepEqual(
		nextEntryJumpStep({ ...base, triedLoadNonce: 2, error: "HTTP 500", nextBefore: undefined }),
		{ kind: "not-found" },
		"an error with no pages left is not-found, not load-failed",
	);

	// Loading in flight or unloaded chat or already-settled nonce -> wait.
	assert.deepEqual(nextEntryJumpStep({ ...base, loadingOlder: true }), { kind: "wait" });
	assert.deepEqual(nextEntryJumpStep({ ...base, loaded: false }), { kind: "wait" });
	assert.deepEqual(nextEntryJumpStep({ ...base, settledNonce: 2, found: true }), { kind: "wait" });

	// Found -> focus.
	assert.deepEqual(nextEntryJumpStep({ ...base, found: true }), { kind: "focus" });

	// Lazy job card target in loaded timeline waits without paging or falsely reporting not-found.
	assert.deepEqual(nextEntryJumpStep({ ...base, nextBefore: undefined, pendingTarget: true }), {
		kind: "wait",
	});
	assert.deepEqual(
		nextEntryJumpStep({ ...base, nextBefore: undefined, pendingTargetFailed: true }),
		{ kind: "load-failed" },
	);
	// A found DOM node always beats pending/failed target flags.
	assert.deepEqual(
		nextEntryJumpStep({
			...base,
			nextBefore: undefined,
			found: true,
			pendingTarget: true,
			pendingTargetFailed: true,
		}),
		{ kind: "focus" },
	);

	// settleOpenEntry clears matching nonce and leaves newer nonces untouched.
	const entry = { slug: "pi", id: 12, fallbackId: 50, nonce: 2 };
	assert.equal(settleOpenEntry(entry, 2), undefined);
	assert.deepEqual(settleOpenEntry({ ...entry, nonce: 3 }, 2), { ...entry, nonce: 3 });
	assert.equal(settleOpenEntry(undefined, 2), undefined);
});

test("nextEntryJumpStep distinguishes a failed load from pages ran out, and useChatScroll wires separate callbacks that both settle", () => {
	const base = {
		nonce: 5,
		loaded: true,
		needsRefetch: false,
		settledNonce: undefined,
		triedLoadNonce: 5,
		found: false,
		loadingOlder: false,
		error: undefined as string | undefined,
		nextBefore: 40 as number | undefined,
	};
	const failedStep = nextEntryJumpStep({ ...base, error: "HTTP 500" });
	const notFoundStep = nextEntryJumpStep({ ...base, nextBefore: undefined });
	assert.deepEqual(failedStep, { kind: "load-failed" });
	assert.deepEqual(notFoundStep, { kind: "not-found" });
	assert.notDeepEqual(failedStep, notFoundStep);

	const root = path.resolve(import.meta.dirname, "../..");
	const scrollSrc = readFileSync(path.join(root, "web/src/useChatScroll.ts"), "utf8");
	const loadFailedBlock =
		/else if \(step\.kind === "load-failed"\) \{([\s\S]*?)\n\t\t\} else if \(step\.kind === "not-found"\)/.exec(
			scrollSrc,
		)?.[1];
	const notFoundBlock = /else if \(step\.kind === "not-found"\) \{([\s\S]*?)\n\t\t\}/.exec(
		scrollSrc,
	)?.[1];
	assert.ok(loadFailedBlock && notFoundBlock);
	assert.match(loadFailedBlock, /entryLoadFailed\.current\?\.\(\);/);
	assert.doesNotMatch(loadFailedBlock, /entryNotFound/);
	assert.match(loadFailedBlock, /entrySettled\.current\?\.\(openEntry\.nonce\);/);
	assert.match(notFoundBlock, /entryNotFound\.current\?\.\(\);/);
	assert.doesNotMatch(notFoundBlock, /entryLoadFailed/);
	assert.match(notFoundBlock, /entrySettled\.current\?\.\(openEntry\.nonce\);/);
});

test("nextEntryJumpStep waits while needsRefetch is true and nextBefore is undefined, then resumes once refetch completes", () => {
	const duringGapRefetch = {
		nonce: 7,
		loaded: true,
		needsRefetch: true,
		settledNonce: undefined,
		triedLoadNonce: undefined,
		found: false,
		loadingOlder: false,
		error: undefined,
		nextBefore: undefined,
	};
	assert.deepEqual(nextEntryJumpStep(duringGapRefetch), { kind: "wait" });

	// Once refetch completes (needsRefetch: false):
	// - card in the refetched page -> focus
	assert.deepEqual(nextEntryJumpStep({ ...duringGapRefetch, needsRefetch: false, found: true }), {
		kind: "focus",
	});
	// - older pages exist -> load-older
	assert.deepEqual(
		nextEntryJumpStep({ ...duringGapRefetch, needsRefetch: false, nextBefore: 25 }),
		{ kind: "load-older" },
	);
	// - no older pages and still not found -> not-found
	assert.deepEqual(nextEntryJumpStep({ ...duringGapRefetch, needsRefetch: false }), {
		kind: "not-found",
	});
});

test("ask-cancelled entries render as one quiet marker line per outcome under the turn they follow, without leaking question, model text, or ids", () => {
	assert.equal(askCancelledNotice("Scout", "stopped"), "Stopped asking Scout.");
	assert.equal(askCancelledNotice("Scout", "queued-withdrawn"), "Stopped asking Scout.");
	assert.equal(askCancelledNotice("Scout", "already-done"), "Scout had already answered.");
	assert.equal(
		askCancelledNotice("Scout", "shared-run"),
		"Scout kept working on another message, so its answer was not delivered.",
	);
	assert.equal(askCancelledNotice("Scout", "not-stopped"), "Scout could not be stopped.");
	assert.equal(
		askCancelledNotice("Scout", "unexpected-future-value"),
		"Scout could not be stopped.",
	);

	const botNames = new Map([["scout", "Scout"]]);
	const rawEntry = {
		id: 55 as EntryId,
		conversationId: 1 as never,
		byTaskId: 901 as never,
		kind: "pibot.ask-cancelled",
		data: {
			from: "scout",
			askRequest: "ask:4242",
			outcome: "shared-run",
			question: "HOSTILE_RAW_QUESTION",
			at: 5000,
		},
		model: [
			{
				role: "user" as const,
				content:
					'[cancelled ask to bot scout] the user stopped this request; the question was: "HOSTILE_RAW_QUESTION".',
				timestamp: 5000,
			},
		],
	};
	const dto = entryDto(rawEntry);
	assert.equal(dto?.kind, "ask-cancelled");
	const timeline = buildTimeline(
		[
			{ id: 1, kind: "user", text: "Check with scout" },
			{ id: 2, kind: "assistant", text: "Asked scout.", toolCalls: [] },
			dto,
			{ id: 56, kind: "user", text: "Next message" },
			{ id: 57, kind: "assistant", text: "Next answer", toolCalls: [] },
		],
		IDLE_LIVE,
		botNames,
	);
	const notices = timeline.filter(
		(item): item is Extract<TimelineItem, { type: "notice" }> => item.type === "notice",
	);
	assert.equal(notices.length, 1);
	assert.equal(
		notices[0]?.text,
		"Scout kept working on another message, so its answer was not delivered.",
	);
	assert.equal(timeline.map((item) => item.type).join(","), "turn,notice,turn");
	const serialized = JSON.stringify(timeline);
	assert.doesNotMatch(serialized, /HOSTILE_RAW_QUESTION|ask:4242|901|stopped this request/);
});

test("tool result durationMs flows to Call and stays absent for legacy or running calls", () => {
	const timeline = buildTimeline([
		user("Check files"),
		said("", [
			{ callId: "r1", name: "read", args: { path: "a.csv" } },
			{ callId: "r2", name: "read", args: { path: "b.csv" } },
		]),
		{ id: id(), kind: "tool", callId: "r1", name: "read", ok: true, text: "a", durationMs: 12 },
		{ id: id(), kind: "tool", callId: "r2", name: "read", ok: true, text: "b" },
		said("Done"),
	]);
	const turn = timeline[0] as Turn;
	assert.equal(turn.steps[0]?.title, "Looked at 2 files");
	assert.equal(turn.steps[0]?.calls[0]?.durationMs, 12);
	assert.equal(turn.steps[0]?.calls[1]?.durationMs, undefined);
});

test("browser tool actions render plain-language step titles (open, handoff, fill_login, upload, screenshot, close)", () => {
	const one = (args: Record<string, unknown>, ok = true) => {
		const timeline = buildTimeline([
			user("Run browser step"),
			said("", [{ callId: "b1", name: "browser", args }]),
			result("b1", "browser", ok ? "ok" : "err", ok),
			said("Done"),
		]);
		return (timeline[0] as Turn).steps[0]?.title;
	};
	assert.equal(
		one({ action: "open", url: "https://shop.example.com/login" }),
		"Opened shop.example.com",
	);
	assert.equal(
		one({ action: "handoff", reason: "2fa", message: "Enter code" }),
		"Continued from Browser",
	);
	assert.equal(
		one({ action: "handoff", reason: "2fa", message: "Enter code" }, false),
		"Cancelled Browser step",
	);
	assert.equal(one({ action: "fill_login", item: "auto" }), "Signed in with saved login");
	assert.equal(one({ action: "upload", ref: "@e1", gen: 1, path: "a.pdf" }), "Uploaded a file");
	assert.equal(one({ action: "screenshot" }), "Took a screenshot");
	assert.equal(one({ action: "close" }), "Closed browser");
});
