// Test bootstrap: a bot harness over a faux provider (no network, no real credentials).

import { appendFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { EntryId, Extension } from "@earendil-works/pi-durable";
import { AssistantEntry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { fileCredentialStore } from "../../src/core/credentials.ts";
import type { BotHarness } from "../../src/core/harness.ts";
import { openBotHarness } from "../../src/core/harness.ts";
import { createBotModels } from "../../src/core/models.ts";
import type { Notifier } from "../../src/core/notify-policy.ts";
import { messageText } from "../../src/core/text.ts";

export const FAUX_PROVIDER = "test-faux";
export const FAUX_MODEL_ID = "test-faux-1";
export const FAUX_ANSWER = "FAUX_FINAL_ANSWER";

/** A test tool that takes `ms` to run, replay-safe; appends a line to `markerFile` on every execution. */
export function slowToolExtension(ms: number, markerFile?: string) {
	return defineExtension({
		name: "test-slow-tool",
		tools: [
			defineTool({
				name: "slow",
				description: "Test tool that takes a while.",
				parameters: obj({ ms: str() }),
				replay: "safe",
				execute: async () => {
					if (markerFile) appendFileSync(markerFile, `${process.pid}\n`);
					if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
					return { output: [{ type: "text", text: "slept" }] };
				},
			}),
		],
	});
}

/**
 * Deterministic faux responses across processes. Each request consumes one queued step, so the list
 * covers both recovery shapes: a call whose context ends in a user message asks for the slow tool;
 * a call whose context ends in a tool result answers for good (the usual case after a restart, and
 * the fallback if the restart re-requests before the tool-calling answer was committed).
 */
export function scriptedFauxResponses(): FauxResponseStep[] {
	return [
		(context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage(FAUX_ANSWER)
				: fauxAssistantMessage([fauxToolCall("slow", { ms: "2000" })], { stopReason: "toolUse" }),
		fauxAssistantMessage(FAUX_ANSWER),
	];
}

/**
 * Deterministic faux responses for one `bash` round across processes, the shape `scriptedFauxResponses` uses for the
 * `slow` test tool: a call whose context ends in a user message asks for `command`, one whose context ends in a tool
 * result answers `FAUX_ANSWER`. `bash` is not replay-safe, so a restart after a crash mid-command gets the harness's
 * "interrupted" result instead of a second execution; the server-process test pins exactly that.
 */
export function scriptedBashResponses(command: string): FauxResponseStep[] {
	return [
		(context) =>
			context.messages.at(-1)?.role === "toolResult"
				? fauxAssistantMessage(FAUX_ANSWER)
				: fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }),
		fauxAssistantMessage(FAUX_ANSWER),
	];
}

/**
 * Open a bot harness on `dataDir` driven by the faux provider (credentials file is never read successfully).
 * Tools run on the host (`sandbox: false`, the default) so the unit tests never boot a VM; the VM tests pass
 * `sandbox: true` (and `allowHosts`) explicitly.
 */
export async function openFauxBot(
	dataDir: string,
	options: {
		responses?: FauxResponseStep[];
		api?: string;
		/** Delay the tool only for tests that need a turn to stay in flight. */
		slowToolMs?: number;
		/** Appended to on every execution of the slow tool; proves reruns across processes. */
		toolMarkerFile?: string;
		/** Run the coding tools in the Gondolin sandbox VM instead of on the host. */
		sandbox?: boolean;
		/** Sandbox HTTP(S) allowlist (only meaningful with `sandbox: true`). */
		allowHosts?: readonly string[];
		/** Take the single-writer storage lock (`openBotHarness({ exclusive })`). */
		exclusive?: boolean;
		/** Harness clock (`openBotHarness({ now })`): routine tasks sleep on it. */
		now?: () => number;
		ruleJudge?: Parameters<typeof openBotHarness>[0]["ruleJudge"];
		/** Routine run cap in ms (`openBotHarness({ routineRunCapMs })`). */
		routineRunCapMs?: number;
		/** Job scheduling and harness timers (Jobs S2). */
		jobDeadlineMs?: number;
		jobCheckInMs?: number;
		jobQueuePollMs?: number;
		maxRunningVms?: number;
		setTimer?: Parameters<typeof openBotHarness>[0]["setTimer"];
		beforeResume?: Parameters<typeof openBotHarness>[0]["beforeResume"];
		/** "Needs you" events (`openBotHarness({ notifier, notifyDelayMs, notifySetTimer })`, M7b1). */
		notifier?: Notifier;
		notifyDelayMs?: number;
		notifySetTimer?: (fn: () => void, ms: number) => () => void;
		/** Web Push transport overrides (`openBotHarness({ push })`, M7b2). */
		push?: Parameters<typeof openBotHarness>[0]["push"];
		/** MCP connectors (`openBotHarness({ connectors })`, docs/connectors-design.md): the servers, the vault, the fetch. */
		connectors?: Parameters<typeof openBotHarness>[0]["connectors"];
		/** Bounded wait for `connectors.restore()` during startup (`openBotHarness({ connectorRestoreWaitMs })`). */
		connectorRestoreWaitMs?: number;
		/** Called when `pi-images` WASM instance is dropped after idle (`openBotHarness({ onImagesDropped })`). */
		onImagesDropped?: () => void;
		/** More extensions after the slow tool (e.g. a hook that prices the faux answers, whose cost is always 0). */
		extensions?: Extension[];
		/** One stderr line per failed turn (tests). */
		log?: (line: string) => void;
	} = {},
): Promise<BotHarness & { faux: ReturnType<typeof fauxProvider> }> {
	const faux = fauxProvider({
		provider: FAUX_PROVIDER,
		api: options.api,
		models: [{ id: FAUX_MODEL_ID }],
	});
	faux.setResponses(options.responses ?? scriptedFauxResponses());
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`), {
		authContext: { env: async () => undefined, fileExists: async () => false },
	});
	models.setProvider(faux.provider);
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		extraExtensions: [
			slowToolExtension(options.slowToolMs ?? 0, options.toolMarkerFile),
			...(options.extensions ?? []),
		],
		sandbox: options.sandbox ?? false,
		allowHosts: options.allowHosts,
		exclusive: options.exclusive,
		now: options.now,
		ruleJudge: options.ruleJudge,
		routineRunCapMs: options.routineRunCapMs,
		jobDeadlineMs: options.jobDeadlineMs,
		jobCheckInMs: options.jobCheckInMs,
		jobQueuePollMs: options.jobQueuePollMs,
		maxRunningVms: options.maxRunningVms,
		setTimer: options.setTimer,
		beforeResume: options.beforeResume,
		...(options.notifier ? { notifier: options.notifier } : {}),
		...(options.notifyDelayMs === undefined ? {} : { notifyDelayMs: options.notifyDelayMs }),
		...(options.log ? { log: options.log } : {}),
		...(options.notifySetTimer ? { notifySetTimer: options.notifySetTimer } : {}),
		...(options.push ? { push: options.push } : {}),
		...(options.connectors ? { connectors: options.connectors } : {}),
		...(options.connectorRestoreWaitMs === undefined
			? {}
			: { connectorRestoreWaitMs: options.connectorRestoreWaitMs }),
		...(options.onImagesDropped ? { onImagesDropped: options.onImagesDropped } : {}),
	});
	return { ...bot, faux };
}

/** Text of a settled input's answer entry. */
export async function settledAnswerText(
	bot: BotHarness,
	settled: { status: string; answer?: EntryId },
): Promise<string | undefined> {
	if (settled.status !== "done") return undefined;
	const answer = settled.answer;
	if (answer === undefined) return undefined;
	const entry = await bot.root.commit((tx) => tx.entry(AssistantEntry, answer), BACKGROUND_CONTEXT);
	return messageText(entry?.model?.[0]);
}
