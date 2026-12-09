// S1 point 1: krun boot timings.
//   node boot-timing.mjs cold   — moves the gondolin image cache aside, re-downloads
//                                 (~330 MB, approved for the spike), boots once.
//   node boot-timing.mjs warm   — boots with the cache in place (default).
// Boot time = VM.create() + first `vm.exec("true")` completion (guest ready, VFS mounted).
import { existsSync, mkdirSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { VM, ensureGuestAssets } from "@earendil-works/gondolin";

const mode = process.argv[2] ?? "warm";
const cache = path.join(os.homedir(), ".cache", "gondolin", "images");
const aside = `${cache}.s1-bak`;

if (mode === "cold") {
	if (existsSync(cache)) {
		if (existsSync(aside)) throw new Error(`${aside} already exists; remove it first`);
		renameSync(cache, aside);
		console.log(`moved image cache to ${aside}`);
	}
}

const tDownload0 = performance.now();
const assets = await ensureGuestAssets();
const downloadMs = Math.round(performance.now() - tDownload0);
console.log(`assets ready in ${downloadMs} ms (0 ms = already cached): ${assets.rootfsPath}`);

const t0 = performance.now();
const vm = await VM.create({
	sandbox: { vmm: "krun" },
	rootfs: { mode: "readonly" },
	sessionLabel: "s1-boot-timing",
});
const createdMs = Math.round(performance.now() - t0);
const t1 = performance.now();
const r = await vm.exec("true");
const readyMs = Math.round(performance.now() - t1);
console.log(
	`boot (${mode}): VM.create ${createdMs} ms + first exec ${readyMs} ms = ${createdMs + readyMs} ms to ready (exit ${r.exitCode})`,
);
const t2 = performance.now();
const r2 = await vm.exec("uname -a");
console.log(`first command: ${Math.round(performance.now() - t2)} ms: ${r2.stdout.trim()}`);
const t3 = performance.now();
await vm.close();
console.log(`close: ${Math.round(performance.now() - t3)} ms`);
