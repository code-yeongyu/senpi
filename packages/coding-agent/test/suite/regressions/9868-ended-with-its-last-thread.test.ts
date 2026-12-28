import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { processIsRunning } from "../../../src/utils/process-identity.ts";

const LISTENER = `
const { Worker } = require("node:worker_threads");
for (let index = 0; index < 4; index++) new Worker("globalThis.held = Buffer.alloc(3e7, 1); setInterval(() => {}, 1000)", { eval: true }).once("online", () => ready());
let left = 5;
const ready = () => { if (--left === 0) console.log("up"); };
require("node:net").createServer(() => {}).listen(process.argv[1], ready);
`;

async function accepts(socket: string): Promise<boolean> {
	const connection = createConnection(socket);
	return once(connection, "connect")
		.then(
			() => true,
			() => false,
		)
		.finally(() => connection.destroy());
}

// A killed process's main thread ends first. The next host then found the socket still taken and refused to start
// (#9868): the process had been reported gone while its other threads still held it.
it.skipIf(process.platform !== "linux")(
	"reports a killed process gone only once nothing holds its socket",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "senpi-9868-"));
		try {
			for (let round = 0; round < 4; round++) {
				const socket = join(root, `${round}.sock`);
				const child = spawn(process.execPath, ["-e", LISTENER, socket], { stdio: ["ignore", "pipe", "ignore"] });
				const exited = once(child, "exit");
				await once(child.stdout, "data");
				if (child.pid === undefined) throw new Error("no process");
				process.kill(child.pid, "SIGKILL");
				while (processIsRunning(child.pid)) {}

				expect(await accepts(socket)).toBe(false);
				await exited;
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
