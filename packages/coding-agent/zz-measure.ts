
import { spawn, spawnSync } from "node:child_process";
import { createLocalBashOperations } from "./src/core/tools/bash.ts";
import { getShellConfig, killTrackedDetachedChildren, killWindowsProcessTree } from "./src/utils/shell.ts";
const win = process.platform === "win32"; const how = process.argv[2];
const count = () => Number((win ? spawnSync("powershell.exe", ["-NoProfile", "-Command", "@(Get-Process ping -ErrorAction SilentlyContinue).Count"]) : spawnSync("pgrep", ["-fc", "^sleep 9483"])).stdout.toString().trim());
const med = (v: number[]) => v.sort((a, b) => a - b)[v.length >> 1]!.toFixed(1);
if (how === "quit") {
  const run = (cmd: string) => { const p = Promise.withResolvers<void>(); void createLocalBashOperations().exec(cmd, process.cwd(), { onData: (d: Buffer) => { if (d.toString().includes("ready")) p.resolve(); } } as any).catch(() => {}); return p.promise; };
  await run(win ? "ping -n 1000 127.0.0.1 >/dev/null & echo ready; wait" : "sleep 9483 & echo ready; wait");
  const t = performance.now(); killTrackedDetachedChildren(); const took = performance.now() - t; await Bun.sleep(1500); console.log(`MEASURE quit first-call ${took.toFixed(1)} ms left ${count()}`);
  if (win) { const c = spawn("ping", ["-n", "1000", "127.0.0.1"], { stdio: "ignore" }); await Bun.sleep(300); const u = performance.now(); killWindowsProcessTree(c.pid!); console.log(`MEASURE listing-way ${(performance.now() - u).toFixed(1)} ms`); }
} else {
  const shells: [string, string][] = []; for (const mode of ["auto", "installed"]) { process.env.SENPI_WINDOWS_SHELL = mode; shells.push([mode, getShellConfig().shell]); }
  for (const [n, c] of [["empty", "true"], ["grep -rn", "grep -rn spawn src/utils >/dev/null"], ["100 small tools", "for i in $(seq 100); do basename /a/$i >/dev/null; done"], ["sed awk sort", "cat src/utils/*.ts | sed s/const/let/ | awk '{print NF}' | sort -n | tail -1"]] as const) {
    const t: Record<string, number[]> = { auto: [], installed: [] }; for (let i = 0; i < 15; i++) for (const [m, s] of i % 2 ? shells : [...shells].reverse()) { const a = performance.now(); spawnSync(s, ["-c", c], { stdio: "ignore" }); t[m]!.push(performance.now() - a); }
    console.log(`MEASURE ${n}: omp-first ${med(t.auto!)} ms, installed ${med(t.installed!)} ms`);
  }
  console.log("MEASURE shells", JSON.stringify(shells));
}
process.exit(0);
