// HTTP routes for skills (M5, P0-4, Phase A+ Slice 2b): list, inspect, create/edit, and delete shared or per-bot skills.
import { isValidSlug, listBots } from "../core/bots.ts";
import type { BotHarness } from "../core/harness.ts";
import {
	assertNotBundledName,
	assertSafeSkillName,
	deleteSkillFile,
	listBotOwnSkills,
	listBundledSkills,
	MAX_SKILL_BODY_BYTES,
	parseSkillMarkdown,
	readSkillInScope,
	SkillError,
	type SkillSummary,
	writeSkillFile,
} from "../core/skills.ts";
import type { ApiResult } from "./api.ts";
import { resolveBot } from "./api.ts";
import { HttpError } from "./http.ts";

function safeSkillName(raw: string): string {
	try {
		return assertSafeSkillName(raw);
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}
}

type ResolvedSkillScope =
	| { kind: "bundled"; scopeLabel: "bundled" }
	| { kind: "shared"; scopeLabel: "shared" }
	| { kind: "bot"; slug: string; scopeLabel: string };

async function resolveSkillScope(
	bot: BotHarness,
	rawScope: string,
	allowBundled: boolean,
): Promise<ResolvedSkillScope> {
	if (rawScope === "bundled") {
		if (!allowBundled) throw new HttpError(403, "bundled skills are read-only");
		return { kind: "bundled", scopeLabel: "bundled" };
	}
	if (rawScope === "shared") return { kind: "shared", scopeLabel: "shared" };
	if (!isValidSlug(rawScope)) throw new HttpError(400, "invalid skill scope");
	const { record } = await resolveBot(bot, rawScope);
	return { kind: "bot", slug: record.slug, scopeLabel: record.slug };
}

/** `GET /api/skills` → `{ skills: SkillSummary[] }`, or `?include=all` → `{ bundled, shared, bots }`. */
export async function sharedSkillsApi(bot: BotHarness, url?: URL): Promise<ApiResult> {
	if (url?.searchParams.get("include") === "all") {
		const bots: Record<string, SkillSummary[]> = {};
		for (const record of await listBots(bot.harness)) {
			bots[record.slug] = listBotOwnSkills(bot.dataDir, record.slug);
		}
		return {
			status: 200,
			json: {
				bundled: listBundledSkills(),
				shared: bot.skills.listShared(),
				bots,
			},
		};
	}
	return { status: 200, json: { skills: bot.skills.listShared() } };
}

/** `GET /api/bots/:slug/skills` → `{ skills: SkillSummary[] }`: skills visible to bot `:slug` (per-bot > shared > bundled). */
export async function botSkillsApi(bot: BotHarness, slug: string): Promise<ApiResult> {
	const { record } = await resolveBot(bot, slug);
	return { status: 200, json: { skills: bot.skills.listForBot(record.slug) } };
}

/** `GET /api/skills/:scope/:name` → `{ name, description, body, scope, readOnly, content }`. */
export async function getSkillApi(
	bot: BotHarness,
	rawScope: string,
	rawName: string,
): Promise<ApiResult> {
	const target = await resolveSkillScope(bot, rawScope, true);
	const name = safeSkillName(rawName);
	const loaded = readSkillInScope(
		bot.dataDir,
		target.kind,
		target.kind === "bot" ? target.slug : undefined,
		name,
	);
	if (!loaded) throw new HttpError(404, `skill "${name}" not found`);
	return {
		status: 200,
		json: {
			name: loaded.name,
			description: loaded.description,
			body: loaded.body,
			scope: target.scopeLabel,
			readOnly: target.kind === "bundled",
			content: loaded.content,
		},
	};
}

/** `PUT /api/skills/:scope/:name` → create or update a `"shared"` or per-bot skill (`{ content }` or `{ description, body }`). */
export async function putSkillApi(
	bot: BotHarness,
	rawScope: string,
	rawName: string,
	body: Record<string, unknown>,
): Promise<ApiResult> {
	const target = await resolveSkillScope(bot, rawScope, false);
	if (target.kind === "bundled") throw new HttpError(403, "bundled skills are read-only");
	const name = safeSkillName(rawName);
	for (const key of Object.keys(body)) {
		if (key !== "content" && key !== "description" && key !== "body") {
			throw new HttpError(400, `unknown field ${JSON.stringify(key)}`);
		}
	}
	try {
		assertNotBundledName(name);
	} catch (error) {
		throw new HttpError(400, error instanceof Error ? error.message : String(error));
	}

	let description: string;
	let markdownBody: string;
	if (body.content !== undefined) {
		if (body.description !== undefined || body.body !== undefined) {
			throw new HttpError(400, 'provide either "content" or "description" and "body", not both');
		}
		if (typeof body.content !== "string") {
			throw new HttpError(400, '"content" must be a string');
		}
		if (Buffer.byteLength(body.content, "utf8") > MAX_SKILL_BODY_BYTES + 2048) {
			throw new HttpError(400, `skill content exceeds ${MAX_SKILL_BODY_BYTES} bytes`);
		}
		const parsed = parseSkillMarkdown(body.content, name);
		if (!parsed) {
			throw new HttpError(
				400,
				"content must be valid SKILL.md with --- frontmatter, matching name, non-empty description (max 300 chars), and non-empty body (max 32 KB)",
			);
		}
		description = parsed.description;
		markdownBody = parsed.body;
	} else {
		if (typeof body.description !== "string" || typeof body.body !== "string") {
			throw new HttpError(400, 'provide "content" or both "description" and "body"');
		}
		description = body.description;
		markdownBody = body.body;
	}

	try {
		writeSkillFile(bot.dataDir, target.kind, target.kind === "bot" ? target.slug : undefined, {
			name,
			description,
			body: markdownBody,
		});
	} catch (error) {
		if (error instanceof SkillError) throw new HttpError(400, error.message);
		throw error;
	}
	const saved = readSkillInScope(
		bot.dataDir,
		target.kind,
		target.kind === "bot" ? target.slug : undefined,
		name,
	);
	if (!saved) throw new HttpError(500, "skill could not be read after saving");
	return {
		status: 200,
		json: {
			name: saved.name,
			description: saved.description,
			body: saved.body,
			scope: target.scopeLabel,
			readOnly: false,
			content: saved.content,
		},
	};
}

/** `DELETE /api/skills/:scope/:name`: delete a `"shared"` or per-bot skill (refuses bundled and symlinks). */
export async function deleteSkillApi(
	bot: BotHarness,
	rawScope: string,
	rawName: string,
): Promise<ApiResult> {
	const target = await resolveSkillScope(bot, rawScope, false);
	if (target.kind === "bundled") throw new HttpError(403, "bundled skills are read-only");
	const name = safeSkillName(rawName);
	let deleted: boolean;
	try {
		deleted = deleteSkillFile(
			bot.dataDir,
			target.kind,
			target.kind === "bot" ? target.slug : undefined,
			name,
		);
	} catch (error) {
		if (error instanceof SkillError) throw new HttpError(400, error.message);
		throw error;
	}
	if (!deleted) throw new HttpError(404, `skill "${name}" not found`);
	return { status: 200, json: { ok: true } };
}
