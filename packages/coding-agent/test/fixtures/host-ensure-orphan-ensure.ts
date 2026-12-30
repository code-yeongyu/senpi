import { join } from "node:path";
import { ensureHost } from "../../src/modes/rpc/host-ensure.ts";

const payload = JSON.parse(process.argv[2]) as {
	agentDir: string;
	socket: string;
	mode: string;
	env: Record<string, string>;
	hostArgs: string[];
};
const entry = join(import.meta.dirname, "..", "..", "src", "modes", "rpc", "host-lifecycle.ts");
const block = () => new Promise<void>(() => {});
const ready = () => {
	process.stdout.write("READY\n");
};
const tests: NonNullable<Parameters<typeof ensureHost>[0]["_test"]> = {
	readinessTimeoutMs: 60_000,
	launch: (args: readonly string[]) => ({ command: process.execPath, args: [entry, ...args], reportsStartup: true }),
	...(payload.mode === "before-start-time"
		? {
				readProcessStartTime: async () => {
					ready();
					await block();
					return undefined;
				},
			}
		: {}),
	...(payload.mode === "before-pid-file"
		? {
				beforePidFileWrite: async () => {
					ready();
					await block();
				},
			}
		: {}),
};
try {
	const host = await ensureHost({
		socket: payload.socket,
		agentDir: payload.agentDir,
		policy: { idleExitMs: 600_000 },
		hostArgs: payload.hostArgs,
		env: payload.env,
		_test: tests,
	});
	host.release();
	process.stdout.write(`RESULT ${JSON.stringify({ pid: host.pid, reused: host.reused })}\n`);
} catch (error) {
	process.stdout.write(`ENSURE_ERROR ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
