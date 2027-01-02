import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { endpointScratch, sweepEndpointScratches } from "./helpers/rpc-host-endpoint-scratch.ts";
import { reapProcessesUnder } from "./helpers/spawned-host-reaper.ts";
import { stopHost } from "../src/modes/rpc/host-stop.ts";
import { startEnsure, waitForExit } from "./helpers/host-ensure-orphan.ts";

afterEach(async () => {
	await sweepEndpointScratches();
});

describe("ensure with a private descriptor at fd 5", () => {
	it.skipIf(process.platform === "win32")("starts and stops a real host", async () => {
		const qa = endpointScratch("orphan-private-fd");
		const socketPath = join(qa.root, "private.sock");
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		const client = createConnection(socketPath);
		await once(client, "connect");
		const handle: unknown = Reflect.get(client, "_handle");
		const fd = typeof handle === "object" && handle !== null ? Reflect.get(handle, "fd") : undefined;
		expect(typeof fd).toBe("number");
		const ensure = startEnsure(qa, "normal", {
			extraProcessEnv: { SENPI_PRIVATE_FDS: JSON.stringify({ channel: 5 }) },
			stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", fd],
		});
		try {
			const line = await ensure.waitFor(/RESULT /);
			const pid = (JSON.parse(line.slice("RESULT ".length)) as { pid: number }).pid;
			expect(await stopHost({ socket: qa.legacy, agentDir: qa.agentDir, force: true })).toMatchObject({
				action: "stopped",
			});
			expect(await waitForExit(pid, 15_000)).toBe(true);
		} finally {
			client.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await reapProcessesUnder(qa.root).catch(() => {});
		}
	});
});
