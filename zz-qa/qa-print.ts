// senpi#10202 on a real PC: a program left with & that prints. Run by qa-ship.ps1.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { getBashShellConfig, getBundledShellConfig } from "@earendil-works/pi-agent-core/node";
import { createLocalShellOperations } from "./src/core/tools/bash.ts"; import { killTrackedDetachedChildren } from "./src/utils/shell.ts";
const [exe, kind] = process.argv.slice(2) as [string, string]; const node = process.env.QA_NODE!; const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const one = async (name: string, make: (alive: string) => string, wanted: string) => {
	const dir = mkdtempSync(join(tmpdir(), "qa-print-")), alive = join(dir, "alive").replaceAll("\\", "/"); writeFileSync(alive + ".cjs", PROGRAM(alive)); let out = ""; const from = performance.now();
	const config = kind === "bundled" ? getBundledShellConfig(exe) : getBashShellConfig(exe);
	const answer = await createLocalShellOperations("bash", () => ({ ...config, kind: "bash" as const })).exec(make(alive), dir, { onData: (d) => (out += d), timeout: 6 }).then((r) => "exit " + r.exitCode, (e: Error) => e.message);
	const ms = Math.round(performance.now() - from), told = out; const n = () => (existsSync(alive) ? readFileSync(alive, "utf8").length : 0);
	await wait(1500); const a = n(); await wait(1200); const runsOn = n() > a; const late = out !== told; killTrackedDetachedChildren(); await wait(1500); const b = n(); await wait(700); const ended = n() === b;
	const said = out.includes("still printing"), wantsNote = !name.startsWith("first line"); const good = said === wantsNote && answer === "exit 7" && out.replaceAll("\r","").includes(wanted) && ms < 3000 && runsOn && !late && ended; if (!good) failed++;
	console.log((good ? "PASS " : "FAIL ") + kind.padEnd(8) + name.padEnd(26) + JSON.stringify({ answer, ms, said, own: out.replaceAll("\r","").includes(wanted), bytes: out.length, runsOn, late, ended, beats: n() }) + (good ? "" : " OUT " + JSON.stringify(out.slice(0, 500)))); };
const P = (alive: string, ms: number) => '"' + node + '" "' + alive + '.cjs" ' + ms;
const PROGRAM = (alive: string) => "const f=require('fs'),beat=()=>f.appendFileSync(" + JSON.stringify(alive) + ",'x');setTimeout(()=>process.exit(),20000);if(process.argv[2]==='fast'){setInterval(beat,50);const w=()=>process.stdout.write('y'.repeat(5000),()=>setImmediate(w));w()}else setInterval(()=>{console.log(Date.now());beat()},Number(process.argv[2]));";
await one("prints every 50 ms", (a) => P(a, 50) + " &\necho up; exit 7", "up");
await one("first line after 900 ms", (a) => P(a, 900) + " &\necho up; exit 7", "up");
await one("loop in the shell", (a) => "while :; do echo tick; printf x >>'" + a + "'; sleep 0.1; done &\necho up; exit 7", "up");
await one("as fast as it can", (a) => '"' + node + '" "' + a + '.cjs" fast &\necho up; exit 7', "up");
await one("230 KB of its own", (a) => P(a, 50) + " &\nseq 1 40000; echo LAST; exit 7", "39999\n40000\nLAST");
console.log("QA " + kind + (failed ? " " + failed + " FAILED" : " ALL PASS")); process.exit(failed ? 1 : 0);
