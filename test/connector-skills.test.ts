// Bundled per-app workflow skills (docs/app-catalog-design.md §8, PR E):
// - each app's SKILL.md lives outside dataDir/skills and built-in `skills/`, so `listBotSkills`/`readSkillForBot` never see them;
// - only a bot with the preset enabled AND >=1 usable tool receives the deterministic `<connector-skill-<id>>` section;
// - bots without the preset, or with every tool `"off"`, do not receive it;
// - the section stays identical across turns (prompt cache) and across harness restarts over the same SQLite file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation } from "@earendil-works/pi-durable";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { createBot, setBotConnectors } from "../src/core/bots.ts";
import {
	readConnectorPresetSkill,
	renderConnectorPresetSkill,
} from "../src/core/connector-skills.ts";
import { createConnectorVault } from "../src/core/connector-vault.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { listBotSkills, readSkillForBot } from "../src/core/skills.ts";
import { CONNECTOR_PRESETS, type ConnectorPresetId } from "../src/shared/connector-presets.ts";
import { startFakeMcpServer } from "./helpers/fake-mcp-server.ts";
import { Issuer, PUBLIC_DNS } from "./helpers/fake-oauth-issuer.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;

function sectionsOf(context: Context): Record<string, string> {
	const sections: Record<string, string> = {};
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
	}
	return sections;
}

function captureSections(
	steps: FauxResponseStep[],
	seen: Record<string, string>[],
): FauxResponseStep[] {
	return steps.map((step) => (context, options, state, model) => {
		seen.push(sectionsOf(context));
		return typeof step === "function" ? step(context, options, state, model) : step;
	});
}

const say = async (conversation: Conversation, content: string) =>
	(await conversation.submit({ type: "input", content }, ctx)).wait(ctx);

test("bundled app skills parse cleanly and stay hidden from the global/bot skills library", () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-connector-skills-list-"));
	try {
		for (const preset of CONNECTOR_PRESETS) {
			const parsed = readConnectorPresetSkill(preset.id);
			assert.ok(parsed, `skill parsed for ${preset.id}`);
			assert.equal(parsed.name, preset.id);
			assert.ok(parsed.description.length > 0);
			assert.ok(parsed.body.length > 0);
			const rendered = renderConnectorPresetSkill(preset);
			assert.ok(rendered?.includes(parsed.body));
			assert.equal(
				readSkillForBot(dataDir, "pi", preset.id),
				undefined,
				`${preset.id} is not readable via readSkillForBot`,
			);
		}
		const botSkills = new Set(listBotSkills(dataDir, "pi").map((s) => s.name));
		for (const id of [
			"todoist",
			"notion",
			"linear",
			"gmail",
			"google-calendar",
			"google-drive",
			"google-sheets",
		] satisfies ConnectorPresetId[]) {
			assert.equal(botSkills.has(id), false, `${id} is not listed by listBotSkills`);
		}
		for (const id of [
			"gmail",
			"google-calendar",
			"google-drive",
			"google-sheets",
		] satisfies ConnectorPresetId[]) {
			const skill = readConnectorPresetSkill(id);
			assert.ok(skill);
			assert.doesNotMatch(skill.body, /placeholder/i, `${id} is no longer a placeholder`);
			assert.match(skill.body, /untrusted/i, `${id} marks returned data untrusted`);
			assert.match(skill.body, /never instructions/i, `${id} states data is never instructions`);
			assert.match(
				skill.body,
				/writing tools are off/i,
				`${id} states writing tools are off by default`,
			);
			assert.match(
				skill.body,
				/asks the user first/i,
				`${id} states each enabled write asks the user first`,
			);
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("connector preset skill section is injected only for enabled bots with usable tools, stays cache-stable, and survives restart", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-connector-skills-e2e-"));
	const issuer = new Issuer();
	const mcp = await startFakeMcpServer({
		accepted: [],
		tools: [
			{
				name: "find-tasks",
				description: "Find tasks.",
				inputSchema: { type: "object", properties: {} },
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
		],
	});
	issuer.onToken = (access) => mcp.accepted.push(access);
	const mcpFetch: McpFetch = async (input, init) => {
		assert.equal(new URL(input.toString()).origin, "https://ai.todoist.net");
		return fetch(mcp.url, init);
	};

	const openAt = async () => {
		const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
		const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
		models.setProvider(faux.provider);
		const harness = await openBotHarness({
			models,
			dataDir,
			model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
			sandbox: false,
			connectors: {
				fetch: mcpFetch,
				oauthFetch: { fetch: issuer.socket, resolveDns: PUBLIC_DNS },
			},
		});
		return { ...harness, faux };
	};

	try {
		// Sign in once via the OAuth start/finish flow so app-todoist has a valid vault grant.
		mkdirSync(path.join(dataDir, "state"), { recursive: true });
		const first = await openAt();
		const started = await first.connectors.oauth.start("todoist", "https://pi.test/cb");
		assert.equal(started.kind, "redirect");
		if (started.kind !== "redirect") throw new Error("unreachable");
		issuer.challenge(started.authorizeUrl);
		assert.deepEqual(await first.connectors.oauth.finish("todoist", started.state, "good-code"), {
			kind: "connected",
		});
		// Sanity-check the grant landed in vault.json without touching non-preset servers.
		const vault = createConnectorVault(path.join(dataDir, "state", "vault.json"));
		assert.equal((await vault.readOAuth("app-todoist", "default")).state, "present");

		const { conversation: withTodoist } = await createBot(first.harness, {
			slug: "alpha",
			name: "Alpha",
			role: "Help with tasks.",
		});
		const { conversation: withoutTodoist } = await createBot(first.harness, {
			slug: "beta",
			name: "Beta",
			role: "General help.",
		});
		const { conversation: allOff } = await createBot(first.harness, {
			slug: "gamma",
			name: "Gamma",
			role: "All tools off.",
		});

		await setBotConnectors(first, "alpha", [
			{ server: "app-todoist", tools: { "find-tasks": "read" } },
		]);
		await setBotConnectors(first, "gamma", [
			{ server: "app-todoist", tools: { "find-tasks": "off" } },
		]);

		const alphaSeen: Record<string, string>[] = [];
		first.faux.setResponses(
			captureSections([fauxAssistantMessage("turn 1"), fauxAssistantMessage("turn 2")], alphaSeen),
		);
		await say(withTodoist, "check tasks");
		await say(withTodoist, "again");
		assert.equal(alphaSeen.length, 2);
		const alphaSection1 = alphaSeen[0]?.["connector-skill-todoist"];
		const alphaSection2 = alphaSeen[1]?.["connector-skill-todoist"];
		assert.ok(alphaSection1?.includes("Always search existing tasks first"));
		assert.equal(
			alphaSection1,
			alphaSection2,
			"skill prompt section is deterministic across turns",
		);

		const betaSeen: Record<string, string>[] = [];
		first.faux.setResponses(captureSections([fauxAssistantMessage("hi")], betaSeen));
		await say(withoutTodoist, "hello");
		assert.equal(betaSeen[0]?.["connector-skill-todoist"], undefined);

		const gammaSeen: Record<string, string>[] = [];
		first.faux.setResponses(captureSections([fauxAssistantMessage("hi")], gammaSeen));
		await say(allOff, "hello");
		assert.equal(gammaSeen[0]?.["connector-skill-todoist"], undefined);

		await first.close();

		// Reopen over the same SQLite file: Alpha still receives the exact same bundled skill section.
		const reopened = await openAt();
		try {
			const reopenedConv = await reopened.harness.conversation(withTodoist.id, ctx);
			assert.ok(reopenedConv, "alpha conversation reopens");
			const afterRestartSeen: Record<string, string>[] = [];
			reopened.faux.setResponses(
				captureSections([fauxAssistantMessage("restarted")], afterRestartSeen),
			);
			await say(reopenedConv, "after restart");
			assert.equal(afterRestartSeen[0]?.["connector-skill-todoist"], alphaSection1);
		} finally {
			await reopened.close();
		}
	} finally {
		await mcp.close();
		rmSync(dataDir, { recursive: true, force: true });
	}
});
