// Tool approval wording and safe projection through the shared chat and Needs you DTO (PR2).
import assert from "node:assert/strict";
import test from "node:test";
import { botBySlug } from "../../src/core/bots.ts";
import { argsHash } from "../../src/core/connector-grants.ts";
import { argsPreview } from "../../src/core/connectors.ts";
import { appApproval } from "../../src/web/app-approval.ts";
import { withServer } from "./helpers.ts";

const notion = "app-notion";
const create = "notion-create-pages";
const todoist = "app-todoist";
const clippedTasks = { tasks: [{ content: "x".repeat(400) }, { content: "y" }] };

test("Todoist update does not imply one target when the stored task list is clipped or missing", () => {
	for (const preview of [
		argsPreview(clippedTasks),
		argsPreview({ ...clippedTasks, content: "Not a confirmed task name" }),
		argsPreview({ content: "Not a confirmed task name" }),
		argsPreview({ tasks: [] }),
		argsPreview({ tasks: "not a list" }),
		"old stored task preview",
	]) {
		assert.deepEqual(appApproval(todoist, "update-tasks", preview), {
			appApproval: { action: "update tasks in Todoist" },
			pathPreview: "",
		});
	}
	assert.deepEqual(
		appApproval(
			todoist,
			"update-tasks",
			argsPreview({ tasks: [{ id: "task-one", content: "Review the plan" }] }),
		),
		{
			appApproval: {
				action: "update a task in Todoist",
				summary: "New task name: “Review the plan”.",
			},
			pathPreview: "",
		},
	);
	assert.deepEqual(
		appApproval(
			todoist,
			"update-tasks",
			argsPreview({ tasks: [{ id: "task-one" }, { id: "task-two" }], content: "Not a target" }),
		).appApproval,
		{ action: "update 2 tasks in Todoist" },
	);
});

test("mapped batch actions count their own complete target list, not another argument", () => {
	for (const [server, tool, field, item, one, plural, unspecified] of [
		[notion, create, "pages", {}, "create a page", "create 2 pages", "create pages"],
		[
			notion,
			"notion-move-pages",
			"page_or_database_ids",
			"page-ref",
			"move a page or database",
			"move 2 pages or databases",
			"move pages or databases",
		],
		[
			todoist,
			"add-tasks",
			"tasks",
			{ content: "Plan" },
			"create a task",
			"create 2 tasks",
			"create tasks",
		],
		[
			todoist,
			"complete-tasks",
			"ids",
			"task-ref",
			"complete a task",
			"complete 2 tasks",
			"complete tasks",
		],
		[todoist, "move-tasks", "taskIds", "task-ref", "move a task", "move 2 tasks", "move tasks"],
		[todoist, "delete-tasks", "ids", "task-ref", "delete a task", "delete 2 tasks", "delete tasks"],
	] as const) {
		const app = server === notion ? "Notion" : "Todoist";
		const action = (args: unknown) =>
			appApproval(server, tool, argsPreview(args)).appApproval.action;
		assert.equal(action({ [field]: [item] }), `${one} in ${app}`);
		assert.equal(action({ [field]: [item, item] }), `${plural} in ${app}`);
		assert.equal(action({ [field]: [] }), `${unspecified} in ${app}`);
		assert.equal(action({ [field]: ["x".repeat(400), item] }), `${unspecified} in ${app}`);
		assert.equal(action({ unrelated: [item] }), `${unspecified} in ${app}`);
	}
});

test("Notion create describes only known scope and safely projects a title from the existing preview", () => {
	const args = {
		pages: [{ properties: { title: "Example" }, content: "Safe body" }],
		parent: { teamspace_id: "1a44be12-0953-4631-b498-9e5817518db8" },
	};
	const projected = appApproval(notion, create, argsPreview(args));
	assert.deepEqual(projected.appApproval, {
		action: "create a page in Notion",
		summary: "Page title: “Example”. Destination: a Notion teamspace.",
	});
	assert.equal(projected.pathPreview, "", "page content and parent ID stay in the stored preview");
	assert.deepEqual(appApproval(notion, create, argsPreview({ pages: args.pages })).appApproval, {
		action: "create a page in Notion",
		summary: "Page title: “Example”.",
	});
	assert.equal(
		appApproval(notion, create, argsPreview({ pages: [{}, {}] })).appApproval.action,
		"create 2 pages in Notion",
	);
	assert.equal(
		appApproval(notion, create, argsPreview({ pages: [{}, {}], creation_mode: "draft" }))
			.appApproval.summary,
		"Destination: a private draft.",
	);
});

test("unsafe or unavailable details are omitted without treating custom tool names as actions", () => {
	const args = {
		pages: [{ properties: { title: "Example" }, content: "safe" }],
		metadata: { password: "simulated-only" },
	};
	assert.deepEqual(appApproval(notion, create, argsPreview(args)), {
		appApproval: { action: "create a page in Notion", summary: "Page title: “Example”." },
		pathPreview: "",
	});
	const tokenTitle = argsPreview({
		pages: [{ properties: { title: "ghp_0123456789abcdefghijklmnopqrstuvwxyz" } }],
	});
	assert.deepEqual(appApproval(notion, create, tokenTitle), {
		appApproval: { action: "create a page in Notion" },
		pathPreview: "",
	});
	assert.deepEqual(
		appApproval(
			notion,
			create,
			argsPreview({
				pages: [{ properties: { title: "Example" }, content: "x".repeat(400) }, {}],
				title: "Not a confirmed page title",
				parent: { page_id: "1a44be12-0953-4631-b498-9e5817518db8" },
			}),
		),
		{
			appApproval: {
				action: "create pages in Notion",
				summary: "Destination: inside another Notion page.",
			},
			pathPreview: "",
		},
	);
	assert.deepEqual(
		appApproval(
			notion,
			create,
			argsPreview({ pages: [{}], parent: { page_id: "x".repeat(400) }, creation_mode: "draft" }),
		).appApproval,
		{ action: "create pages in Notion" },
	);
	assert.deepEqual(appApproval(notion, create, "[redacted: arguments look like a password]"), {
		appApproval: { action: "create pages in Notion" },
		pathPreview: "[redacted: arguments look like a password]",
	});
	assert.deepEqual(appApproval("docs", "delete_every_page", "legacy preview"), {
		appApproval: { action: "use a connected app" },
		pathPreview: "",
	});
	assert.deepEqual(appApproval(notion, "delete_every_page", "{}").appApproval, {
		action: "use Notion",
	});
});

test("stored tool approvals share the same projection on chat and Needs you, with no stored presentation required", async () => {
	await withServer(
		async (h) => {
			const bot = await botBySlug(h.bot.harness, "pi");
			assert.ok(bot);
			const pages = [{ properties: { title: "Example" } }];
			const stored = [
				{
					tool: create,
					argsText: argsPreview({
						pages: [{ ...pages[0], content: "sample body" }],
						parent: { page_id: "1a44be12-0953-4631-b498-9e5817518db8" },
					}),
				},
				{ tool: create, argsText: "legacy preview" },
				{ tool: "unknown_delete_page", argsText: "{}" },
				{ server: todoist, tool: "update-tasks", argsText: argsPreview(clippedTasks) },
			];
			for (const [index, request] of stored.entries()) {
				const raised = await h.bot.approvals.raiseTool({
					bot,
					conversationId: bot.conversationId,
					task: index + 1,
					callId: `test-${index}`,
					server: notion,
					argsHash: argsHash(request.argsText),
					...request,
				});
				assert.equal(raised.kind, "raised");
				if (raised.kind === "raised") assert.equal(raised.approval.pathPreview, request.argsText);
			}
			const transcript = await h.get("/api/bots/pi/messages");
			assert.equal(transcript.status, 200);
			const inbox = await h.get("/api/needs-you");
			assert.equal(inbox.status, 200);
			const chatCards = transcript.json.entries
				.filter((entry: { kind: string }) => entry.kind === "approval")
				.map((entry: { approval: unknown }) => entry.approval);
			const inboxCards = inbox.json.items.map((item: { approval: unknown }) => item.approval);
			assert.deepEqual(chatCards, inboxCards);
			assert.deepEqual(
				inboxCards.map((card: { appApproval: unknown }) => card.appApproval),
				[
					{
						action: "create a page in Notion",
						summary: "Page title: “Example”. Destination: inside another Notion page.",
					},
					{ action: "create pages in Notion" },
					{ action: "use Notion" },
					{ action: "update tasks in Todoist" },
				],
			);
			assert.doesNotMatch(inbox.text, /sample body|1a44be12|legacy preview|x{50}/);
			assert.doesNotMatch(transcript.text, /sample body|1a44be12|legacy preview|x{50}/);
			const history = await h.get("/api/bots/pi/approvals");
			assert.equal(history.status, 200);
			assert.equal(
				history.json.approvals.find((card: { pathPreview: string }) =>
					card.pathPreview.includes("sample body"),
				)?.pathPreview,
				stored[0]?.argsText,
			);
		},
		{ now: () => Date.UTC(2026, 10, 25) },
	);
});
