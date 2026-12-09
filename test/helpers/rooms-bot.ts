// Test bootstrap for rooms (milestone G): a bot harness over a faux provider with the rooms extension installed, the way
// src/server.ts installs it (`extraExtensions` + `beforeResume`), and a scripted model that knows which bot is speaking.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fileCredentialStore } from "../../src/core/credentials.ts";
import type { BotHarness } from "../../src/core/harness.ts";
import { openBotHarness } from "../../src/core/harness.ts";
import { createBotModels } from "../../src/core/models.ts";
import { roomTarget } from "../../src/core/notify.ts";
import type { Notifier } from "../../src/core/notify-policy.ts";
import type { Rooms } from "../../src/core/rooms.ts";
import { createRooms } from "../../src/core/rooms.ts";
import { ROOM_MSG_KIND, ROOM_NOTE_KIND } from "../../src/core/rooms-store.ts";
import { messageText } from "../../src/core/text.ts";
import { FAUX_MODEL_ID, FAUX_PROVIDER } from "./faux-bot.ts";

export type RoomsBot = BotHarness & {
	faux: ReturnType<typeof fauxProvider>;
	rooms: Rooms;
	script: Script;
};

/** What the scripted model does: `reply(me, content, signal)` answers one request of bot `me` (its slug, lower case). */
export type Script = {
	reply: (
		me: string,
		content: string,
		signal: AbortSignal | undefined,
	) => AssistantMessage | Promise<AssistantMessage>;
	/** Every request seen, in order: who and the last message text. */
	calls: { me: string; content: string }[];
};

/** The input of a room turn on the open floor (G2): the frame names the floor and the pass rule. */
export const isFloorTurn = (content: string): boolean => content.includes('authority="open-floor"');

/**
 * A script that answers "answer from <slug>" to everything but an open-floor turn, which it passes (empty answer), so a
 * test about the user's addressed turns is not disturbed by the floor; tests replace `reply`.
 */
export function newScript(): Script {
	return {
		reply: (me, content) => fauxAssistantMessage(isFloorTurn(content) ? "" : `answer from ${me}`),
		calls: [],
	};
}

/** The speaker of a room turn is the member marked "(you)" in the member line of the input. */
function speaker(content: string): string {
	const found = /Members: ([^\n]*?)\.\s+Only the user/.exec(content)?.[1] ?? "";
	for (const name of found.split(", ")) {
		if (!name.endsWith(" (you)")) continue;
		const shown = name.slice(0, -6).toLowerCase();
		return shown === "pi bot" ? "pi" : shown;
	}
	return "";
}

export async function openRoomsBot(
	dataDir: string,
	options: {
		turnCapMs?: number;
		now?: () => number;
		script?: Script;
		/** "Needs you" wiring (M7b1). */
		notifier?: Notifier;
		notifySetTimer?: (fn: () => void, ms: number) => () => void;
		connectors?: Parameters<typeof openBotHarness>[0]["connectors"];
	} = {},
): Promise<RoomsBot> {
	const faux = fauxProvider({ provider: FAUX_PROVIDER, models: [{ id: FAUX_MODEL_ID }] });
	const script = options.script ?? newScript();
	const step: FauxResponseStep = async (context, requestOptions) => {
		const content = messageText(context.messages.at(-1));
		const me = speaker(content);
		script.calls.push({ me, content });
		return script.reply(me || "?", content, requestOptions?.signal);
	};
	faux.setResponses(Array.from({ length: 300 }, () => step));
	const models = createBotModels(fileCredentialStore(`${dataDir}/nonexistent-auth.json`));
	models.setProvider(faux.provider);
	const rooms = createRooms({ turnCapMs: options.turnCapMs, now: options.now });
	const bot = await openBotHarness({
		models,
		dataDir,
		model: { provider: FAUX_PROVIDER, modelId: FAUX_MODEL_ID },
		extraExtensions: [rooms.extension],
		// The same wiring as src/server.ts: a bot's room answer starts the "needs you" wait.
		beforeResume: (opened) =>
			rooms.attach(
				opened.harness,
				(room, entry) => opened.notifications.reply(roomTarget(room), entry),
				opened.connectors,
				opened.approvals,
			),
		sandbox: false,
		now: options.now,
		...(options.notifier ? { notifier: options.notifier } : {}),
		...(options.notifySetTimer ? { notifySetTimer: options.notifySetTimer } : {}),
		...(options.connectors ? { connectors: options.connectors } : {}),
	});
	return { ...bot, faux, rooms, script };
}

/** The entries of a room's log conversation, oldest first. */
export async function logEntries(bot: BotHarness, logConversation: number) {
	const page = await bot.harness.commit(
		(tx) =>
			tx.scanEntries(
				{ conversationId: logConversation as unknown as ConversationId, order: "ascending" },
				500,
			),
		BACKGROUND_CONTEXT,
	);
	return page.items;
}

/** Room lines as `from: text` (user and bots) and `note: text`, for compact assertions. */
export async function logLines(bot: BotHarness, logConversation: number): Promise<string[]> {
	const lines: string[] = [];
	for (const entry of await logEntries(bot, logConversation)) {
		const data = (entry.data ?? {}) as { from?: string; text?: string };
		if (entry.kind === ROOM_MSG_KIND) lines.push(`${data.from}: ${data.text}`);
		else if (entry.kind === ROOM_NOTE_KIND) lines.push(`note: ${data.text}`);
	}
	return lines;
}
