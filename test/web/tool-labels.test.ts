// Unit tests for plain-English tool-name formatting (`web/src/tool-labels.ts`).
import assert from "node:assert/strict";
import test from "node:test";
import { humanizeToolName, shownToolName } from "../../web/src/tool-labels.ts";

test("humanizeToolName turns current and future app tool identifiers into plain English", () => {
	// Google Sheets
	assert.equal(humanizeToolName("get_values"), "Get values");
	assert.equal(humanizeToolName("get_spreadsheet"), "Get spreadsheet");
	assert.equal(humanizeToolName("batch_update_values"), "Batch update values");

	// Gmail & Google Calendar
	assert.equal(humanizeToolName("search_threads"), "Search threads");
	assert.equal(humanizeToolName("create_draft"), "Create draft");
	assert.equal(humanizeToolName("list_events"), "List events");
	assert.equal(humanizeToolName("respond_to_event"), "Respond to event");

	// Google Drive (jargon nouns -> everyday words)
	assert.equal(humanizeToolName("get_file_metadata"), "Get file details");
	assert.equal(humanizeToolName("get_shared_drive_metadata"), "Get shared drive details");
	assert.equal(humanizeToolName("read_file_content"), "Read file content");

	// Todoist (kebab-case)
	assert.equal(humanizeToolName("find-tasks"), "Find tasks");
	assert.equal(humanizeToolName("add-tasks"), "Add tasks");

	// Notion (strips redundant app prefix when >= 2 tokens remain)
	assert.equal(humanizeToolName("notion-get-users", "app-notion"), "Get users");
	assert.equal(humanizeToolName("notion-get-self", "notion"), "Get your account");
	assert.equal(humanizeToolName("notion-query-data-sources", "app-notion"), "Search data sources");
	assert.equal(
		humanizeToolName("notion-get-file-download-urls", "app-notion"),
		"Get file download links",
	);
	// Never strips app prefix when fewer than 2 tokens would remain.
	assert.equal(humanizeToolName("notion-search", "notion"), "Notion search");

	// Future arbitrary apps: camelCase, jargon verbs, acronyms
	assert.equal(humanizeToolName("fetchOrderById"), "Get order by ID");
	assert.equal(humanizeToolName("get_invoice_pdf"), "Get invoice PDF");
	assert.equal(humanizeToolName("create_pr"), "Create pull request");
	assert.equal(humanizeToolName("upsert_config"), "Save settings");
	assert.equal(humanizeToolName("patch_repo"), "Update repository");
	assert.equal(humanizeToolName("exec_api_csv_export"), "Run API CSV export");
});

test("shownToolName keeps server-authored human prose titles and humanizes blank or raw code-identifier titles", () => {
	assert.equal(shownToolName({ name: "read_doc", title: "Read a document" }), "Read a document");
	assert.equal(shownToolName({ name: "read_doc", title: "   " }), "Read document");
	assert.equal(shownToolName({ name: "read_doc" }), "Read document");
	assert.equal(shownToolName({ name: "get_values", title: "get_values" }), "Get values");
	assert.equal(
		shownToolName({ name: "getSpreadsheet", title: "getSpreadsheet" }),
		"Get spreadsheet",
	);
	assert.equal(
		shownToolName({ name: "notion-get-users", title: "notion-get-users" }, "app-notion"),
		"Get users",
	);
});
