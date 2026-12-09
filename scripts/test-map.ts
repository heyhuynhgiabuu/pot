// Test map: prints each test file's header comment and the names of its `test()`/`it()` cases, so a change can be
// pointed at the files that pin the behaviour it touches.
// Usage: node scripts/test-map.ts [pattern] — the pattern is a case-insensitive substring of a file's path, its header
// or a case name; without one every test file is printed. `scripts/test.ts` imports `testFiles`/`readTestFile` to
// enforce the header (a test file must start with a `//` line saying what it pins).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** One test file as the map reports it. */
export type TestFile = {
	/** Path relative to the repository root, e.g. `test/web/api.test.ts`. */
	path: string;
	/** The leading `//` comment block (the header a test file must have), or `undefined` when it starts otherwise. */
	header?: string;
	/** Names of the file's `test()`/`it()` calls, in source order. */
	cases: string[];
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// `test("name"`, `it('name'`, a name on the next line, `test.skip("name"`: the name is the first argument, a string or
// a template literal. The `^[ \t]*` anchor keeps a call that some text or comment precedes out of the map.
const CASE_CALL = /^[ \t]*(?:test|it)(?:\.[a-z]+)?\(/gm;
const NAME_ARGUMENT =
	/^[ \t\r\n]*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`)/;

/** Every `.test.ts` file under `test/`, relative to `root` and sorted. */
export function testFiles(root: string = ROOT): string[] {
	return readdirSync(path.join(root, "test"), { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
		.map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
		.sort();
}

/** Read one test file (relative to `root`): its header comment, when it has one, and its case names. */
export function readTestFile(file: string, root: string = ROOT): TestFile {
	const source = readFileSync(path.join(root, file), "utf8");
	const lines = source.split("\n");
	const header: string[] = [];
	for (const line of lines) {
		if (!line.trim().startsWith("//")) break;
		header.push(line.trim());
	}
	const cases = [...source.matchAll(CASE_CALL)].map((match) => {
		// A computed name (`test(point === "a" ? "x" : "y", …)`) is reported as such, not dropped or guessed at.
		const name = NAME_ARGUMENT.exec(source.slice((match.index ?? 0) + match[0].length)) ?? [];
		return name[1] ?? name[2] ?? name[3] ?? "(computed name)";
	});
	return { path: file, ...(header.length > 0 ? { header: header.join("\n") } : {}), cases };
}

/** A file's cases when the pattern names the file, its header or one of them; `undefined` (no match) otherwise. */
function matchingCases(file: TestFile, pattern: string): string[] | undefined {
	const needle = pattern.toLowerCase();
	if (file.header?.toLowerCase().includes(needle)) return file.cases;
	if (file.path.toLowerCase().includes(needle)) return file.cases;
	const named = file.cases.filter((name) => name.toLowerCase().includes(needle));
	return named.length > 0 ? named : undefined;
}

function print(file: TestFile, cases: string[]): void {
	console.log(file.path);
	for (const line of (file.header ?? "(no header)").split("\n")) console.log(`  ${line}`);
	for (const name of cases) console.log(`  - ${name}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const pattern = process.argv[2];
	let listed = 0;
	for (const file of testFiles().map((entry) => readTestFile(entry))) {
		const cases = pattern === undefined ? file.cases : matchingCases(file, pattern);
		if (cases === undefined) continue;
		print(file, cases);
		listed += 1;
	}
	if (pattern !== undefined && listed === 0) {
		console.error(`no test file, header or case matches ${JSON.stringify(pattern)}`);
		process.exitCode = 1;
	}
}
