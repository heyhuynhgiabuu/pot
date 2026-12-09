// S1 probe 1: can gondolin 0.14.0 boot a krun VM without QEMU installed?
// The default rootfs mode "cow" needs qemu-img; try (a) readonly rootfs, (b) explicit raw root disk.
import { performance } from "node:perf_hooks";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { VM } from "@earendil-works/gondolin";

const mode = process.argv[2] ?? "readonly";
const cache = new URL("./vm-cache/", import.meta.url).pathname;
mkdirSync(cache, { recursive: true });
const rawDisk = path.join(cache, "root-disk.raw");

const t0 = performance.now();
const options = {
  sandbox: { vmm: "krun" },
  sessionLabel: "s1-probe",
};
if (mode === "readonly") {
  options.rootfs = { mode: "readonly" };
} else if (mode === "raw") {
  // A raw copy of the base rootfs as the writable root disk: no qemu-img anywhere.
  if (!existsSync(rawDisk)) {
    const { ensureGuestAssets } = await import("@earendil-works/gondolin");
    const assets = await ensureGuestAssets();
    copyFileSync(assets.rootfsPath, rawDisk);
  }
  options.sandbox.rootDiskPath = rawDisk;
  options.sandbox.rootDiskFormat = "raw";
}
const vm = await VM.create(options);
const t1 = performance.now();
const r = await vm.exec("uname -a && cat /etc/alpine-release && id");
const t2 = performance.now();
console.log(`mode=${mode} bootMs=${Math.round(t1 - t0)} execMs=${Math.round(t2 - t1)}`);
console.log(r.stdout.trim());
await vm.close();
console.log("closed ok");
