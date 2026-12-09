// S1 probe 2: RealFSProvider mount at /workspace under krun with a writable raw root disk.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureGuestAssets, RealFSProvider, VM } from "@earendil-works/gondolin";

const cache = new URL("./vm-cache/", import.meta.url).pathname;
mkdirSync(cache, { recursive: true });
const rawDisk = path.join(cache, "probe-root.raw");
if (!existsSync(rawDisk)) copyFileSync((await ensureGuestAssets()).rootfsPath, rawDisk);

const hostDir = mkdtempSync(path.join(os.tmpdir(), "s1-vfs-"));
writeFileSync(path.join(hostDir, "host.txt"), "from-host\n");
const t0 = performance.now();
const vm = await VM.create({
  sandbox: { vmm: "krun", rootDiskPath: rawDisk, rootDiskFormat: "raw" },
  vfs: { mounts: { "/workspace": new RealFSProvider(hostDir) } },
  sessionLabel: "s1-vfs-probe",
});
try {
  await vm.exec("true");
  console.log(`boot-to-ready ms=${Math.round(performance.now() - t0)}`);
  const ls = await vm.exec("ls -la /workspace && cat /workspace/host.txt");
  console.log("ls/cat:", JSON.stringify(ls.stdout));
  const w = await vm.exec('echo from-guest > /workspace/guest.txt && cat /workspace/guest.txt');
  console.log("write:", JSON.stringify(w.stdout), "exit", w.exitCode);
  console.log("host sees:", JSON.stringify(readFileSync(path.join(hostDir, "guest.txt"), "utf8")));
  const bash = await vm.exec("command -v bash || echo NO_BASH");
  console.log("bash:", JSON.stringify(bash.stdout.trim()));
  const mount = await vm.exec("mount | grep -i workspace || cat /proc/mounts | head -8");
  console.log("mounts:", JSON.stringify(mount.stdout));
} finally {
  await vm.close();
  rmSync(hostDir, { recursive: true, force: true });
}
console.log("vfs probe ok");
