// Bot identity (M2.1): a static system-prompt section naming the bot, so a model (e.g. on Anthropic OAuth) does not
// introduce itself with the name of the client it is logged in through ("Claude Code").
//
// Resolved through the bot registry (`botForConversation`). The text depends only on the bot's slug and name — never
// on time or run state — so the section stays byte-stable and the prompt cache is not invalidated (`section` API:
// pi-durable dist/harness/define.d.ts:9).
import { defineExtension, section } from "@earendil-works/pi-durable";
import { botForConversation } from "./bots.ts";
import { oneLine } from "./text.ts";

/**
 * Bot names are user/API input: one line, bounded, no backticks (the slug is shown in backticks), no control or
 * line/paragraph separators, and `<`/`>` escaped so a name cannot close the section's tag (as memory.ts does).
 */
function cleanName(name: string, slug: string): string {
	// Same cap as the API (MAX_NAME_CHARS): a 120-char name must not be silently cut in the prompt section.
	return oneLine(name, 120).replaceAll("`", "'").trim() || slug;
}

export const Identity = defineExtension({
	name: "identity",
	sections: [
		section(
			"identity",
			async (input) => {
				const bot = await botForConversation(input.read, input.conversationId);
				if (!bot) return undefined;
				const name = cleanName(bot.name, bot.slug);
				return `You are ${name} (bot \`${bot.slug}\`), one of the bots on the user's pi-bot team. Introduce yourself by that name.`;
			},
			{ tag: true },
		),
	],
});
