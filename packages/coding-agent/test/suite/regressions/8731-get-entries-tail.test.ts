import { expect, it, vi } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { answerGetEntries } from "../../../src/modes/rpc/get-entries-command.ts";

it("reads only tail plus one and matches the full walk across navigation and appends", async () => {
	const manager = SessionManager.inMemory();
	const ids = Array.from({ length: 1000 }, (_, i) => manager.appendCustomEntry("probe", { i }));
	const session = { sessionManager: manager, releaseFullHistoryView() {} } as unknown as AgentSession;
	const entries = manager.entries.bind(manager);
	const reference = {
		sessionManager: {
			walkHistory: async () => ({ kind: "unavailable" }),
			entries: () => entries(),
			getLeafId: () => manager.getLeafId(),
		},
		releaseFullHistoryView() {},
	} as unknown as AgentSession;
	let pulled = 0;
	const walkHistory = manager.walkHistory.bind(manager);
	const spy = vi.spyOn(manager, "walkHistory").mockImplementation((walk, take) =>
		walkHistory(walk, (entry) => {
			pulled++;
			return take(entry);
		}),
	);
	async function compare(options: Partial<Parameters<typeof answerGetEntries>[1]>) {
		const command = { type: "get_entries" as const, tail: 8, ...options };
		pulled = 0;
		expect(JSON.stringify(await answerGetEntries(session, command))).toBe(
			JSON.stringify(await answerGetEntries(reference, command)),
		);
		expect(pulled).toBeLessThanOrEqual(9);
	}
	await compare({});
	await compare({ maxBytes: 512 });
	const since = ids[995];
	const before = ids[500];
	const branch = ids[10];
	if (!since || !before || !branch) throw new Error("Missing fixture entry");
	await compare({ since });
	await compare({ before });
	manager.branch(branch);
	await compare({});
	manager.appendCustomEntry("after branch");
	await compare({});
	spy.mockRestore();
});
