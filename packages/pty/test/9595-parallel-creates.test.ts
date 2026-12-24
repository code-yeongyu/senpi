import { describe, expect, it } from "vitest";
import { SessionRegistry, type SessionRegistrySession } from "../src/registry.ts";

// senpi#9595: exited sessions keep their slot until a create needs it. Each create worked out how many to remove before
// the next one had arrived, so creates sent together were refused although no session was live.
class FakeSession implements SessionRegistrySession {
	readonly command = "sh";
	isExited: boolean;
	constructor(isExited: boolean) {
		this.isExited = isExited;
	}
	kill(): void {
		this.isExited = true;
	}
	async waitExit(): Promise<void> {}
	async stopLeftover(): Promise<void> {}
}

const MAX_SESSIONS = 8;

async function fullRegistry(live: number): Promise<SessionRegistry<FakeSession>> {
	const registry = new SessionRegistry<FakeSession>({
		maxSessions: MAX_SESSIONS,
		createSession: async () => new FakeSession(false),
	});
	for (let index = 0; index < MAX_SESSIONS; index++) {
		await registry.create({ session: new FakeSession(index >= live) });
	}
	return registry;
}

async function createTogether(registry: SessionRegistry<FakeSession>, count: number): Promise<string[]> {
	const results = await Promise.allSettled(Array.from({ length: count }, () => registry.create()));
	return results.map((result) => result.status);
}

describe("creates sent together (senpi#9595)", () => {
	it.each([1, 2, 4, MAX_SESSIONS])("starts all %i when only exited sessions hold the slots", async (count) => {
		const registry = await fullRegistry(0);

		expect(await createTogether(registry, count)).toEqual(Array(count).fill("fulfilled"));
		expect(registry.size).toBe(MAX_SESSIONS);
	});

	it("starts what fits beside the live sessions, refuses the rest and never drops a live one", async () => {
		const registry = await fullRegistry(5);

		const results = await createTogether(registry, 5);

		expect(results.filter((status) => status === "fulfilled")).toHaveLength(3);
		expect(results.filter((status) => status === "rejected")).toHaveLength(2);
		expect(registry.list().filter((entry) => entry.state !== "exited")).toHaveLength(MAX_SESSIONS);
	});
});
