import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const DIST_MAIN = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
const COMPILE_CACHE_MODULE = new URL("../../src/compile-cache.ts", import.meta.url).href;
const bunAvailable = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;

// RSS right after the flush says little: the system takes freed pages back at its own pace, and a healthy build read 36
// to 59 MiB there. Two values do not depend on that pace: the reclaim shrinks Bun's heap before it returns (by about
// 20 MiB, and by nothing without it), and memory that is really kept is still resident after the deadline.
const RECLAIMED_HEAP_MIB = 10;
const KEPT_CEILING_MIB = 25;

it.skipIf(!bunAvailable || process.platform !== "linux" || !existsSync(DIST_MAIN))(
	"under real Bun, gives the memory of a cold flushStartupCompileCache() back (#9215)",
	{ timeout: 60_000 },
	() => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-bun-cold-flush-9215-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const probe = join(dir, "probe.mjs");
		writeFileSync(
			probe,
			`import { heapStats } from "bun:jsc";
import { enableStartupCompileCache, flushStartupCompileCache } from ${JSON.stringify(COMPILE_CACHE_MODULE)};
const MIB = 1024 * 1024;
await enableStartupCompileCache();
await import(${JSON.stringify(pathToFileURL(DIST_MAIN).href)});
const rssBefore = process.memoryUsage.rss();
const heapBefore = heapStats().heapCapacity;
flushStartupCompileCache();
const heapDropMiB = (heapBefore - heapStats().heapCapacity) / MIB;
const keptMiB = () => (process.memoryUsage.rss() - rssBefore) / MIB;
const deadline = performance.now() + 2000;
while (keptMiB() > ${KEPT_CEILING_MIB} && performance.now() < deadline) await Bun.sleep(20);
console.log(JSON.stringify({ heapDropMiB, keptMiB: keptMiB() }));
`,
		);
		const result = spawnSync("bun", [probe, "-p", "hi"], {
			encoding: "utf8",
			env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: undefined, NODE_COMPILE_CACHE: join(dir, "ncc") },
		});
		expect(result.status, result.stderr).toBe(0);
		const report: { heapDropMiB: number; keptMiB: number } = JSON.parse(
			result.stdout.trim().split("\n").at(-1) ?? "{}",
		);
		expect(report.heapDropMiB).toBeGreaterThanOrEqual(RECLAIMED_HEAP_MIB);
		expect(report.keptMiB).toBeLessThanOrEqual(KEPT_CEILING_MIB);
	},
);
