// The MCP reconnect timer: a failed attempt schedules the next one, a manual reconnect starts a fresh backoff, and a
// failed attempt surfaces as a degraded connection.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import {
	configureMcpReconnect,
	disposeMcpReconnect,
	reconnectMcpNow,
} from "../../src/core/extensions/builtin/mcp/reconnect.ts";
import { serverConfig } from "./fixtures/reconnect.ts";
import { cleanupRoots, makeRoot, type TestRoot } from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.useRealTimers();
	await cleanupRoots(cleanupTasks);
});

function root(slug: string): TestRoot {
	return makeRoot(`reconnect-timers-${slug}`, cleanupTasks);
}

function reconnectFixture(slug: string) {
	vi.useFakeTimers();
	const dir = root(slug);
	const connection = new ServerConnection({
		config: serverConfig(),
		logger: createMcpLogger(slug, { logDir: dir.agentDir }),
		serverName: slug,
	});
	const attempts: number[] = [];
	let failures = 0;
	configureMcpReconnect({
		connection,
		logger: createMcpLogger(`${slug}-reconnect`, { logDir: dir.agentDir }),
		random: () => 0.5,
		reconnect: async () => {
			attempts.push(connection.generation);
			if (failures > 0) {
				failures -= 1;
				throw new Error("still down");
			}
		},
	});
	cleanupTasks.push(async () => disposeMcpReconnect(connection));
	return {
		connection,
		attempts,
		fail: (times: number) => {
			failures = times;
		},
	};
}

describe("the MCP reconnect timer", () => {
	it("keeps scheduling automatic attempts after one fails, with a growing backoff", async () => {
		const { connection, attempts, fail } = reconnectFixture("timer-retry");
		fail(1);
		connection.markDegraded(new Error("closed"));
		await vi.advanceTimersByTimeAsync(250);
		expect(attempts).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(499);
		expect(attempts).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toHaveLength(2);
	});

	it("starts a manual reconnect with the first backoff again after earlier automatic attempts", async () => {
		const { connection, attempts, fail } = reconnectFixture("timer-manual-backoff");
		fail(5);
		connection.markDegraded(new Error("closed"));
		await vi.advanceTimersByTimeAsync(250);
		expect(attempts).toHaveLength(1);

		await expect(reconnectMcpNow(connection)).rejects.toThrow("still down");
		expect(attempts).toHaveLength(2);

		await vi.advanceTimersByTimeAsync(499);
		expect(attempts).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toHaveLength(3);
	});

	it("starts the next backoff at the first delay after a successful reconnect", async () => {
		const { connection, attempts, fail } = reconnectFixture("timer-reset-on-success");
		fail(1);
		connection.markDegraded(new Error("closed"));
		await vi.advanceTimersByTimeAsync(250);
		expect(attempts).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(500);
		expect(attempts).toHaveLength(2);

		connection.markSuspended(new Error("paused"));
		connection.markDegraded(new Error("closed again"));
		await vi.advanceTimersByTimeAsync(250);
		expect(attempts).toHaveLength(3);
	});

	it("marks the connection degraded when a reconnect attempt fails", async () => {
		const { connection, fail } = reconnectFixture("timer-degraded");
		fail(1);
		await expect(reconnectMcpNow(connection)).rejects.toThrow("still down");

		expect(connection.state).toBe("degraded");
		expect(connection.lastError?.message).toBe("still down");
	});
});
