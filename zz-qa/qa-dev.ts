// senpi#10220 on a real PC: the devices that Git Bash has and Windows does not. Run by qa-ship.ps1.
import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { getBashShellConfig, getBundledShellConfig } from "@earendil-works/pi-agent-core/node";
import { createLocalShellOperations } from "./src/core/tools/bash.ts";
const [exe, kind] = process.argv.slice(2) as [string, string]; const cwd = mkdtempSync(join(tmpdir(), "qa-dev-")); let failed = 0;
const config = kind === "bundled" ? getBundledShellConfig(exe) : getBashShellConfig(exe);
const row = async (name: string, command: string, want: string, timeout = 15) => {
	let out = ""; const from = performance.now();
	const answer = await createLocalShellOperations("bash", () => ({ ...config, kind: "bash" as const })).exec(command, cwd, { onData: (d) => { if (out.length < 2000) out += d; }, timeout }).then((r) => "exit " + r.exitCode, (e: Error) => e.message);
	const text = (answer + " " + out.replaceAll("\r", "").trim().replace(/\s+/g, " ")).trim(); const good = text === want; if (!good) failed++;
	console.log("QA " + (good ? "PASS " : "FAIL ") + kind + " " + name + ": " + JSON.stringify({ text: text.slice(0, 160), ms: Math.round(performance.now() - from) })); };
await row("head -c 32 /dev/urandom", "head -c 32 /dev/urandom | wc -c; [ \"$(head -c 32 /dev/urandom | base64)\" != \"$(head -c 32 /dev/urandom | base64)\" ] && echo differ", "exit 0 32 differ");
await row("cp /dev/null <file>", "echo old >f; cp /dev/null f; echo $?; wc -c <f", "exit 0 0 0");
await row("dd if=/dev/zero", "dd if=/dev/zero of=z bs=1M count=10 2>/dev/null; wc -c <z", "exit 0 10485760");
await row("timeout 2 cat /dev/zero", "timeout 2 cat /dev/zero >/dev/null; echo $?", "exit 0 124");
await row("a limit ends cat /dev/urandom", "cat /dev/urandom >/dev/null", "timeout:3", 3);
rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log("QA " + kind + (failed ? " " + failed + " FAILED" : " ALL PASS")); process.exit(failed ? 1 : 0);
