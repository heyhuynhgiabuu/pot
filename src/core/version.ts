// Running version helper (M11): reads package.json version and the checkout's short git commit when available.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Reads the package.json version string from `repoRoot`. */
export function packageVersion(repoRoot: string = REPO_ROOT): string {
	const raw = readFileSync(path.join(repoRoot, "package.json"), "utf8");
	return (JSON.parse(raw) as { version: string }).version;
}

/** Returns the short git commit hash for `repoRoot`, or undefined when git or a checkout is unavailable. */
export function gitShortCommit(repoRoot: string = REPO_ROOT): string | undefined {
	const resolved = path.resolve(repoRoot);
	const parent = path.dirname(resolved);
	const env =
		parent !== resolved ? { ...process.env, GIT_CEILING_DIRECTORIES: parent } : process.env;
	try {
		const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
			cwd: resolved,
			env,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

/** Formats `version` with an optional short commit hash (`0.0.0 (abc1234)` or `0.0.0`). */
export function formatVersion(version: string, commit?: string): string {
	return commit ? `${version} (${commit})` : version;
}
