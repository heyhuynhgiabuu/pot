#!/usr/bin/env node
// pi-bot CLI: a REPL over the durable bot conversations. Plain lines go to the current bot (`/bot <slug>` switches);
// output streams through conversation.watch().
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Submission } from "@earendil-works/pi-durable";
import { CliSession, errorMessage, HELP } from "./core/cli-session.ts";
import { fileCredentialStore, modelAuthPath } from "./core/credentials.ts";
import { CustomProviderStore } from "./core/custom-providers.ts";
import type { BotHarness } from "./core/harness.ts";
import { botDataDir, openBotHarness } from "./core/harness.ts";
import { createBotModels } from "./core/models.ts";
import { attachOscStatus } from "./core/osc-7501.ts";
import { traceReport } from "./core/trace-read.ts";

const ctx = BACKGROUND_CONTEXT;

export async function main(): Promise<number> {
	// `pi-bot trace [dataDir]`: the read-only run record (core/trace-read.ts); no harness is opened, so it works
	// while a server or another CLI holds the data directory.
	if (process.argv[2] === "trace") {
		const dataDir = path.resolve(process.argv[3] ?? botDataDir());
		try {
			console.log(await traceReport(dataDir));
			return 0;
		} catch (error) {
			console.error("pi-bot trace:", errorMessage(error));
			return 1;
		}
	}
	const stateDir = path.join(path.resolve(botDataDir()), "state");
	const authFile = modelAuthPath(stateDir);
	const customProviders = new CustomProviderStore(stateDir).list();
	const models = createBotModels(fileCredentialStore(authFile), { customProviders });
	let session: CliSession | undefined;
	let bot: BotHarness;
	try {
		bot = await openBotHarness({
			models,
			exclusive: true, // one writer per storage: refuse while a server or another CLI holds the data dir
			// Attach the watch before resume(), so an interrupted run's continuation streams.
			beforeResume: async (opened) => {
				session = new CliSession({ bot: opened, models });
				await session.attach();
			},
		});
	} catch (error) {
		console.error("pi-bot: failed to open harness:", errorMessage(error));
		return 1;
	}
	const cli = session;
	if (!cli) throw new Error("pi-bot: session was not attached");
	const oscStatus = await attachOscStatus(bot);

	// A failed Session is terminal (storage error): log and exit non-zero. A clean close falls through
	// to the normal shutdown paths (no-model exit, /quit, stdin end).
	let shuttingDown = false;
	void bot.harness.closed.then((end) => {
		if (end.kind === "failed" && !shuttingDown) {
			shuttingDown = true;
			oscStatus.fail("Session failed");
			oscStatus.close();
			console.error("pi-bot: harness failed:", errorMessage(end.error));
			process.exit(1);
		}
		shuttingDown = true;
	});
	// Report a watch that ends while we are not shutting down (listener_error, failed, premature end).
	cli.onWatchEnd = (message) => {
		if (!shuttingDown) console.error(`pi-bot: ${message}`);
	};

	const agent = await bot.root.agent(ctx);
	if (!agent.model) {
		console.error(
			`pi-bot: no model available. Connect an AI account in Settings › AI accounts in the web UI (saved to ${authFile}), or set PI_PROVIDER and PI_MODEL.`,
		);
		shuttingDown = true;
		oscStatus.clear();
		oscStatus.close();
		await cli.detach();
		await bot.close();
		return 1;
	}

	console.log(
		`pi-bot — model ${agent.model.provider}/${agent.model.modelId}, workspaces ${bot.workspace}/<bot>, ` +
			`sandbox ${bot.sandboxed ? "on" : "off"}`,
	);
	console.log(HELP);

	// Signals close the harness once and exit with the conventional codes.
	const shutdown = (signal: NodeJS.Signals) => {
		if (shuttingDown) return;
		shuttingDown = true;
		oscStatus.clear();
		oscStatus.close();
		console.error(`pi-bot: ${signal}, closing`);
		void bot.close().finally(() => {
			process.exit(signal === "SIGINT" ? 130 : 143);
		});
	};
	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));

	let quit = false;
	// Every submission, not just the last: queueing orders runs within one bot, not across bots.
	const submissions: Submission[] = [];
	const rl = createInterface({ input: process.stdin, terminal: false });
	if (process.stdin.isTTY) process.stdout.write(cli.prompt());
	for await (const line of rl) {
		const trimmed = line.trim();
		if (trimmed === "/quit" || trimmed === "/exit") {
			quit = true;
			break;
		}
		const beforeSlug = cli.currentSlug;
		oscStatus.markSeen(beforeSlug);
		try {
			const submitted = await cli.handleLine(trimmed);
			if (submitted) submissions.push(submitted);
		} catch (error) {
			console.error(`! ${errorMessage(error)}`);
		} finally {
			if (cli.currentSlug !== beforeSlug) oscStatus.markSeen(cli.currentSlug);
		}
		if (process.stdin.isTTY) process.stdout.write(cli.prompt());
	}
	rl.close();

	if (!quit) {
		// stdin ended: let every submitted input finish (the current bot's output keeps streaming) before closing.
		let announced = false;
		for (const submission of submissions) {
			const status = await submission.status(ctx);
			if (status.status !== "queued" && status.status !== "placed") continue;
			if (!announced) console.log("· stdin ended, waiting for runs to finish (Ctrl-C to stop now)");
			announced = true;
			await submission.wait(ctx);
		}
	}
	console.log("bye");
	shuttingDown = true;
	oscStatus.clear();
	oscStatus.close();
	await bot.close();
	return 0;
}

try {
	process.exit(await main());
} catch (error) {
	console.error("pi-bot:", errorMessage(error));
	process.exit(1);
}
