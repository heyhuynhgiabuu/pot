// JSON API handler of the bot's computer status (info pane, slice 3; docs/info-pane-plan.md). Same shape as api.ts:
// returns `{ status, json }` or throws `HttpError`; the route table in app.ts adds the auth gate.
import type { BotHarness } from "../core/harness.ts";
import { formatVersion, gitShortCommit, packageVersion } from "../core/version.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";

const version = formatVersion(packageVersion(), gitShortCommit());

/**
 * `GET /api/bots/:slug/computer` → `{ status: "awake" | "asleep" | "none" }`: whether the bot's VM is running (`none` =
 * sandbox off, the bot works directly on this computer). 404 for an unknown bot. A read: it never boots a VM.
 */
export async function computerApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug);
	return { status: 200, json: { status: bot.computerStatus(record.slug) } };
}

/**
 * `GET /api/server`: the main app's bound origin and package version, never a sign-in URL — and `hosts`, the global
 * egress allowlist (`PI_BOT_ALLOW_HOSTS`), which the import dialog needs to show which template websites survive.
 */
export async function serverApi(
	bot: BotHarness,
	address: string,
	externalUrl?: string,
): Promise<ApiResult> {
	return {
		status: 200,
		json: {
			online: true,
			address: new URL(address).origin,
			...(externalUrl ? { externalUrl } : {}),
			version,
			hosts: [...bot.allowHosts],
		},
	};
}
