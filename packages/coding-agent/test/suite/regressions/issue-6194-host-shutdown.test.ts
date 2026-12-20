import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

// senpi#6194. The binding is already closing, so observe the event in the extension.
const observeAbort = `
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_abort", (event, ctx) => appendFile(join(ctx.cwd, "aborts"), JSON.stringify(event) + "\\n"));
}`;

it.skipIf(process.platform === "win32").each(["in-process", "worker"] as const)(
	"attributes a queued follow-up interrupted by SIGTERM to the host (%s)",
	async (sessionRuntime) => {
		const host = await startWorkerHost(observeAbort, { sessionRuntime, socket: true });
		try {
			const client = await host.connect();
			const opened = await client.request({ type: "open_session", cwd: host.cwd });
			expect(opened.success).toBe(true);
			const sessionId = opened.data?.sessionId;
			expect(await client.request({ type: "follow_up", sessionId, message: "next" })).toMatchObject({
				success: true,
			});
			expect(await client.request({ type: "get_state", sessionId })).toMatchObject({
				data: { isStreaming: false, pendingMessageCount: 1 },
			});

			const exit = once(host.child, "exit");
			host.child.kill("SIGTERM");
			await exit;

			const aborts = await readFile(join(host.cwd, "aborts"), "utf8");
			expect(
				aborts
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
			).toEqual([{ type: "session_abort", abortSource: "system", abortCause: { kind: "host_shutdown" } }]);
		} finally {
			await host.dispose();
		}
	},
);
