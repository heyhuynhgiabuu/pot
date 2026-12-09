// Child process for test/web/server-process.test.ts: `src/server.ts` main() with a faux model registry, so a whole
// process (HTTP API, harness, restart recovery) is driven by scripted answers and no network or paid tokens are used.
// Spawned as `node test/helpers/server-process-child.ts "<bash command>"`; the command is what the faux model runs.
// Modeled on scripts/dev-server.ts, which is the same injection point for `npm run dev -- --faux`.
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { createBotModels } from "../../src/core/models.ts";
import { main } from "../../src/server.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER, scriptedBashResponses } from "./faux-bot.ts";

const command = process.argv[2] ?? "true";

// The only provider is the faux one, so the server's model pick finds exactly this model and stores it on the root
// conversation (a restart then reuses the same choice from SQLite).
const createFauxModels: typeof createBotModels = (credentials) => {
	const models = createModels({ credentials });
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		models: [{ id: FAUX_MODEL_ID }],
	});
	faux.setResponses(scriptedBashResponses(command));
	models.setProvider(faux.provider);
	return models;
};

try {
	process.exit(await main({ createModels: createFauxModels }));
} catch (error) {
	console.error("pi-bot test server:", error instanceof Error ? error.message : error);
	process.exit(1);
}
