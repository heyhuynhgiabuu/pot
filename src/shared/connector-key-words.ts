// Words the server and the web UI share for a connector that refused its saved key.
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.

/** Part of the saved-key error sentence; the UI recognises the state by it. */
export const KEY_REFUSED_PHRASE = "did not accept its saved key";

/** The status sentence when an app refused its saved key. */
export function keyRefusedText(server: string): string {
	return `${server} ${KEY_REFUSED_PHRASE}: it may be wrong or expired, so save a new one in Connect apps`;
}
