// pi-bot sandbox launcher: the pi-env Connection command. A thin wrapper that starts
// launcher-vm.ts (the VM owner) in its OWN session and process group (`detached: true`), with
// stdin/stdout/stderr inherited, so the daemon protocol flows straight through.
//
// Why: the pi-env Connection runs us in the CLI's terminal process group, so a Ctrl-C (SIGINT
// to the whole foreground group) would otherwise reach the krun runner and kill the VM before
// the harness could abort the in-flight tool call. The VM owner and its runner live in a
// different group, so they are immune to terminal signals.
//
// Teardown is unchanged: the inherited stdin hits EOF when the client closes it or dies
// (even SIGKILLed), and the VM owner then closes the VM by itself. SIGTERM/SIGHUP to this
// wrapper are forwarded as SIGTERM; SIGINT is ignored here (the group got it from the terminal).
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vmOwner = path.join(path.dirname(fileURLToPath(import.meta.url)), "launcher-vm.ts");
const child = spawn(process.execPath, [vmOwner, ...process.argv.slice(2)], {
	stdio: "inherit",
	detached: true,
});

child.on("error", (error) => {
	process.stderr.write(`pi-bot-launcher: cannot start the VM owner: ${error.message}\n`);
	process.exit(2);
});
child.on("exit", (code, signal) => {
	process.exit(code ?? (signal === "SIGTERM" ? 143 : 1));
});

process.on("SIGINT", () => {
	// Ignored: see the header.
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGHUP", () => child.kill("SIGTERM"));
