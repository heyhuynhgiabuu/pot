// UI tests for `generate_image`: inline timeline rendering with and without `turn.answer`,
// RoleRow label + Vietnamese translation, and BotPage exclusion in group chat.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { buildTimeline, type Turn } from "../../web/src/turns.ts";

const fixture = `
import { createElement as e } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { TurnView } from "./web/src/Timeline.tsx";
import { About } from "./web/src/BotPage.tsx";
import { RoleRow } from "./web/src/RoleRow.tsx";
import { setLocaleForTest } from "./web/src/i18n.ts";
import { VI_MESSAGES } from "./web/src/i18n-vi.ts";

const noop = () => {};
const bot = { slug: "pi", name: "Pi", role: "Assistant", busy: false, failed: false, lastActivityAt: 0, preview: "", hosts: [], sandboxed: true, tools: ["read", "generate_image"] };

export function renderTurn(turn) {
	return render(e(TurnView, { turn, latest: true, expanded: false, onToggle: noop, slug: "pi" }));
}

export function renderRole(loc) {
	setLocaleForTest(loc, loc === "vi" ? VI_MESSAGES : undefined);
	try {
		return render(e(RoleRow, { bot, name: "Pi", tools: bot.tools, onChanged: noop, onUnauthorized: noop }));
	} finally {
		setLocaleForTest("en");
	}
}

export function renderAbout(inGroupChat) {
	return render(e(About, { bot, name: "Pi", onChanged: noop, onUnauthorized: noop, inGroupChat }));
}
`;

let dir: string;
let ui: {
	renderTurn: (turn: Turn) => string;
	renderRole: (loc: "en" | "vi") => string;
	renderAbout: (inGroupChat: boolean) => string;
};

before(async () => {
	dir = mkdtempSync(path.join(os.tmpdir(), "pibot-image-gen-ui-"));
	const outfile = path.join(dir, "bundle.cjs");
	await build({
		stdin: { contents: fixture, resolveDir: process.cwd(), loader: "tsx" },
		bundle: true,
		platform: "node",
		format: "cjs",
		outfile,
		logLevel: "silent",
	});
	ui = createRequire(import.meta.url)(outfile);
});

after(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("buildTimeline collects generatedImages onto the turn with and without a text answer", () => {
	const image = {
		path: "generated/20261222-100000-ab12-1.png",
		name: "20261222-100000-ab12-1.png",
		size: 128,
	};
	const withoutAnswer = buildTimeline([
		{ id: 1, kind: "user", text: "draw a cat" },
		{
			id: 2,
			kind: "assistant",
			text: "",
			toolCalls: [{ callId: "c1", name: "generate_image", args: '{"prompt":"cat"}' }],
		},
		{
			id: 3,
			kind: "tool",
			callId: "c1",
			name: "generate_image",
			ok: true,
			text: "Generated 1 image",
			images: [image],
		},
	]);
	const turnA = withoutAnswer[0] as Turn;
	assert.equal(turnA.type, "turn");
	assert.equal(turnA.answer, undefined);
	assert.deepEqual(turnA.generatedImages, [image]);
	assert.equal(turnA.summary, "Created an image");

	const withAnswer = buildTimeline([
		{ id: 10, kind: "user", text: "draw two" },
		{
			id: 11,
			kind: "assistant",
			text: "",
			toolCalls: [{ callId: "c2", name: "generate_image", args: '{"prompt":"dogs"}' }],
		},
		{
			id: 12,
			kind: "tool",
			callId: "c2",
			name: "generate_image",
			ok: true,
			text: "Generated 2 images",
			images: [
				image,
				{
					path: "generated/20261222-100000-ab12-2.png",
					name: "20261222-100000-ab12-2.png",
					size: 256,
				},
			],
		},
		{ id: 13, kind: "assistant", text: "Here you go.", toolCalls: [] },
	]);
	const turnB = withAnswer[0] as Turn;
	assert.equal(turnB.answer?.text, "Here you go.");
	assert.equal(turnB.generatedImages?.length, 2);
	assert.equal(turnB.summary, "Created 2 images");
});

test("TurnView renders generated images inline even without turn.answer, outside folded steps", () => {
	const image = {
		path: "generated/20261222-100000-ab12-1.png",
		name: "20261222-100000-ab12-1.png",
		size: 128,
	};
	const items = buildTimeline([
		{ id: 1, kind: "user", text: "draw a cat" },
		{
			id: 2,
			kind: "assistant",
			text: "",
			toolCalls: [{ callId: "c1", name: "generate_image", args: '{"prompt":"cat"}' }],
		},
		{
			id: 3,
			kind: "tool",
			callId: "c1",
			name: "generate_image",
			ok: true,
			text: "Generated 1 image",
			images: [image],
		},
	]);
	const html = ui.renderTurn(items[0] as Turn);
	assert.match(html, /class="generated-media"/);
	assert.match(
		html,
		/\/api\/bots\/pi\/library\/file\?path=generated%2F20261222-100000-ab12-1\.png/,
	);
	assert.match(html, /Created an image/);
});

test("RoleRow renders localized label for generate_image and About hides it in group chat", () => {
	assert.match(ui.renderRole("en"), /create images/);
	assert.match(ui.renderRole("vi"), /tạo hình ảnh/);
	assert.match(ui.renderAbout(false), /create images/);
	assert.doesNotMatch(ui.renderAbout(true), /create images/);
});
