// Builds the browser UI: web/src/main.tsx → <out>/app.js (+ chunks/*.js + .map + ui-manifest.json), web/app.css and
// the web/styles/*.css it imports → one <out>/app.css, web/index.html → <out>/, plus the PWA files (manifest, sw.js,
// offline.html, generated icons).
// `npm run build:ui` writes ./dist/ui; the server serves UI_FILES plus chunks listed in ui-manifest.json (src/web/static.ts).
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BuildContext,
	type BuildOptions,
	build,
	context,
	type Metafile,
	type Plugin,
} from "esbuild";
import { gitShortCommit } from "../src/core/version.ts";
import { DEFAULT_UI_DIR, UI_MANIFEST_FILE, type UiManifest } from "../src/web/static.ts";
import { ICON_SPECS, renderIcon } from "./pwa-icons.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.join(root, "web");
const staticFiles = [
	"index.html",
	"manifest.webmanifest",
	"sw.js",
	"offline.html",
	"voice-worklet.js",
];

function manifestFromMetafile(outDir: string, metafile: Metafile): UiManifest {
	const resolvedOut = path.resolve(outDir);
	const byResolved = new Map<string, { rel: string; output: Metafile["outputs"][string] }>();
	for (const [key, output] of Object.entries(metafile.outputs)) {
		const abs = path.resolve(key);
		const rel = path.relative(resolvedOut, abs).split(path.sep).join("/");
		byResolved.set(abs, { rel, output });
	}
	const chunks: string[] = [];
	let entryAbs: string | undefined;
	for (const [abs, info] of byResolved) {
		if (info.rel === "app.js") entryAbs = abs;
		if (
			info.rel.startsWith("chunks/") &&
			(info.rel.endsWith(".js") || info.rel.endsWith(".js.map"))
		) {
			chunks.push(info.rel);
		}
	}
	chunks.sort();

	// First-load JS = entry + statically imported chunks (exclude dynamic imports).
	const firstLoad: string[] = [];
	if (entryAbs) {
		const seen = new Set<string>();
		const queue = [entryAbs];
		while (queue.length > 0) {
			const cur = queue.shift();
			if (!cur || seen.has(cur)) continue;
			seen.add(cur);
			const info = byResolved.get(cur);
			if (!info) continue;
			if (info.rel === "app.js" || (info.rel.startsWith("chunks/") && info.rel.endsWith(".js"))) {
				firstLoad.push(info.rel);
			}
			for (const imp of info.output.imports) {
				if (imp.kind === "import-statement") queue.push(path.resolve(imp.path));
			}
		}
	}
	const rest = firstLoad.filter((f) => f !== "app.js").sort();
	return {
		chunks,
		firstLoad: firstLoad.includes("app.js") ? ["app.js", ...rest] : rest,
	};
}

function manifestPlugin(
	outDir: string,
	onManifest?: (manifest: UiManifest, metafile: Metafile) => void,
): Plugin {
	return {
		name: "ui-manifest",
		setup(pluginBuild) {
			pluginBuild.onEnd((result) => {
				if (result.errors.length > 0 || !result.metafile) return;
				const manifest = manifestFromMetafile(outDir, result.metafile);
				mkdirSync(outDir, { recursive: true });
				const target = path.join(outDir, UI_MANIFEST_FILE);
				const temp = path.join(outDir, `.${UI_MANIFEST_FILE}.${process.pid}.${Date.now()}.tmp`);
				writeFileSync(temp, `${JSON.stringify(manifest, null, "\t")}\n`);
				renameSync(temp, target);
				onManifest?.(manifest, result.metafile);
			});
		},
	};
}

/** Build a clean, production UI directory. */
export async function buildUi(
	outDir: string = DEFAULT_UI_DIR,
): Promise<{ files: string[]; manifest: UiManifest; metafile?: Metafile }> {
	rmSync(outDir, { recursive: true, force: true });
	let manifest: UiManifest = { chunks: [], firstLoad: [] };
	let appMetafile: Metafile | undefined;
	for (const options of uiBuilds(outDir, false, (next, meta) => {
		manifest = next;
		appMetafile = meta;
	})) {
		await build(options);
	}
	writeIcons(outDir);
	return {
		files: [
			"appearance.js",
			"signin.js",
			"signin.css",
			"app.js",
			"app.js.map",
			...manifest.chunks,
			UI_MANIFEST_FILE,
			"app.css",
			...staticFiles,
			...Object.keys(ICON_SPECS),
		],
		manifest,
		metafile: appMetafile,
	};
}

/** Bundle web/app.css and the web/styles files it imports into one stylesheet at `outfile` (for file:// checks). */
export async function buildUiCss(outfile: string): Promise<void> {
	await build({
		entryPoints: [path.join(web, "app.css")],
		outfile,
		bundle: true,
		absWorkingDir: root,
		logLevel: "warning",
	});
}

/** Build once, then watch the UI modules and static files. Returns a disposer for all watchers. */
export async function watchUi(outDir: string): Promise<() => Promise<void>> {
	const contexts: BuildContext[] = [];
	const stop = async () => {
		await Promise.all(contexts.map((ctx) => ctx.dispose()));
	};
	try {
		for (const options of uiBuilds(outDir, true)) contexts.push(await context(options));
		await Promise.all(contexts.map((ctx) => ctx.rebuild()));
		writeIcons(outDir);
		await Promise.all(contexts.map((ctx) => ctx.watch()));
		return stop;
	} catch (error) {
		await stop();
		throw error;
	}
}

function uiBuilds(
	outDir: string,
	dev: boolean,
	onManifest?: (manifest: UiManifest, metafile: Metafile) => void,
): BuildOptions[] {
	const commit = gitShortCommit(root) ?? "";
	return [
		{
			entryPoints: { app: path.join(web, "src", "main.tsx") },
			outdir: outDir,
			splitting: true,
			chunkNames: "chunks/[name]-[hash]",
			bundle: true,
			minify: !dev,
			sourcemap: true,
			target: "es2022",
			format: "esm",
			platform: "browser",
			jsx: "automatic",
			tsconfig: path.join(web, "tsconfig.json"),
			define: {
				"process.env.NODE_ENV": '"production"',
				__PI_BOT_DEV__: String(dev),
				__PI_BOT_COMMIT__: JSON.stringify(commit),
			},
			legalComments: "none",
			metafile: true,
			logLevel: dev ? "info" : "warning",
			plugins: [manifestPlugin(outDir, onManifest)],
		},
		{
			entryPoints: [path.join(web, "src", "appearance-boot.ts")],
			outfile: path.join(outDir, "appearance.js"),
			bundle: true,
			minify: !dev,
			target: "es2022",
			format: "iife",
		},
		{
			entryPoints: [path.join(web, "src", "signin.ts")],
			outfile: path.join(outDir, "signin.js"),
			bundle: true,
			minify: !dev,
			target: "es2022",
			format: "iife",
		},
		{
			entryPoints: [path.join(web, "signin.css")],
			outfile: path.join(outDir, "signin.css"),
			bundle: true,
			minify: !dev,
			logLevel: dev ? "info" : "warning",
		},
		{
			entryPoints: [path.join(web, "app.css")],
			outdir: outDir,
			bundle: true,
			minify: !dev,
			logLevel: dev ? "info" : "warning",
		},
		{
			entryPoints: staticFiles.map((file) => path.join(web, file)),
			outdir: outDir,
			loader: { ".html": "copy", ".webmanifest": "copy", ".js": "copy" },
		},
	];
}

function writeIcons(outDir: string) {
	mkdirSync(outDir, { recursive: true });
	for (const [file, spec] of Object.entries(ICON_SPECS)) {
		writeFileSync(path.join(outDir, file), renderIcon(spec));
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const { files } = await buildUi();
	const { statSync } = await import("node:fs");
	for (const file of files) {
		console.log(
			`${String(statSync(path.join(DEFAULT_UI_DIR, file)).size).padStart(8)}  dist/ui/${file}`,
		);
	}
}
