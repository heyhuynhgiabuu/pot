// Shared types for owner-facing cross-bot and group-chat message search (`GET /api/search`).

/** Target scope accepted by message search. */
export type SearchScope =
	{ kind: "all" } | { kind: "bot"; slug: string } | { kind: "room"; id: string };

/** One search result returned to the owner's browser (plain text snippet, never HTML-escaped). */
export type SearchMessageHit = {
	kind: "bot" | "room";
	target: string;
	targetName: string;
	entryId: number;
	authorKind: "user" | "bot";
	authorName?: string;
	snippet: string;
	at?: number;
};

/** Response payload for `GET /api/search`. */
export type SearchMessagesResponse = {
	query: string;
	results: SearchMessageHit[];
	indexing?: boolean;
};
