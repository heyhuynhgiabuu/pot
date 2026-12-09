// Bundled per-app workflow skills (docs/app-catalog-design.md §8, PR E): loaded from release files under
// `apps/<id>/SKILL.md`, outside the global skills directory so only bots that actually have the
// preset enabled with at least one usable tool see the guidance in their system prompt.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ConnectorAppId, ConnectorPreset } from "../shared/connector-presets.ts";
import { parseSkillMarkdown } from "./skills.ts";

/** Release directory holding the bundled per-app SKILL.md files under `apps/<id>/SKILL.md` (independent of cwd). */
export const CONNECTOR_SKILLS_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"apps",
);

export type ConnectorPresetSkill = {
	name: string;
	description: string;
	body: string;
};

const skillCache = new Map<ConnectorAppId, ConnectorPresetSkill>();

/**
 * Read and parse the release-bundled `SKILL.md` for preset `id`. Returns `undefined` if missing or malformed.
 */
export function readConnectorPresetSkill(
	id: ConnectorAppId,
	skillsDir: string = CONNECTOR_SKILLS_DIR,
): ConnectorPresetSkill | undefined {
	if (skillsDir === CONNECTOR_SKILLS_DIR) {
		const cached = skillCache.get(id);
		if (cached) return cached;
	}
	const file = path.join(skillsDir, id, "SKILL.md");
	if (!existsSync(file)) return undefined;
	const raw = readFileSync(file, "utf8");
	const parsed = parseSkillMarkdown(raw, id);
	if (!parsed) return undefined;
	if (skillsDir === CONNECTOR_SKILLS_DIR) skillCache.set(id, parsed);
	return parsed;
}

/**
 * Deterministic prompt text for an enabled catalog app's bundled skill (§8): comes strictly from the release file,
 * with no timestamps or run state so prompt caching remains valid.
 */
export function renderConnectorPresetSkill(
	preset: ConnectorPreset,
	skillsDir: string = CONNECTOR_SKILLS_DIR,
): string | undefined {
	const skill = readConnectorPresetSkill(preset.id, skillsDir);
	if (!skill) return undefined;
	return `${preset.label} guide (${skill.description}):\n\n${skill.body}`;
}
