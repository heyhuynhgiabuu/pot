// S1 point 5: SIGKILL the harness while bash runs in the VM, restart, the run finishes without resubmitting.
//   node crash-resume.mjs open <dataDir>    -> prints SUBMISSION <id>, TOOL_RUNNING; parent SIGKILLs it
//   node crash-resume.mjs resume <dataDir> <id>
import { mkdirSync } from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { launcherCommand, VM_CACHE_DIR } from "./sandbox-lib.mjs";

const [mode, dataDir, submissionId] = process.argv.slice(2);
mkdirSync(path.join(dataDir, "workspace"), { recursive: true });

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
const step = (context) =>
	context.messages.at(-1)?.role === "toolResult"
		? fauxAssistantMessage("FINAL_ANSWER")
		: fauxAssistantMessage([fauxToolCall("bash", { command: "echo run >> /workspace/marker; sleep 6; echo slept-ok" })], {
				stopReason: "toolUse",
			});
faux.setResponses([step, step, step]);
const models = createModels();
models.setProvider(faux.provider);

const connection = new Connection({
	command: launcherCommand({
		workspace: path.join(dataDir, "workspace"),
		disk: path.join(VM_CACHE_DIR, "crash.raw"),
		label: `s1-crash-${mode}`,
	}),
});
const env = new RemoteExecutionEnv({ connection, id: "pi-env:s1-crash", cwd: "/workspace" });
const registry = createRegistry();
registry.install(CodingTools);
const harness = await Harness.open(
	await openNodeSqliteStorage(path.join(dataDir, "pibot.sqlite")),
	{ models, registry, env: () => env },
	ctx,
);
const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });

if (mode === "open") {
	const watch = await root.watch(ctx);
	let shown = false;
	watch.start(async (call) => {
		if (call.kind !== "value" || shown) return;
		if ((call.value.docs["pi.live"]?.tools ?? []).some((t) => t.status === "running")) {
			shown = true;
			console.log("TOOL_RUNNING");
		}
	});
	harness.resume();
	const sub = await root.submit({ type: "input", content: "go", requestId: "s1-crash-1" }, ctx);
	console.log(`SUBMISSION ${sub.id}`);
	const settled = await sub.wait(ctx);
	console.log(`ANSWERED ${settled.status}`);
} else {
	harness.resume();
	const sub = await harness.submission(Number(submissionId), ctx);
	const settled = await sub.wait(ctx);
	const entries = await root.entries({}, 100, undefined, ctx);
	const users = entries.items.filter((e) => e.kind === "pi.user").length;
	const toolResults = entries.items
		.filter((e) => e.kind === "pi.tool-result")
		.map((e) => JSON.stringify(e.data?.diagnostics?.map((d) => d.message) ?? e.model?.[0]?.content?.[0]?.text ?? ""));
	console.log(`SETTLED ${settled.status}`);
	console.log(`USER_INPUTS ${users}`);
	console.log(`TOOL_RESULTS ${toolResults.join(" | ")}`);
	await harness.close(ctx);
	connection.close();
}
