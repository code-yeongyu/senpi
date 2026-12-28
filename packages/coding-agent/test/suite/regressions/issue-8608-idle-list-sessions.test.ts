import { expect, it, vi } from "vitest";
import { SessionFilePages } from "../../../src/core/session-file-pages.ts";
import { controlData } from "../../helpers/session-control-client.ts";
import { startEndpoint } from "../../helpers/session-control-fixture.ts";
import { writeEscapedSession } from "../../session-manager/3968-fixtures.ts";

// senpi#8608: roster clients poll every idle terminal, including terminals with paged histories.
it("lists an idle TUI for 30 seconds without opening history and tracks the last append across branches", async () => {
	const { harness, socket, endpoint } = await startEndpoint();
	const manager = harness.session.sessionManager;
	const list = () => controlData(socket, { type: "list_sessions" });
	const opens = vi.spyOn(SessionFilePages.prototype, "open");
	try {
		const file = writeEscapedSession(harness.tempDir);
		manager.setSessionFile(file);
		const originalLeaf = manager.getLeafId();
		if (!originalLeaf) throw new Error("Expected a nonempty session");
		const originalTime = "2026-01-01T00:00:00.000Z";
		// A backwards clock makes the last append different from the maximum timestamp.
		const appendedTime = "2025-12-31T23:59:00.000Z";
		vi.useFakeTimers({ toFake: ["Date"] });
		opens.mockClear();
		for (let poll = 0; poll < 3; poll++) {
			vi.advanceTimersByTime(10_000);
			expect(await list()).toMatchObject({ sessions: [{ activity: "idle", updated_at: originalTime }] });
		}
		expect(opens).not.toHaveBeenCalled();

		manager.appendEntry({
			type: "custom",
			customType: "marker",
			id: "aaaaaaaa",
			parentId: originalLeaf,
			timestamp: appendedTime,
		});
		expect(await list()).toMatchObject({ sessions: [{ updated_at: appendedTime }] });
		manager.branch(originalLeaf);
		expect(await list()).toMatchObject({ sessions: [{ updated_at: appendedTime }] });
		expect(opens).not.toHaveBeenCalled();

		manager.setSessionFile(file);
		expect(await list()).toMatchObject({ sessions: [{ updated_at: appendedTime }] });
		await manager.createBranchedSession(originalLeaf);
		expect(await list()).toMatchObject({ sessions: [{ updated_at: originalTime }] });
		manager.newSession();
		const created = manager.getHeader()?.timestamp;
		expect(await list()).toMatchObject({ sessions: [{ created_at: created, updated_at: created }] });
	} finally {
		vi.useRealTimers();
		opens.mockRestore();
		await endpoint.dispose();
		harness.cleanup();
	}
});
