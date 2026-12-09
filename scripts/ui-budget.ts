// Enforces the browser UI gzip size budget against the production build in dist/ui (or --dir <path>).
// Run after `npm run build:ui` in CI (.github/workflows/ci.yml).
//
// Measured baseline after splitting Settings, ConnectApps, and lowlight/highlight (2026-04-20):
//   - First-load JS (app.js + statically imported chunks): 611,138 B raw / 194,416 B gzip (+10% ceiling = 213,858 B)
//   - app.css:                                              173,603 B raw /  39,839 B gzip (+10% ceiling =  43,823 B)
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { DEFAULT_UI_DIR, readUiManifest } from "../src/web/static.ts";

export const MEASURED_FIRST_LOAD_JS_GZIP = 194_416;
export const MEASURED_CSS_GZIP = 39_839;
/** Ceiling = measured + 10% (rounded up via exact integer division). */
export const MAX_FIRST_LOAD_JS_GZIP = Math.floor((MEASURED_FIRST_LOAD_JS_GZIP * 11 + 9) / 10); // 213,858 B
export const MAX_CSS_GZIP = Math.floor((MEASURED_CSS_GZIP * 11 + 9) / 10); // 43,823 B

function parseArg(args: readonly string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 ? args[idx + 1] : undefined;
}

function parseCeiling(raw: string | undefined, fallback: number, name: string): number {
	if (raw === undefined) return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		throw new Error(`Invalid ${name} ceiling: ${raw}`);
	}
	return Math.floor(value);
}

export async function runUiBudget(
	args: readonly string[] = process.argv.slice(2),
): Promise<number> {
	const uiDir = path.resolve(parseArg(args, "--dir") ?? DEFAULT_UI_DIR);
	const maxJsGzip = parseCeiling(
		parseArg(args, "--max-js-gzip") ?? process.env.UI_BUDGET_JS_GZIP,
		MAX_FIRST_LOAD_JS_GZIP,
		"JS",
	);
	const maxCssGzip = parseCeiling(
		parseArg(args, "--max-css-gzip") ?? process.env.UI_BUDGET_CSS_GZIP,
		MAX_CSS_GZIP,
		"CSS",
	);

	const manifest = await readUiManifest(uiDir);
	if (manifest.firstLoad.length === 0) {
		console.error(`UI budget: no first-load entries found in ${uiDir} (run \`npm run build:ui\`)`);
		return 1;
	}

	let firstLoadRaw = 0;
	let firstLoadGzip = 0;
	for (const file of manifest.firstLoad) {
		const bytes = readFileSync(path.join(uiDir, file));
		const gz = gzipSync(bytes).length;
		firstLoadRaw += bytes.length;
		firstLoadGzip += gz;
		console.log(
			`  ${file.padEnd(32)} ${String(bytes.length).padStart(7)} B raw  ${String(gz).padStart(7)} B gzip`,
		);
	}

	const cssBytes = readFileSync(path.join(uiDir, "app.css"));
	const cssGzip = gzipSync(cssBytes).length;

	console.log(
		`First-load JS: ${firstLoadRaw} B raw / ${firstLoadGzip} B gzip (ceiling: ${maxJsGzip} B)`,
	);
	console.log(
		`app.css:       ${cssBytes.length} B raw / ${cssGzip} B gzip (ceiling: ${maxCssGzip} B)`,
	);

	let over = false;
	if (firstLoadGzip > maxJsGzip) {
		console.error(
			`FAIL: first-load JS gzip (${firstLoadGzip} B) exceeds ceiling (${maxJsGzip} B) by ${firstLoadGzip - maxJsGzip} B`,
		);
		over = true;
	}
	if (cssGzip > maxCssGzip) {
		console.error(
			`FAIL: app.css gzip (${cssGzip} B) exceeds ceiling (${maxCssGzip} B) by ${cssGzip - maxCssGzip} B`,
		);
		over = true;
	}
	return over ? 1 : 0;
}

// argv[1] keeps a symlinked path (macOS /tmp) while import.meta.url is resolved; compare real paths or the gate silently skips.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exit(await runUiBudget());
}
