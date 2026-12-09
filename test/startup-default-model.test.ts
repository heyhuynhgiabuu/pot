// The primary bot at startup (M2 model pickers): a bot with no model of its own takes the owner's saved default model,
// ahead of `options.model` / the first available one, unless its provider is gone; a bot that already has a model keeps it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { botBySlug, ROOT_SLUG } from "../src/core/bots.ts";
import { fileCredentialStore } from "../src/core/credentials.ts";
import { openBotHarness } from "../src/core/harness.ts";
import { createBotModels } from "../src/core/models.ts";
import { saveDefaultModel } from "../src/core/routine-store.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./helpers/faux-bot.ts";

const ctx = BACKGROUND_CONTEXT;
const OTHER = "test-faux-2";
const now = () => Date.parse("2026-01-05T09:00:00Z");

/** Opens the bot over `dataDir`; `withModels` = the faux provider (two models) is connected and `options.model` is set. */
function open(dataDir: string, withModels: boolean) {
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	if (!withModels) return openBotHarness({ models, dataDir, sandbox: false, now });
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		models: [{ id: FAUX_MODEL_ID }, { id: OTHER }],
	});
	models.setProvider(faux.provider);
	return openBotHarness({
		models,
		dataDir,
		sandbox: false,
		now,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
	});
}

async function piModel(bot: Awaited<ReturnType<typeof open>>) {
	const record = await botBySlug(bot.harness, ROOT_SLUG);
	assert.ok(record, "pi exists");
	const conversation = await bot.harness.conversation(record.conversationId, ctx);
	assert.ok(conversation, "pi's conversation exists");
	const model = (await conversation.agent(ctx)).model;
	return model ? { provider: model.provider, modelId: model.modelId } : undefined;
}

test("startup: the primary bot with no model takes the saved default, not options.model; one with a model keeps it", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-startup-default-"));
	const restore = clearModelEnv();
	try {
		// First start with nothing connected: pi gets no model; the owner then saves a default.
		const first = await open(dataDir, false);
		try {
			assert.equal(await piModel(first), undefined);
			await saveDefaultModel(first.harness, { provider: FAUX_PROVIDER, modelId: OTHER });
		} finally {
			await first.close();
		}
		const second = await open(dataDir, true);
		try {
			assert.deepEqual(await piModel(second), { provider: FAUX_PROVIDER, modelId: OTHER });
			await saveDefaultModel(second.harness, { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID });
		} finally {
			await second.close();
		}
		const third = await open(dataDir, true);
		try {
			assert.deepEqual(
				await piModel(third),
				{ provider: FAUX_PROVIDER, modelId: OTHER },
				"a bot that has a model keeps it",
			);
		} finally {
			await third.close();
		}
	} finally {
		restore();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test("startup: a saved default whose provider is gone is skipped; the primary bot gets options.model", async () => {
	const dataDir = mkdtempSync(path.join(os.tmpdir(), "pibot-startup-default-"));
	const restore = clearModelEnv();
	try {
		const first = await open(dataDir, false);
		try {
			await saveDefaultModel(first.harness, { provider: "signed-out", modelId: "gone-1" });
		} finally {
			await first.close();
		}
		const second = await open(dataDir, true);
		try {
			assert.deepEqual(await piModel(second), { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID });
		} finally {
			await second.close();
		}
	} finally {
		restore();
		rmSync(dataDir, { recursive: true, force: true });
	}
});

/** Unsets PI_PROVIDER / PI_MODEL (they would win in `pickModel`); returns the undo. */
function clearModelEnv(): () => void {
	const prev = { provider: process.env.PI_PROVIDER, model: process.env.PI_MODEL };
	delete process.env.PI_PROVIDER;
	delete process.env.PI_MODEL;
	return () => {
		if (prev.provider !== undefined) process.env.PI_PROVIDER = prev.provider;
		if (prev.model !== undefined) process.env.PI_MODEL = prev.model;
	};
}
