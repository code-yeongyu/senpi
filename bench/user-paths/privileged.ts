import { BenchError } from "./errors.ts";

/** Runs a shell script as root and returns what it printed. */
export function runAsRoot(purpose: string, script: string): string {
	const shell = ["sh", "-c", script];
	const result = Bun.spawnSync(process.getuid?.() === 0 ? shell : ["sudo", "-n", ...shell]);
	if (!result.success) throw new BenchError(`${purpose} needs root or passwordless sudo: ${result.stderr}`);
	return result.stdout.toString();
}
