// Import-direction rules, run by `npm run check`: the layers around `src/shared/` are enforced here rather than by a
// linter because one of them must tell a type import from a value import.
//
// The four rules, and why each exists:
//  (a) `src/shared/` is the code the server AND the browser bundle both run. It must stay pure: no `node:*`, no package,
//      nothing outside `src/shared/` — so the bundle can never pull in a module that needs Node.
//  (b) `src/sandbox/` is the VM side: it owns the guest, so it may not reach into `src/core/` (the pi-bot process) or
//      `src/web/` (the HTTP surface). It only goes through `lib.ts`'s seam.
//  (c) `src/core/` is the server core: `src/web/` imports it, never the other way round.
//  (d) `web/src/` is bundled for the browser: it may import `src/shared/` and it may import a TYPE from anywhere in the
//      repo (`import type` is erased at build time), but a VALUE import from code outside `src/shared/` would put server
//      modules in the bundle. A data file (`package.json`) is not code and may be imported for its values.
//
// An import whose target cannot be resolved is a violation, never a pass: `import(prefix + name)` in `src/shared/` would
// load anything at runtime, and "we could not tell what it loads" is not the same as "it loads something safe".
//
// Why a script and not biome's `noRestrictedImports` (tried first, @biomejs/biome 2.6.8): its options are gitignore-style
// `group` patterns plus `importNamePattern`, with no way to exempt an `import type` — a scratch file proved it flags
// `import type { X } from "../../src/core/y.ts"`, which rule (d) must allow. Its patterns also cannot resolve a relative
// specifier, so "anything outside src/shared" (rule a) and "../core" reached through a path that leaves and re-enters the
// tree cannot be stated exactly. This script resolves every specifier to a repo path and reads the import's kind from the
// TypeScript AST, so a comment or a string that looks like an import is not one.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** One enforcement rule: the files it covers and the sentence a violation prints. */
type Rule = {
	/** Short name printed with each violation, e.g. `(a)`. */
	id: string;
	/** The message a violation of this rule prints. */
	message: string;
	/** Whether `source` (a repo path) is a file this rule applies to. */
	covers: (source: string) => boolean;
	/** Whether the resolved import is a violation. */
	check: (input: ResolvedImport) => boolean;
};

/** One import of one file, as the rules see it. */
type ResolvedImport = {
	/** The file doing the importing, relative to the repository root. */
	source: string;
	/** The specifier exactly as written. */
	specifier: string;
	/** Whether the import is erased before the build (an `import type` or an all-`type` clause). */
	typeOnly: boolean;
	/** True for `node:*` specifiers. */
	nodeBuiltin: boolean;
	/** Whether the target is a data file on disk, so the bundle may import it for its values (see `isDataFile`). */
	dataFile: boolean;
	/** The imported file relative to the repository root, or `undefined` for a package or a `node:*` module. */
	target: string | undefined;
	/**
	 * True when the specifier itself is not known: today only a dynamic `import()` whose argument is not a string literal,
	 * e.g. `import(name)`. It loads a module at runtime and no rule can tell which, so every rule treats it as a violation.
	 */
	unresolvable: boolean;
};

/** Repo-relative paths of the layers this file cares about. */
const SHARED = "src/shared/";
const CORE = "src/core/";
const SANDBOX = "src/sandbox/";
const SERVER_WEB = "src/web/";
const BROWSER = "web/src/";

/** Extensions esbuild reads as data. `.json` is its only JSON loader; there is no `.jsonc` one. */
const DATA_EXTENSIONS = [".json"];

/**
 * Whether `target` (a repo path) is a data file the bundle may import: the NAME has a data extension AND the path really
 * is a regular file on disk. The stat is what makes the exemption true rather than nominal — a directory called
 * `smuggle.json/` holding `index.ts` is code, and a `x.json` symlink to a `.ts` file is code too, so both stay violations.
 * `lstatSync` does not follow the link, so a symlink fails `isFile()`. A path that does not exist is not known to be data.
 */
function isDataFile(root: string, target: string): boolean {
	if (!DATA_EXTENSIONS.some((extension) => target.toLowerCase().endsWith(extension))) return false;
	try {
		return lstatSync(path.join(root, target)).isFile();
	} catch {
		return false;
	}
}

/** The four rules, in the order their messages print. */
const RULES: readonly Rule[] = [
	{
		id: "(a)",
		message:
			"src/shared/ is code the server and the browser bundle share: import nothing from node:*, no package, and nothing outside src/shared/",
		covers: (source) => source.startsWith(SHARED),
		check: ({ nodeBuiltin, target, unresolvable }) =>
			unresolvable || nodeBuiltin || target === undefined || !target.startsWith(SHARED),
	},
	{
		id: "(b)",
		message:
			"src/sandbox/ must not import src/core/ or src/web/: it reaches the host only through lib.ts",
		covers: (source) => source.startsWith(SANDBOX),
		check: ({ target, unresolvable }) =>
			unresolvable ||
			(target !== undefined && (target.startsWith(CORE) || target.startsWith(SERVER_WEB))),
	},
	{
		id: "(c)",
		message:
			"src/core/ must not import src/web/: src/web/ imports the core, never the other way round",
		covers: (source) => source.startsWith(CORE),
		check: ({ target, unresolvable }) => unresolvable || target?.startsWith(SERVER_WEB) === true,
	},
	{
		id: "(d)",
		message:
			"web/src/ is bundled for the browser: import values from src/shared/ only (a TYPE import from other code is fine, and so is a data file such as package.json)",
		covers: (source) => source.startsWith(BROWSER),
		check: ({ target, typeOnly, unresolvable, dataFile }) =>
			unresolvable ||
			(!typeOnly &&
				target !== undefined &&
				!target.startsWith(SHARED) &&
				!target.startsWith(BROWSER) &&
				!dataFile),
	},
];

/** Why one import broke one rule. */
export type ImportViolation = {
	/** File relative to the repository root, e.g. `src/shared/x.ts`. */
	file: string;
	/** 1-based line of the import. */
	line: number;
	/** The specifier as written. */
	specifier: string;
	/** The rule's id, e.g. `(d)`. */
	rule: string;
	/** The rule's sentence. */
	message: string;
};

/**
 * Every `.ts`/`.tsx` file under `src` and `web/src`, relative to `root` with `/` separators, sorted. `node_modules` is not
 * walked, and `dist` is not under either tree.
 */
function sourceFiles(root: string): string[] {
	const files: string[] = [];
	for (const dir of ["src", path.join("web", "src")]) {
		const start = path.join(root, dir);
		// A scratch tree in a test may hold only one of the two layers.
		if (!existsSync(start)) continue;
		for (const entry of readdirSync(start, { recursive: true, withFileTypes: true })) {
			if (!entry.isFile()) continue;
			if (!/\.tsx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
			files.push(
				path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
			);
		}
	}
	return files.sort();
}

/** The imports and re-exports of one file: specifier, 1-based line, whether the build erases it, and whether it is known. */
function importsOf(
	source: string,
	file: string,
): { specifier: string; line: number; typeOnly: boolean; unresolvable: boolean }[] {
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
	const lineOf = (node: ts.Node): number =>
		parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
	const found: { specifier: string; line: number; typeOnly: boolean; unresolvable: boolean }[] = [];
	const add = (node: ts.Node, specifier: string, typeOnly: boolean, unresolvable = false): void => {
		found.push({ specifier, line: lineOf(node), typeOnly, unresolvable });
	};
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
			add(node, node.moduleSpecifier.text, importClauseIsTypeOnly(node.importClause));
		} else if (
			ts.isExportDeclaration(node) &&
			node.moduleSpecifier !== undefined &&
			ts.isStringLiteralLike(node.moduleSpecifier)
		) {
			add(node, node.moduleSpecifier.text, exportDeclarationIsTypeOnly(node));
		} else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
			// `import("x")` is a value import: it loads the module however the caller uses it. A computed argument
			// (`import(name)`) loads a module this check cannot name, which is reported rather than skipped.
			const argument = node.arguments[0];
			if (argument !== undefined && ts.isStringLiteralLike(argument))
				add(node, argument.text, false);
			else add(node, argument === undefined ? "import()" : argument.getText(parsed), false, true);
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	return found;
}

/**
 * Whether an import clause is erased at build time: `import type …`, or a named-only clause whose every name is `type`.
 * A side-effect import (`import "x"`), a default import or a namespace import loads the module.
 */
function importClauseIsTypeOnly(clause: ts.ImportClause | undefined): boolean {
	if (clause === undefined) return false;
	if (clause.isTypeOnly) return true;
	if (clause.name !== undefined) return false;
	const bindings = clause.namedBindings;
	if (bindings === undefined || !ts.isNamedImports(bindings) || bindings.elements.length === 0)
		return false;
	return bindings.elements.every((element) => element.isTypeOnly);
}

/** Whether an `export … from` is erased at build time: `export type …`, or a named re-export of `type` names only. */
function exportDeclarationIsTypeOnly(node: ts.ExportDeclaration): boolean {
	if (node.isTypeOnly) return true;
	const clause = node.exportClause;
	if (clause === undefined || !ts.isNamedExports(clause) || clause.elements.length === 0)
		return false;
	return clause.elements.every((element) => element.isTypeOnly);
}

/** One specifier as the rules see it: `node:*`, a package, or a repo path resolved from the importing file. */
function resolve(
	root: string,
	source: string,
	specifier: string,
	typeOnly: boolean,
	unresolvable: boolean,
): ResolvedImport {
	const nodeBuiltin = specifier.startsWith("node:");
	const relative = specifier.startsWith(".") || specifier.startsWith("/");
	const target =
		!unresolvable && relative
			? path
					.relative(root, path.resolve(root, path.dirname(source), specifier))
					.split(path.sep)
					.join("/")
			: undefined;
	const dataFile = target !== undefined && isDataFile(root, target);
	return { source, specifier, typeOnly, nodeBuiltin, target, dataFile, unresolvable };
}

/** Every rule violation under `root`, sorted by file and line. */
export function checkImports(root: string = ROOT): ImportViolation[] {
	const violations: ImportViolation[] = [];
	for (const file of sourceFiles(root)) {
		const rules = RULES.filter((rule) => rule.covers(file));
		if (rules.length === 0) continue;
		for (const found of importsOf(readFileSync(path.join(root, file), "utf8"), file)) {
			const resolved = resolve(root, file, found.specifier, found.typeOnly, found.unresolvable);
			for (const rule of rules) {
				if (!rule.check(resolved)) continue;
				violations.push({
					file,
					line: found.line,
					specifier: found.specifier,
					rule: rule.id,
					message: rule.message,
				});
			}
		}
	}
	return violations;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const violations = checkImports();
	for (const violation of violations)
		console.error(
			`${violation.file}:${violation.line} ${violation.rule} ${violation.specifier} — ${violation.message}`,
		);
	if (violations.length > 0) {
		console.error(
			`\n${violations.length} import-direction violation(s); see scripts/check-imports.ts`,
		);
		process.exit(1);
	}
	console.log("imports: every layer's direction holds");
}
