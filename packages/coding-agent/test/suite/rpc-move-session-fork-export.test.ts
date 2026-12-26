/**
 * A fork onto another device (senpi#7457): the receiver gets a new session with the history so far, and the original
 * stays open and writable where it is. Two in-process hosts stand in for the two devices.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getDefaultSessionDir, SessionManager } from "../../src/core/session-manager.ts";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";
import { customTypes, devices, hostAndRelease, move } from "./rpc-move-session-support.ts";
import { SESSION_ID } from "./session-move-fixture.ts";

const FORK_ID = "fork-7457";
const MOVE_ID = "move-7457";

const sessionFiles = (cwd: string, agentDir: string) =>
	readdirSync(getDefaultSessionDir(cwd, agentDir)).filter((name) => name.endsWith(".jsonl"));

const say = (file: string, content: string) =>
	SessionManager.open(file).appendMessage({ role: "user", content, timestamp: 9 });

describe("a session forked onto another device (senpi#7457)", () => {
	it("#given a copy that is then moved #then the original is untouched, and the copy leaves a sealed file behind", async () => {
		const { repoA, repoB, agentA, agentB, sessionPath } = await devices();
		await using a = createInProcessRig(agentA);
		await using b = createInProcessRig(agentB);
		const before = readFileSync(sessionPath, "utf8");

		const copied = await move(a, { op: "copy", sessionPath, sessionId: FORK_ID });
		const copyOnA = (copied.data as { session_path: string }).session_path;
		await move(b, { op: "prepare", moveId: MOVE_ID });
		await hostAndRelease(a, repoA, copyOnA, MOVE_ID);
		const exported = await move(a, { op: "export", sessionPath: copyOnA, moveId: MOVE_ID, target: "device-b" });
		const bundleDir = (exported.data as { bundle_dir: string }).bundle_dir;
		const imported = await move(b, { op: "import", bundleDir, cwd: repoB, from: "device-a" });
		await move(a, { op: "finish", sessionPath: copyOnA, moveId: MOVE_ID, answer: { state: "accepted" } });

		expect(imported).toMatchObject({ success: true, data: { session_id: FORK_ID } });
		const onB = (imported.data as { session_path: string }).session_path;
		expect(readFileSync(onB, "utf8")).toContain("remember 42");
		expect(() => say(onB, "typed on B")).not.toThrow();
		expect(readFileSync(sessionPath, "utf8")).toBe(before);
		expect(() => say(sessionPath, "typed on A")).not.toThrow();
		expect(existsSync(copyOnA)).toBe(true);
		expect(customTypes(copyOnA)).toEqual(["session_released", "session_moved"]);
	});

	it.fails("#given an open session #when it is exported as a fork #then only the receiver gets a new session", async () => {
		const { repoA, repoB, agentA, agentB, sessionPath } = await devices();
		await using a = createInProcessRig(agentA);
		await using b = createInProcessRig(agentB);
		opened(await a.open("conn-a", { cwd: repoA, sessionPath, retain_on_disconnect: true }), 0);
		await move(b, { op: "prepare", moveId: MOVE_ID });

		const exported = await move(a, {
			op: "export",
			sessionPath,
			moveId: MOVE_ID,
			target: "device-b",
			forkSessionId: FORK_ID,
		});
		expect(exported).toMatchObject({ success: true, data: { move_id: MOVE_ID, session_id: FORK_ID } });
		const bundleDir = (exported.data as { bundle_dir: string }).bundle_dir;
		const imported = await move(b, { op: "import", bundleDir, cwd: repoB, from: "device-a" });

		expect(imported).toMatchObject({ success: true, data: { session_id: FORK_ID } });
		const onB = (imported.data as { session_path: string }).session_path;
		expect(readFileSync(onB, "utf8")).toContain("remember 42");
		expect(() => say(onB, "typed on B")).not.toThrow();
		expect(sessionFiles(repoA, agentA)).toEqual([expect.stringContaining(SESSION_ID)]);
		expect(customTypes(sessionPath)).toEqual([]);
		expect(() => say(sessionPath, "typed on A")).not.toThrow();
	});
});
