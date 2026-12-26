import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

// Holds the switch in its shutdown, inside its turn, until the later replacement has passed its before-handler and
// queued behind it.
const HOLDS_THE_SWITCH = `export default function (pi) {
	const state = (globalThis.__behindSwitch ??= { queued: Promise.withResolvers(), held: false });
	pi.on("session_shutdown", (event, ctx) => {
		if (state.held || event.reason !== "resume") return;
		state.held = true;
		ctx.ui.notify("switching");
		return state.queued.promise;
	});
	const later = () => { if (state.held) setImmediate(state.queued.resolve); };
	pi.on("session_before_switch", (event) => { if (event.reason === "new") later(); });
	pi.on("session_before_fork", later);
	pi.registerCommand("alive", { description: "Answers", handler: (_args, ctx) => ctx.ui.notify("alive in " + ctx.cwd) });
}`;
const ENTRY = "aaaaaaaa";

// senpi#9686: a replacement that waits behind a switch to another folder has to act on the session that switch installed.
describe.each(["in-process", "worker"] as const)(
	"a replacement behind a switch to another folder on a %s host",
	(sessionRuntime) => {
		async function switchWith(later: { type: string } & Record<string, unknown>) {
			const host = await startWorkerHost(HOLDS_THE_SWITCH, { socket: true, sessionRuntime });
			const other = join(host.cwd, "other-folder");
			mkdirSync(other);
			const [current, target] = [
				["current", host.cwd],
				["target", other],
			].map(([id, cwd]) => {
				const path = join(host.cwd, `${id}.jsonl`);
				const timestamp = "2026-01-01T00:00:00.000Z";
				const message = { role: "user", content: [{ type: "text", text: id }], timestamp: 1 };
				const header = { type: "session", version: 3, id, timestamp, cwd };
				const entry = { type: "message", id: ENTRY, parentId: null, timestamp, message };
				writeFileSync(path, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
				return path;
			});
			const caller = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd, sessionPath: current });
			const sessionId = opened.data?.sessionId;
			const held = caller.wait((record) => record.message === "switching");
			const switched = caller.request({
				type: "switch_session",
				sessionId,
				sessionPath: target,
				cwdOverride: other,
			});
			await held;
			const answers = await Promise.all([switched, caller.request({ ...later, sessionId })]);
			const live = (await caller.request({ type: "get_state", sessionId })).data?.sessionId;
			return { host, caller, sessionId, other, answers, live };
		}

		it.each([
			{ type: "new_session" },
			{ type: "fork", entryId: ENTRY },
			{ type: "new_session", expectedDurableSessionId: "target" },
		])("makes the session of $type the live one, in the new folder", async (later) => {
			const { host, caller, sessionId, other, answers, live } = await switchWith(later);
			try {
				expect(answers).toMatchObject([{ success: true }, { success: true, data: { cancelled: false } }]);
				expect(live).toEqual(expect.any(String));
				expect(["current", "target"]).not.toContain(live);
				expect(caller.records.findLast((record) => record.type === "session_replaced")).toMatchObject({
					replacedSessionId: "target",
					durableSessionId: live,
				});
				const alive = caller.wait((record) => record.message === `alive in ${other}`);
				await caller.request({ type: "prompt", message: "/alive", sessionId, expectedDurableSessionId: live });
				await alive;
			} finally {
				await host.dispose();
			}
		});

		it("refuses one that names the session the switch replaced", async () => {
			const { host, answers, live } = await switchWith({
				type: "new_session",
				expectedDurableSessionId: "current",
			});
			try {
				expect(answers).toMatchObject([
					{ success: true },
					{ success: false, errorCode: "session_identity_mismatch" },
				]);
				expect(live).toBe("target");
			} finally {
				await host.dispose();
			}
		});
	},
);
