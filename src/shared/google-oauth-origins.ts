// Google's one issuer and the two origins a Google sign-in may reach (docs/google-design.md D2/D6 §5, §9, M10 Google
// slice A): the constants behind a `static-oauth` app's preset, kept apart from the fixed endpoint table
// (`google-oauth.ts`) because the browser bundle reads them and it must never reach a module that touches `node:*`.
//
// §9: the token's `iss` is `https://accounts.google.com`, which is exactly what a `static-oauth` app's issuer is compared
// with (connector-oauth.ts). §5: "the exact-origin fetch (accounts.google.com, oauth2.googleapis.com)" is the whole list
// the OAuth fetch may reach.
//
// Lives in `src/shared/` (code shared by the server and the browser bundle): this module must import nothing outside
// `src/shared/` and nothing from `node:*` — `npm run check` enforces both.

/** Google's issuer, as its ID token and its redirect's `iss` name it (§9: `iss` = `https://accounts.google.com`). */
export const GOOGLE_ISSUER = "https://accounts.google.com";
/** The two origins a Google app's OAuth requests may reach, and nothing else (§5). */
export const GOOGLE_OAUTH_ORIGINS: readonly string[] = [
	"https://accounts.google.com",
	"https://oauth2.googleapis.com",
];
