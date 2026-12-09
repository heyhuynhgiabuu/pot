// Runs the test suite or a list of test files/globs with Node's process isolation and deadlines. Before running, checks
// that every `test/**/*.test.ts` file starts with a `//` comment line saying what it pins (scripts/test-map.ts reads the
// same header, so `node scripts/test-map.ts <pattern>` is how a failing file gets described).
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { readTestFile, testFiles } from "./test-map.ts";

const files = process.argv.slice(2);

/** Test files that do not start with a `//` header line, as `path` lines for one error message. */
function filesWithoutHeader(): string[] {
	return testFiles()
		.map((file) => readTestFile(file))
		.filter((file) => file.header === undefined)
		.map((file) => file.path);
}

const missing = filesWithoutHeader();
if (missing.length > 0) {
	console.error(
		`every test file must start with a // comment line saying what it pins:\n${missing.join("\n")}`,
	);
	process.exit(1);
}

const vmTests = process.env.PI_BOT_VM_TESTS === "1";
const concurrency = vmTests ? 1 : Math.min(4, availableParallelism());
// Node applies this timeout to each isolated file too, covering leaked handles and blocked test loops.
// A VM file can run two 15-minute boot/egress tests sequentially.
const timeout = vmTests ? 1_900_000 : 120_000;
const result = spawnSync(
	process.execPath,
	[
		"--test",
		`--test-concurrency=${concurrency}`,
		`--test-timeout=${timeout}`,
		"--",
		...(files.length === 0 ? ["test/**/*.test.ts"] : files),
	],
	{ stdio: "inherit" },
);
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
