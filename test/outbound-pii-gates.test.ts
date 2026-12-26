// Integration tests for PR 1b: outbound PII/money gating on connectors (read/allow/review/write + poll + SQLite
// restart) and browser `act(type)` sensitive-input gating + expanded `MUTATING_LABEL_RE`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { setBotConnectors } from "../src/core/bots.ts";
import { isMutatingBrowserAction } from "../src/core/browser.ts";
import type { CdpAxNode } from "../src/core/browser-ax.ts";
import type {
	BrowserElementMeta,
	BrowserEngine,
	BrowserPageSnapshot,
	BrowserTabInfo,
} from "../src/core/browser-cdp.ts";
import { ConnectorPollApprovalError } from "../src/core/connectors.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { addPermissionRule, setPermissions } from "../src/core/permissions-store.ts";
import { USER_ENTRY_KIND } from "../src/core/user-input.ts";
import { approvalDto } from "../src/web/approvals-api.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, openFauxBot } from "./helpers/faux-bot.ts";
import { until } from "./web/helpers.ts";

const ctx = BACKGROUND_CONTEXT;

function tempDir(prefix: string) {
	return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCodemodeCall(tool: string, args: unknown) {
	return fauxAssistantMessage(
		[
			fauxToolCall("codemode", {
				code: `return await tools.mcp__notes__${tool}(${JSON.stringify(args)})`,
			}),
		],
		{ stopReason: "toolUse" },
	);
}

test("connectors gate outbound PII and money transfers across allow/review/read + poll, preserve safe fields, and survive restart", async () => {
	const server = await startFakeMcpServer();
	const dir = tempDir("outbound-pii-connectors-");
	const t = 1_800_000_000_000;
	let bot = await openFauxBot(dir, {
		now: () => t,
		connectors: { servers: [{ name: "notes", url: server.url }] },
	});
	try {
		await setBotConnectors(bot, "pi", [
			{
				server: "notes",
				tools: { lookup: "read", append_note: "review", send_mail: "allow" },
			},
		]);
		await setPermissions(bot.harness, { mode: "auto", allowRules: [], askRules: [] });
		await addPermissionRule(bot.harness, "allow", "Allow routine scheduling notes", t);

		// 1. `review` mode with home address + phone bypasses judge (0 judge calls) and raises card with outbound-pii reason.
		let judgeCalls = 0;
		const reviewArgs = { key: "delivery", text: "123/4A đường Lê Lợi, P. Bến Nghé, Q.1" };
		const reviewStep: FauxResponseStep = (context) => {
			if (JSON.stringify(context).includes("Match the action against the owner's rules")) {
				judgeCalls += 1;
				return fauxAssistantMessage(JSON.stringify({ ask: null, allow: null }));
			}
			if (context.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("waited");
			return makeCodemodeCall("append_note", reviewArgs);
		};
		bot.faux.setResponses([reviewStep, reviewStep, reviewStep]);
		await bot.root.submit({ type: "input", content: "save delivery" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);

		assert.equal(judgeCalls, 0, "outbound PII on review must bypass judge");
		assert.equal(server.calls.length, 0);
		let cards = await bot.approvals.list(bot.root.id);
		assert.deepEqual(cards[0].reason, { kind: "outbound-pii", detail: "a street address" });
		assert.ok(cards[0].pathPreview.includes("delivery"), "safe key should remain visible");
		assert.ok(
			!cards[0].pathPreview.includes("Lê Lợi"),
			"raw address must not persist in ApprovalDoc",
		);

		const dto = approvalDto(cards[0]);
		assert.deepEqual(dto.reason, { kind: "outbound-pii", detail: "a street address" });
		assert.ok(!dto.pathPreview.includes("Lê Lợi"));

		// 2. Restart over same SQLite file preserves `reason` and redacted `pathPreview`.
		await bot.close();
		bot = await openFauxBot(dir, {
			now: () => t + 1_000,
			connectors: { servers: [{ name: "notes", url: server.url }] },
		});
		cards = await bot.approvals.list(bot.root.id);
		assert.equal(cards.length, 1);
		assert.deepEqual(cards[0].reason, { kind: "outbound-pii", detail: "a street address" });
		assert.ok(!cards[0].pathPreview.includes("Lê Lợi"));

		// 3. One-shot Allow permits exact retry once.
		bot.faux.setResponses([
			makeCodemodeCall("append_note", reviewArgs),
			fauxAssistantMessage("ok"),
		]);
		await bot.approvals.decide("pi", bot.root.id, cards[0].id, "allow");
		await until(async () => server.calls.length === 1);
		assert.equal(server.calls.length, 1);

		// 4. `allow` mode with money transfer raises card with outbound-money reason and keeps `to`/`subject`.
		const beforeMoney = (await bot.approvals.list(bot.root.id)).length;
		const moneyArgs = {
			to: "bob@example.com",
			subject: "Rent",
			body: "Please transfer $1200 today",
		};
		bot.faux.setResponses([
			makeCodemodeCall("send_mail", moneyArgs),
			fauxAssistantMessage("waited"),
		]);
		await bot.root.submit({ type: "input", content: "email bob" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === beforeMoney + 1);
		assert.equal(server.calls.length, 1);
		const moneyCard = (await bot.approvals.list(bot.root.id)).find((c) => c.method === "send_mail");
		assert.ok(moneyCard);
		assert.deepEqual(moneyCard.reason, {
			kind: "outbound-money",
			detail: "a payment or money transfer",
		});
		assert.ok(moneyCard.pathPreview.includes("bob@example.com"));
		assert.ok(!moneyCard.pathPreview.includes("$1200"));

		// 5. `callReadTool` (`poll` trigger) rejects outbound PII args.
		await assert.rejects(
			() => bot.connectors.callReadTool("pi", "notes", "lookup", { key: "0901234567" }),
			ConnectorPollApprovalError,
		);
	} finally {
		await bot.close();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTypeMockEngine(): {
	engine: BrowserEngine;
	typed: { backendDOMNodeId: number; text: string }[];
} {
	const typed: { backendDOMNodeId: number; text: string }[] = [];
	const url = "https://shop.example.com/checkout?token=sk-proj_1234567890abcdef1234567890";
	const nodes: CdpAxNode[] = [
		{ nodeId: "root", role: { value: "RootWebArea" }, childIds: ["search", "pwd", "addr"] },
		{
			nodeId: "search",
			role: { value: "textbox" },
			name: { value: "Search" },
			backendDOMNodeId: 1,
		},
		{ nodeId: "pwd", role: { value: "textbox" }, name: { value: "Password" }, backendDOMNodeId: 2 },
		{
			nodeId: "addr",
			role: { value: "textbox" },
			name: { value: "Shipping address" },
			backendDOMNodeId: 3,
		},
	];
	const metas: Record<number, BrowserElementMeta> = {
		1: {
			tag: "input",
			type: "text",
			isSubmit: false,
			inForm: false,
			isSearch: true,
			label: "Search",
		},
		2: {
			tag: "input",
			type: "password",
			isSubmit: false,
			inForm: true,
			isSearch: false,
			label: "Password",
		},
		3: {
			tag: "input",
			type: "text",
			isSubmit: false,
			inForm: true,
			isSearch: false,
			label: "Shipping address",
		},
	};
	const tabs: BrowserTabInfo[] = [{ tabId: "tab-1", url, title: "Checkout", active: true }];
	const snap = (): BrowserPageSnapshot => ({
		tabId: "tab-1",
		url,
		title: "Checkout",
		gen: 1,
		nodes,
		tabs,
	});
	const engine: BrowserEngine = {
		open: async () => snap(),
		activePage: async () => ({ tabId: "tab-1", url, title: "Checkout", gen: 1 }),
		snapshot: async () => snap(),
		screenshot: async () => ({
			tabId: "tab-1",
			data: Buffer.from("fake").toString("base64"),
			mimeType: "image/jpeg",
			url,
			title: "Checkout",
		}),
		tabs: async () => ({ tabs, activeTabId: "tab-1" }),
		setViewport: async () => ({
			preset: "desktop",
			width: 1280,
			height: 800,
		}),
		resizeViewport: async () => ({ width: 1280, height: 800, dpr: 1 }),
		inspectElement: async (_botKey, id) => {
			const meta = metas[id];
			if (!meta) throw new Error(`unknown node ${id}`);
			return meta;
		},
		act: async (_botKey, command) => {
			if (command.kind === "type") {
				typed.push({ backendDOMNodeId: command.backendDOMNodeId, text: command.text });
			}
			return { ...snap(), summary: `Executed ${command.kind}` };
		},
		fillLogin: async () => ({
			...snap(),
			filledUsername: false,
			filledPassword: false,
			submitted: false,
		}),
		upload: async () => ({ ...snap(), fileName: "f.txt" }),
		status: async () => ({
			active: true,
			url,
			title: "Checkout",
			viewport: "desktop",
			width: 1280,
			height: 800,
			control: false,
			fillingLogin: false,
			tabCount: 1,
			frameSeq: 0,
			tabs,
		}),
		setControl: () => false,
		dispatchHumanInput: async () => {},
		latestFrame: () => undefined,
		subscribeFrames: () => () => {},
		inspectPoint: async () => null,
		navigateControl: async () => {},
		closeBot: async () => {},
		clearBotData: async () => false,
		forgetWebsites: async () => {},
		activeBots: () => 1,
		close: async () => {},
	};
	return { engine, typed };
}

test("browser act(type) allows normal typing, refuses password fields, and gates PII typing with hashed grantKey and stripped URL query", async () => {
	const { engine, typed } = makeTypeMockEngine();
	const dir = tempDir("browser-type-guard-");
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const models = createBotModels(fileCredentialStore(`${dir}/nonexistent-auth.json`), {
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir: dir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		sandbox: false,
		web: {
			resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
		},
		browser: {
			engine,
		},
	});
	try {
		const checkoutUrl = "https://shop.example.com/checkout";
		const secretAddr = "742 Evergreen St, Apt 4B";

		// Open clean user-provided URL (mock snap simulates post-load sensitive query params on the active page) and type ordinary search query -> 0 cards.
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("browser", { action: "open", url: checkoutUrl })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall("browser", {
						action: "act",
						kind: "type",
						ref: "@e1",
						gen: 1,
						text: "winter jacket",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("searched"),
		]);
		await bot.approvals.submitUserMessage(bot.root, {
			type: "input",
			content: `Open ${checkoutUrl}`,
			requestId: "pr1b-open-1",
			entry: {
				kind: USER_ENTRY_KIND,
				data: { text: `Open ${checkoutUrl}`, at: bot.now(), zone: "UTC" },
			},
		});
		await until(async () => typed.length === 1);
		assert.equal(typed[0].text, "winter jacket");
		assert.equal((await bot.approvals.list(bot.root.id)).length, 0);

		// Typing into a password field (`@e2`) is refused outright without raising an Allow card.
		let pwdToolReply = "";
		const pwdStep: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") {
				pwdToolReply = JSON.stringify(last.content);
				return fauxAssistantMessage("ok");
			}
			return fauxAssistantMessage(
				[
					fauxToolCall("browser", {
						action: "act",
						kind: "type",
						ref: "@e2",
						gen: 1,
						text: "myPass123",
					}),
				],
				{ stopReason: "toolUse" },
			);
		};
		faux.setResponses([pwdStep, pwdStep]);
		await bot.root.submit({ type: "input", content: "type password" }, ctx);
		await until(async () => pwdToolReply.length > 0);
		assert.match(pwdToolReply, /never type passwords directly/i);
		assert.equal(typed.length, 1);
		assert.equal((await bot.approvals.list(bot.root.id)).length, 0);

		// Typing PII (street address) into `@e3` raises a `web` card with `browser-sensitive-input`, no raw PII, and stripped sensitive URL query.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("browser", {
						action: "act",
						kind: "type",
						ref: "@e3",
						gen: 1,
						text: secretAddr,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("waited"),
		]);
		await bot.root.submit({ type: "input", content: "fill address" }, ctx);
		await until(async () => (await bot.approvals.list(bot.root.id)).length === 1);
		assert.equal(typed.length, 1, "PII typing must not run before approval");

		const card = (await bot.approvals.list(bot.root.id))[0];
		assert.equal(card.kind, "web");
		assert.equal(card.method, "ACT");
		assert.deepEqual(card.reason, { kind: "browser-sensitive-input", detail: "a street address" });
		assert.ok(!card.pathPreview.includes(secretAddr), "raw address must not appear in pathPreview");
		assert.ok(!card.pathPreview.includes("sk-proj_"), "sensitive URL query must be stripped");
		assert.ok(card.pathPreview.includes("https://shop.example.com/checkout"));

		// Approving once allows the exact retry once.
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("browser", {
						action: "act",
						kind: "type",
						ref: "@e3",
						gen: 1,
						text: secretAddr,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("filled"),
		]);
		await bot.approvals.decide("pi", bot.root.id, card.id, "allow");
		await until(async () => typed.length === 2);
		assert.equal(typed[1].text, secretAddr);
	} finally {
		await bot.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("MUTATING_LABEL_RE catches expanded EN/VI irreversible actions while leaving benign navigation ungated", () => {
	const mustGate = [
		"Wire funds",
		"Refund customer",
		"Cancel order",
		"Cancel subscription",
		"Close account",
		"Delete account",
		"Grant access",
		"Revoke token",
		"Invite member",
		"Share publicly",
		"Export CSV",
		"Reset password",
		"Change password",
		"Disable 2FA",
		"Authorize app",
		"Place bid",
		"Donate now",
		"Chuyển tiền",
		"Hoàn tiền",
		"Hủy đơn",
		"Hủy gói",
		"Xóa tài khoản",
		"Cấp quyền",
		"Thu hồi",
		"Chia sẻ",
		"Đổi mật khẩu",
		"Tắt 2FA",
	];
	for (const label of mustGate) {
		const res = isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://app.example.com",
			refLabel: label,
		});
		assert.equal(res.mutating, true, `expected mutating=true for "${label}"`);
	}

	const mustNotGate = [
		"Next",
		"Previous",
		"Continue reading",
		"Load more",
		"Apply filter",
		"OK",
		"Done",
		"Search",
		"View details",
		"Tiếp",
		"Tiếp theo",
		"Xem thêm",
	];
	for (const label of mustNotGate) {
		const res = isMutatingBrowserAction({
			kind: "click",
			pageUrl: "https://app.example.com",
			refLabel: label,
		});
		assert.equal(res.mutating, false, `expected mutating=false for "${label}"`);
	}
});
