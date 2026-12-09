// Jobs S2: one command/approval-attribution window per bot, across its bound conversations.
// pi-durable dist/harness/define.d.ts:22 wraps execute; dist/harness/agent.js:237-245 composes in install order.
import { defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";

/** Install last among bash wrappers so approval-log collection is inside the abort-aware bot lock. */
export function createBotBashMutex() {
	const held = new Map<string, Promise<void>>();
	const bash: ToolRegistration = {
		name: "bash",
		description: "",
		parameters: {},
		execute: async () => ({ output: [] }),
	};
	return defineExtension({
		name: "pibot-bash-mutex",
		wraps: [
			wrapTool(bash, (tool) => ({
				...tool,
				execute: async (args, api, context) => {
					const bot = await botForConversation(api, api.conversationId);
					if (!bot) throw new Error("bash requires a bot binding");
					const signal = context.abortSignal;
					for (;;) {
						signal?.throwIfAborted();
						const previous = held.get(bot.slug);
						if (!previous) break;
						await new Promise<void>((resolve, reject) => {
							const aborted = () => {
								cleanup();
								reject(signal?.reason ?? new Error("bash aborted"));
							};
							const cleanup = () => signal?.removeEventListener("abort", aborted);
							signal?.addEventListener("abort", aborted, { once: true });
							void previous.then(() => {
								cleanup();
								resolve();
							});
							if (signal?.aborted) aborted();
						});
					}
					let release = () => {};
					const done = new Promise<void>((resolve) => {
						release = resolve;
					});
					held.set(bot.slug, done);
					try {
						return await tool.execute(args, api, context);
					} finally {
						held.delete(bot.slug);
						release();
					}
				},
			})),
		],
	});
}
