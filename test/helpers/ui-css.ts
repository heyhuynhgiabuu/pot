// The UI's stylesheet source as one text for tests that read rules or compute contrast from it: web/app.css is only
// an @import list of web/styles/*.css (docs/css-structure.md), so tests read the files it names, in cascade order.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web");

/** The files web/app.css imports, as paths relative to web/, in import (cascade) order. */
export function uiCssFiles(): string[] {
	const entry = readFileSync(path.join(web, "app.css"), "utf8");
	return [
		...entry.matchAll(
			/^@import "\.\/(styles\/[\w-]+\.css)" layer\((?:tokens|base|components)\);$/gm,
		),
	].map((match) => match[1] ?? "");
}

/** web/app.css followed by every file it imports, in order: the same rules, comments included, as the served app.css. */
export function uiCss(): string {
	const read = (file: string) => readFileSync(path.join(web, file), "utf8");
	return [read("app.css"), ...uiCssFiles().map(read)].join("\n");
}
