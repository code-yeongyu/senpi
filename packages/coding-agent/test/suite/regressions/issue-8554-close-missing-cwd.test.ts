// senpi#8554, #8101: a socket client cannot attach to a dormant session once its worktree is gone.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSessionRetirement } from "../../../src/core/session-retirement.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import { openWithTurn, startHost } from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, scratch } from "../../helpers/rpc-socket-host-support.ts";

describe.skipIf(process.platform === "win32")("teardown after worktree removal", () => {
	it.each([
		["close_session", false],
		["close_session", true],
		["unload_session", false],
		["unload_session", true],
	] as const)("%s ends the listed park (cwd replaced by file: %s)", async (type, replaced) => {
		const qa = scratch("8554");
		const fake = await startFakeModelServer();
		try {
			writeRpcModelsJson(qa.agentDir, fake.origin);
			await startHost(qa);
			const { peer, socket } = await connectPeer(qa.socketPath);
			try {
				const rows = async (id: string) => {
					const answer = await peer.request({ id, type: "list_sessions" });
					expect(answer.success).toBe(true);
					return (answer.data as { sessions: { sessionId: string }[] }).sessions;
				};
				const label = replaced ? "file" : "gone";
				const cwd = join(qa.cwd, label);
				mkdirSync(cwd);
				const session = await openWithTurn(peer, cwd, label);
				rmSync(cwd, { recursive: true });
				if (replaced) writeFileSync(cwd, "no longer a directory");

				const liveWork = await peer.request({
					id: "live-work-" + label,
					type: "bash",
					sessionId: session.handle,
					command: "pwd",
				});
				expect(liveWork).toMatchObject({
					success: false,
					...(replaced
						? { error: "session_cwd_not_directory" }
						: { errorCode: "missing_session_cwd", errorData: { sessionCwd: cwd } }),
				});

				// A loaded, retained session can still unload. Only its dormant row remains.
				expect(
					await peer.request({ id: "park-" + label, type: "unload_session", sessionId: session.handle }),
				).toMatchObject({ success: true, data: { outcome: "unloaded" } });
				const parked = await rows("parked-" + label);
				expect(parked).toMatchObject([{ dormant: true, activity: "idle", durableSessionId: session.durableId }]);
				const work = await peer.request({
					id: "work-" + label,
					type: "bash",
					sessionId: parked[0]?.sessionId,
					command: "pwd",
				});
				expect(work).toMatchObject({
					success: false,
					error: replaced
						? "session_cwd_not_directory"
						: expect.stringContaining("Stored session working directory does not exist: " + cwd),
				});

				// A failed wake can consume the old handle. Use the one the host now publishes.
				const [row] = await rows("after-work-" + label);
				expect(row).toMatchObject({ dormant: true, attachments: 0 });
				const sessionId = row?.sessionId;
				if (type === "unload_session") {
					const preview = await peer.request({ id: "preview", type, sessionId, dryRun: true });
					expect(preview).toMatchObject({ success: true, data: { dry_run: true, outcome: "ready" } });
					expect(await rows("after-preview")).toMatchObject([{ sessionId, dormant: true }]);
				}
				const reply = await peer.request({
					id: "end-" + label,
					type,
					sessionId,
					...(type === "close_session" ? { retire: replaced } : { children: "detach" }),
				});
				expect(reply, String(reply.error)).toMatchObject({
					success: true,
					data:
						type === "close_session"
							? {}
							: {
									outcome: "unloaded",
									sessionPath: session.sessionFile,
									detached: [],
								},
				});
				expect(await rows("ended-" + label)).toEqual([]);
				expect(existsSync(session.sessionFile)).toBe(true);
				if (!replaced) {
					expect(existsSync(cwd)).toBe(false);
					mkdirSync(cwd);
					const reopened = await peer.request({
						id: "reopen",
						type: "open_session",
						sessionPath: session.sessionFile,
					});
					expect(reopened.success).toBe(true);
					expect((await rows("reopened"))[0]?.sessionId).not.toBe(sessionId);
				}
				expect((await readSessionRetirement(qa.agentDir, session.durableId)) !== undefined).toBe(
					type === "close_session" && replaced,
				);
			} finally {
				socket.destroy();
			}
		} finally {
			await fake.close();
		}
	});
});
