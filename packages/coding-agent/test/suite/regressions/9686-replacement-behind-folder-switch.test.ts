import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

// senpi#9686: a replacement that arrives while the session switches to another folder waits for that switch. It then
// has to act on the session the switch installed, not on the one it was sent to.
describe.each(["in-process", "worker"] as const)(
	"a replacement behind a switch to another folder on a %s host",
	(sessionRuntime) => {
		async function switching() {
			const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
			const other = join(host.cwd, "other-folder");
			mkdirSync(other);
			const target = SessionManager.create(other, join(host.cwd, "other-sessions"));
			const entryId = target.appendMessage({ role: "user", content: "in the other folder", timestamp: 1 });
			await target.enablePersistence();
			const targetPath = target.getSessionFile();
			if (!targetPath) throw new Error("the target session has no file");
			const caller = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd });
			const sessionId = opened.data?.sessionId;
			const first = opened.data?.state?.sessionId;
			const state = async () => (await caller.request({ type: "get_state", sessionId })).data;
			const behind = (command: { type: string } & Record<string, unknown>) =>
				Promise.all([
					caller.request({ type: "switch_session", sessionId, sessionPath: targetPath, cwdOverride: other }),
					caller.request({ ...command, sessionId }),
				]);
			return { host, caller, sessionId, first, targetId: target.getSessionId(), entryId, state, behind };
		}

		it.each(["new_session", "fork"])("leaves the session of the later %s live, and it answers", async (type) => {
			const s = await switching();
			try {
				const [switched, replaced] = await s.behind({ type, ...(type === "fork" ? { entryId: s.entryId } : {}) });
				expect([switched, replaced]).toMatchObject([
					{ success: true },
					{ success: true, data: { cancelled: false } },
				]);
				const live = (await s.state())?.sessionId;
				expect(live).not.toBe(s.targetId);
				expect(live).not.toBe(s.first);
				const last = s.caller.records.findLast((record) => record.type === "session_replaced");
				expect(last).toMatchObject({ replacedSessionId: s.targetId, durableSessionId: live });
				expect(await s.caller.request({ type: "get_commands", sessionId: s.sessionId })).toMatchObject({
					success: true,
				});
				expect(
					await s.caller.request({
						type: "set_session_name",
						name: "live",
						sessionId: s.sessionId,
						expectedDurableSessionId: live,
					}),
				).toMatchObject({ success: true });
			} finally {
				await s.host.dispose();
			}
		});

		it("refuses a replacement that names the session the switch replaced", async () => {
			const s = await switching();
			try {
				const [switched, refused] = await s.behind({ type: "new_session", expectedDurableSessionId: s.first });
				expect(switched).toMatchObject({ success: true });
				expect(refused).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
				expect((await s.state())?.sessionId).toBe(s.targetId);
			} finally {
				await s.host.dispose();
			}
		});
	},
);
