// CLI entry point for sandbox host preflight checks (M11), invoked by `scripts/install.sh` before `npm ci`.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { currentHostFacts, evaluatePreflight, type HostFacts } from "./preflight.ts";

/** Runs the sandbox host preflight and writes a plain-English status or error + fix command. */
export function runPreflightCli(
	facts: HostFacts = currentHostFacts(),
	io: { out: (line: string) => void; err: (line: string) => void } = {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	},
): number {
	const result = evaluatePreflight(facts);
	if (result.ok) {
		if (result.sandbox === "off") io.err(`Warning: ${result.message}`);
		else io.out(result.message);
		return 0;
	}
	io.err(`Error: ${result.error}`);
	io.err(`To fix:\n  ${result.fix}`);
	return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = runPreflightCli();
}
