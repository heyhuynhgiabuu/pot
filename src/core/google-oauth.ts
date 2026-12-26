// Google's fixed authorization-server metadata (docs/google-design.md D2/D6 §5, M10 Google slice A): the table a
// `static-oauth` app uses INSTEAD of discovery, so nothing is fetched to find it and no client is ever registered.
//
// Why a table and not discovery: Google's sign-in server advertises no `registration_endpoint` and the Gmail MCP server
// has no protected-resource metadata (design §1), so pi-mcp's discovery + dynamic registration path cannot work. The
// owner's own client (created in Google Cloud, D2) is what signs in, and the endpoints are Google's published ones:
//  - authorize: `https://accounts.google.com/o/oauth2/v2/auth` (Google's OpenID configuration, and the endpoint slice 0's
//    spike used: `scripts/google-spike.ts` GOOGLE.authorization_endpoint);
//  - token: `https://oauth2.googleapis.com/token` (docs.google-design.md §8, developers.google.com/identity/protocols/
//    oauth2/web-server, read 2026-12-01).
// Both are also the two origins the OAuth fetch may reach (§5: "the exact-origin fetch (accounts.google.com,
// oauth2.googleapis.com)").
//
// `access_type=offline` and `prompt=select_account consent` are added to the authorize URL by the flow
// (connector-oauth.ts): Google issues a refresh token only for an offline grant, and asking for both account selection
// and consent guarantees multi-account sign-in never silently re-grants an active Chrome session's old account while
// still returning a refresh token (design §2 point 4, §9).
//
// The issuer and the two origins a sign-in may reach live in `google-oauth-origins.ts`, a pure module with no `node:*`
// import, because the browser bundle reads them through `connector-presets.ts`; this file adds the endpoints, the authorize
// parameters and the metadata table on top of them.
import type { AuthorizationServerMetadata } from "@earendil-works/pi-mcp/oauth";
import { GOOGLE_ISSUER } from "../shared/google-oauth-origins.ts";

/** Google's authorization endpoint (Google's OpenID configuration; the endpoint slice 0's spike used). */
export const GOOGLE_AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
/** Google's token endpoint (§8, read 2026-12-01; the spike's exchange and refresh used it). */
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/** What a Google authorize URL carries so the owner can pick the right account and always get a refresh token (§2 point 4). */
export const GOOGLE_AUTHORIZE_PARAMS: readonly (readonly [string, string])[] = [
	["access_type", "offline"],
	["prompt", "select_account consent"],
];

/**
 * Google's authorization-server metadata, exactly as Google publishes it (and as slice 0's spike used it). A `static-oauth`
 * app never discovers this: the table is the trusted value (`flow.d.ts:72-82` `startAuthorization` takes it as
 * `metadata`), so a changed Google page cannot redirect a client id or a secret somewhere else.
 */
export const GOOGLE_METADATA: AuthorizationServerMetadata = {
	issuer: GOOGLE_ISSUER,
	authorization_endpoint: GOOGLE_AUTHORIZATION_ENDPOINT,
	token_endpoint: GOOGLE_TOKEN_ENDPOINT,
	response_types_supported: ["code"],
	grant_types_supported: ["authorization_code", "refresh_token"],
	code_challenge_methods_supported: ["S256"],
	// Both work for a "Web application" client, and pi-mcp picks `client_secret_basic` when the client has a secret
	// (`oauth/flow.js:32-47`); the spike's exchange and refresh sent it that way (§9).
	token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
};

/**
 * The metadata of a static-client issuer: Google's table for Google's issuer, and nothing for anyone else. A caller that
 * needs another issuer (the tests' fake issuer) passes its own resolver to `createConnectorOAuth`.
 */
export function googleAuthorizationServerMetadata(
	issuer: string,
): AuthorizationServerMetadata | undefined {
	return issuer === GOOGLE_ISSUER ? GOOGLE_METADATA : undefined;
}
