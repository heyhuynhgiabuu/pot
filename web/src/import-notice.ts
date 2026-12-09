// Post-import permission notice helper (split from bot-template.ts so App.tsx stays lean).

/**
 * What the app tells the owner right after a template made a bot: the server's own lines about what the file did and
 * did not get (dropped connectors included), so the preview's estimate is replaced by the result. Undefined when the
 * server sent none.
 */
export function importResultNotice(bot: {
	name: string;
	permissionNotes?: string[];
}): string | undefined {
	if (bot.permissionNotes === undefined || bot.permissionNotes.length === 0) return undefined;
	return `${bot.name} was added. ${bot.permissionNotes.join(" ")}`;
}
