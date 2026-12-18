import { join } from "node:path";
import { expect, it } from "vitest";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

// senpi#3107: a path-only resume gets its durable id from the transcript.
it.each(["in-process", "worker"] as const)(
	"refuses to resume a second file with a live durable id (%s)",
	async (sessionRuntime) => {
		const host = await startWorkerHost(undefined, { sessionRuntime });
		try {
			const durableSessionId = "019ffec8-e1db-75fb-9da3-000000003107";
			const resume = { type: "open_session", cwd: host.cwd, sessionPath: join(host.scratch, "first.jsonl") };
			const first = await host.request({ ...resume, durableSessionId });
			expect(first.success).toBe(true);
			expect((await host.request({ type: "close_session", sessionId: first.data?.sessionId })).success).toBe(true);

			const second = await host.request({
				...resume,
				sessionPath: join(host.scratch, "second.jsonl"),
				durableSessionId,
			});
			expect(second.data?.state?.sessionId).toBe(durableSessionId);
			expect(await host.request(resume)).toMatchObject({ success: false, error: "session_id_in_use" });
			const listed = await host.request({ type: "list_sessions" });
			expect(listed.data?.sessions?.filter((row) => row.durableSessionId === durableSessionId)).toEqual([
				expect.objectContaining({
					sessionId: second.data?.sessionId,
					durableSessionId,
					status: "open",
					attachments: 1,
				}),
			]);

			expect((await host.request({ type: "close_session", sessionId: second.data?.sessionId })).success).toBe(true);
			expect((await host.request(resume)).data?.state?.sessionId).toBe(durableSessionId);
		} finally {
			await host.dispose();
		}
	},
	60_000,
);
