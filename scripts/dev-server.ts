// Starts the development server with the watched UI and, optionally, a local-only faux model registry.
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { createBotModels } from "../src/core/models.ts";
import { main } from "../src/server.ts";

// pi-ai's models.d.ts Provider.stream/streamSimple dispatch into the same faux response queue.
const createFauxModels: typeof createBotModels = (credentials) => {
	const models = createModels({ credentials });
	const faux = fauxProvider({
		provider: "dev-faux",
		models: [{ id: "dev-faux", name: "Development faux model" }],
	});
	const reply = fauxAssistantMessage("This is a local reply from the development faux model.");
	models.setProvider({
		...faux.provider,
		stream(model, context, options) {
			faux.appendResponses([reply]);
			return faux.provider.stream(model, context, options);
		},
		streamSimple(model, context, options) {
			faux.appendResponses([reply]);
			return faux.provider.streamSimple(model, context, options);
		},
	});
	return models;
};

const [uiDir, mode] = process.argv.slice(2);
try {
	process.exit(
		await main({ uiDir, createModels: mode === "--faux" ? createFauxModels : undefined }),
	);
} catch (error) {
	console.error("pi-bot dev:", error instanceof Error ? error.message : error);
	process.exit(1);
}
