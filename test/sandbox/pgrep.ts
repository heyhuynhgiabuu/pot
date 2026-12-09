// Test-only pgrep helpers for the sandbox VM tests' orphan checks. pgrep patterns are extended
// regular expressions, so needles are escaped; a pgrep failure is reported as null (unknown),
// never as "nothing matched".
import { execFileSync } from "node:child_process";

function pgrepPattern(needle: string): string {
	return needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pgrep(args: readonly string[]): number[] | null {
	try {
		const out = execFileSync("pgrep", args, { encoding: "utf8" });
		return out.split("\n").filter(Boolean).map(Number);
	} catch (error) {
		const err = error as { status?: number; code?: number | string };
		if (err.status === 1 || err.code === 1) return []; // pgrep's "no processes matched"
		return null;
	}
}

/** Pids whose command line contains `needle`; [] when none matched; null when pgrep failed. */
export function pgrepPidsSync(needle: string): number[] | null {
	return pgrep(["-f", pgrepPattern(needle)]);
}

/** Direct children of `pid` (pgrep -P); [] when none; null when pgrep failed. */
export function childPidsSync(pid: number): number[] | null {
	return pgrep(["-P", String(pid)]);
}

/** Whether `pid` is alive (EPERM counts: the process exists but is not ours). */
export function pidAliveSync(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}
