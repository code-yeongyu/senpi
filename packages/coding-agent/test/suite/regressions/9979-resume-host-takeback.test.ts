// senpi#9979: /resume on a session a multi-session host holds offers to end only that session
// through the host's per-session release, waits for its holder record to go, retakes the claim,
// switches here and restores the queued text the interrupt handed back. It never signals the host.
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { END_BUSY, END_IDLE, hostSessionHarness, isAssistantEnd } from "./9979-resume-host-support.ts";
import { startInteractiveMode } from "./9979-resume-ui-support.ts";

it("Cancel leaves a host-held session on the host, while the selector offers the end-and-resume choice", async () => {
	const harness = await hostSessionHarness();
	const root = await mkdtemp(join(tmpdir(), "held-resume-host-ui-"));
	try {
		const mode = await startInteractiveMode(harness.targetFile, root, () => "Cancel");
		try {
			expect(mode.selectors).toHaveLength(1);
			expect(mode.selectors[0]?.options).toEqual(["Cancel", END_IDLE]);
			expect(mode.selectors[0]?.title).toContain(
				`senpi --attach ${harness.qa.socketPath} --session ${harness.durableId}`,
			);
			expect(mode.sessionId()).not.toBe(harness.durableId);
			const listed = await harness.desktop.peer.request({ id: "list", type: "list_sessions" });
			const rows = (listed.data as { sessions: Array<{ sessionId: string; status: string }> }).sessions;
			expect(rows.map((row) => row.sessionId)).toContain(harness.targetId);
			expect(rows.map((row) => row.sessionId)).toContain(harness.otherId);
			expect(harness.host.exitCode).toBeNull();
		} finally {
			await mode.dispose();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
		await harness.cleanup();
	}
});

it("End it there and resume here ends only the target session, keeps the other one, and resumes here", async () => {
	const harness = await hostSessionHarness({ holdBusy: true });
	const root = await mkdtemp(join(tmpdir(), "held-resume-host-ui-"));
	const kill = vi.spyOn(process, "kill");
	try {
		const mode = await startInteractiveMode(
			harness.targetFile,
			root,
			(_title, options) => options.find((option) => option.startsWith("End it there")),
			(_title, options) => {
				expect(options).toContain(END_BUSY);
			},
		);
		try {
			expect(mode.sessionId()).toBe(harness.durableId);
			expect(kill.mock.calls.some(([pid, signal]) => pid === harness.host.pid && signal !== 0)).toBe(false);
			expect(harness.host.exitCode).toBeNull();
			const listed = await harness.desktop.peer.request({ id: "list", type: "list_sessions" });
			const rows = (listed.data as { sessions: Array<{ sessionId: string; status: string }> }).sessions;
			expect(rows.map((row) => row.sessionId)).not.toContain(harness.targetId);
			expect(rows.map((row) => row.sessionId)).toContain(harness.otherId);
			const otherReply = harness.desktop.peer.waitFor(isAssistantEnd("mock-claude-rpc"), 30_000);
			await harness.desktop.peer.request({
				id: "other-after",
				type: "prompt",
				sessionId: harness.otherId,
				message: "say still-here",
			});
			await otherReply;
			// The person decides whether it is sent: it lies in the editor, once, and no turn has started with it.
			expect(mode.editorText()).toBe("QUEUED TEXT");
			const messages = (await mode.entries()).filter((entry) => (entry as { type?: string }).type === "message");
			expect(JSON.stringify(messages)).not.toContain("QUEUED TEXT");
			expect(harness.fake.requests.some((request) => request.latest.includes("QUEUED TEXT"))).toBe(false);
		} finally {
			await mode.dispose();
		}
	} finally {
		kill.mockRestore();
		await rm(root, { recursive: true, force: true });
		await harness.cleanup();
	}
});

it("a host that dies before the choice keeps the refusal and never switches onto the held session", async () => {
	const harness = await hostSessionHarness();
	const root = await mkdtemp(join(tmpdir(), "held-resume-host-crash-"));
	try {
		let offered: readonly string[] = [];
		const mode = await startInteractiveMode(
			harness.targetFile,
			root,
			async (_title, options) => {
				expect(options.some((option) => option.startsWith("End it there"))).toBe(true);
				const exited = once(harness.host, "exit");
				harness.host.kill("SIGKILL");
				await exited;
				return options.find((option) => option.startsWith("End it there"));
			},
			(_title, options) => {
				offered = options;
			},
		);
		try {
			expect(offered.some((option) => option.startsWith("End it there"))).toBe(true);
			expect(mode.sessionId()).not.toBe(harness.durableId);
			await mode.waitForOutput("Not resumed");
			const header = await SessionManager.open(harness.targetFile).getSessionId();
			expect(header).toBe(harness.durableId);
		} finally {
			await mode.dispose();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
		await harness.cleanup();
	}
});
