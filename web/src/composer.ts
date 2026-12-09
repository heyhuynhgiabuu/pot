// The composer's slash guard (docs/design.md §7), pure. A message that starts with `/` is a terminal-app command
// (`/bot hosts …`, `/new`, …): it is never sent to the model. The text stays in the field, a note explains.
import { tr } from "./i18n.ts";

export type SlashNote = {
	/** `hosts`: the terminal command that edits network access (the web has a place for it); `terminal`: any other. */
	kind: "hosts" | "terminal";
	text: string;
};

export type Guard = { send: true } | { send: false; note: SlashNote };

/** Decide what to do with the composer text. Only a LEADING slash (after whitespace) is a command. */
export function guardSlash(text: string, botName: string): Guard {
	const body = text.trim();
	if (!body.startsWith("/")) return { send: true };
	if (/^\/bot\s+hosts(?:\s|$)/i.test(body)) {
		return {
			send: false,
			note: {
				kind: "hosts",
				text: tr(
					"That's a terminal command. To change which websites {botName} may open, use Settings → {botName} → Websites.",
					{ botName },
				),
			},
		};
	}
	return {
		send: false,
		note: {
			kind: "terminal",
			text: tr(
				'Commands only work in the terminal app. If you meant a path, start with a word (for example "Open /tmp/notes.txt").',
			),
		},
	};
}

/** The composer's field placeholder: "Message Jarvis · Thư ký cá nhân" (the role title, when the bot has one), or what the bot is doing while it works. */
export function messagePlaceholder(botName: string, busy: boolean, title?: string): string {
	if (busy) return tr("Add to what {botName} is doing", { botName });
	return title
		? tr("Message {botName} · {title}", { botName, title })
		: tr("Message {botName}", { botName });
}
