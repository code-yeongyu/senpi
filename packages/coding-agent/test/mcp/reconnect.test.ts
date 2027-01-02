import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import {
	configureMcpReconnect,
	disposeMcpReconnect,
	getMcpReconnectDebugSnapshot,
} from "../../src/core/extensions/builtin/mcp/reconnect.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	delay,
	readNumberFile,
	readNumberFileOrZero,
	serverConfig,
	waitFor,
	waitForReconnect,
} from "./fixtures/reconnect.ts";
import {
	attach,
	awaitMcpToolRegistration,
	capturingPi,
	mcpRoot as makeMcpRoot,
	registeredTool,
	testContext,
	textContent,
} from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer, type TestRoot } from "./fixtures/service-lifecycle.ts";
import { assertProcessDead } from "./fixtures/spawn-fixture.ts";

const cleanupTasks: Array<() => Promise<void>> = [];

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

function mcpRoot(slug: string): TestRoot {
	return makeMcpRoot(slug, cleanupTasks);
}

describe("MCP auto reconnect", () => {
	function scheduledReconnect() {
		vi.useFakeTimers();
		const root = mcpRoot("jitter");
		const connection = new ServerConnection({
			config: serverConfig(),
			logger: createMcpLogger("jitter", { logDir: root.agentDir }),
			serverName: "jitter",
		});
		const attempts: number[] = [];
		configureMcpReconnect({
			connection,
			logger: createMcpLogger("jitter-reconnect", { logDir: root.agentDir }),
			random: () => 0.5,
			reconnect: async () => {
				attempts.push(connection.generation);
			},
		});
		cleanupTasks.push(async () => disposeMcpReconnect(connection));
		connection.markDegraded(new Error("closed"));
		return { connection, attempts };
	}

	it("schedules jittered reconnect timers inside the expected backoff bound", async () => {
		const { connection, attempts } = scheduledReconnect();
		expect(getMcpReconnectDebugSnapshot(connection).timerHasRef).toBe(false);
		await vi.advanceTimersByTimeAsync(249);
		expect(attempts).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toEqual([connection.generation]);
	});

	it("gives the replacement its own backoff when it fails before the old timer fires", async () => {
		const { connection, attempts } = scheduledReconnect();
		await vi.advanceTimersByTimeAsync(100);
		await connection.bumpGeneration();
		connection.markDegraded(new Error("retry failed"));

		await vi.advanceTimersByTimeAsync(249);
		expect(attempts).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(attempts).toEqual([connection.generation]);
	});

	it("leaves a suspended connection alone when its previous retry comes due", async () => {
		const { connection, attempts } = scheduledReconnect();
		connection.markSuspended(new Error("session expired twice"));

		await vi.advanceTimersByTimeAsync(250);
		expect(attempts).toHaveLength(0);
	});

	it("reconnects after an unexpected close with jittered backoff", async () => {
		const root = mcpRoot("unexpected-close");
		const counterFile = join(root.agentDir, "spawn-count.txt");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--spawn-counter-file", counterFile, "--crash-after", "1"]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const tool = registeredTool(pi, "mcp_fx_tool_1");
		const connection = getMcpService().getConnection("fx");
		if (connection === undefined) throw new Error("missing fx connection");
		const recovered = waitForReconnect(connection);

		const first = await tool.execute(
			"tc-first",
			{ value: "first" },
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);
		await recovered;

		expect(textContent(first)).toBe("fixture tool_1 value=first mode=alpha");
		expect(readNumberFile(counterFile)).toBe(2);
	});

	it("opens the circuit after five reconnect attempts in thirty seconds", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const root = mcpRoot("breaker");
		const counterFile = join(root.agentDir, "spawn-count.txt");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--spawn-counter-file", counterFile, "--crash-after", "0"]) });
		const pi = capturingPi();
		await attach(root, pi);

		// The breaker opens only after five spawn+crash cycles; with Math.random
		// mocked to 0 the backoff is zeroed, so the bound is fixture process
		// churn, which stretches well past 5s under full-suite fork parallelism.
		await waitFor(() => getMcpService().getConnection("fx")?.state === "suspended", 20_000);
		await delay(500);

		// The first attempt spawns twice: the child dies on the discovery probe, so the legacy handshake gets a fresh
		// process (senpi#3304). Each reconnect spawns once, and one diagnostic rerun may follow when the child's stderr
		// arrives late (senpi#4377). The breaker bound is on attempts, asserted through reconnectCount below.
		expect(readNumberFile(counterFile)).toBeLessThanOrEqual(8);
		expect(getMcpService().getServerSnapshots()).toMatchObject([
			{
				name: "fx",
				lifecycleState: "suspended",
				lastError: expect.stringMatching(/circuit breaker|reconnect/i),
				counters: expect.objectContaining({ reconnectCount: 5 }),
			},
		]);
	});

	async function reconnectsUntilTimeout(slug: string, config: McpServerConfig) {
		vi.useFakeTimers();
		const logger = createMcpLogger(slug, { logDir: mcpRoot(slug).agentDir });
		const connection = new ServerConnection({ config, logger, serverName: slug });
		let attempts = 0;
		configureMcpReconnect({
			connection,
			logger,
			reconnect: async () => {
				attempts += 1;
				await new Promise((resolve) => setTimeout(resolve, 15_000));
				throw new Error("timed out during connect after 15000ms");
			},
		});
		cleanupTasks.push(async () => disposeMcpReconnect(connection));
		connection.markDegraded(new Error("timed out during connect after 15000ms"));
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		return { attempts, connection };
	}

	it("opens the circuit after five starts in a row that each fail only at the connect timeout", async () => {
		const { attempts, connection } = await reconnectsUntilTimeout("slow-stdio", serverConfig());

		expect(attempts).toBe(5);
		expect(connection.state).toBe("suspended");
	});

	it("goes on trying an HTTP server that fails at the connect timeout", async () => {
		const { attempts, connection } = await reconnectsUntilTimeout("slow-http", {
			...serverConfig(),
			type: "http",
			command: undefined,
			url: "http://127.0.0.1:9/mcp",
		});

		expect(attempts).toBeGreaterThan(20);
		expect(connection.state).not.toBe("suspended");
	});

	it("manual reconnect resets the circuit breaker and reconnects immediately", async () => {
		const root = mcpRoot("manual");
		const counterFile = join(root.agentDir, "spawn-count.txt");
		setConfig(root, { fx: stdioServer(["--tools", "1", "--spawn-counter-file", counterFile]) });
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const connection = getMcpService().getConnection("fx");
		if (connection === undefined) throw new Error("missing fx connection");
		connection.markSuspended(new Error("test breaker open"));

		await getMcpService().reconnectServer("fx");

		expect(getMcpService().getConnection("fx")?.state).toBe("connected");
		expect(readNumberFile(counterFile)).toBe(2);
	});

	it("does not duplicate a tool call that was in flight when the transport died", async () => {
		const root = mcpRoot("inflight");
		const counterFile = join(root.agentDir, "call-count.txt");
		setConfig(root, {
			fx: stdioServer([
				"--tools",
				"1",
				"--call-counter-file",
				counterFile,
				"--crash-during-tool-call",
				"--slow-tool-call",
				"50",
			]),
		});
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const tool = registeredTool(pi, "mcp_fx_tool_1");

		await expect(
			tool.execute("tc-crash", { value: "once" }, undefined, undefined, testContext() as ExtensionToolContext),
		).rejects.toThrow(/ToolExecError/);

		expect(readNumberFile(counterFile)).toBe(1);
	});

	it("reconnects and retries a retriable failed-to-send tool call exactly once", async () => {
		const root = mcpRoot("failed-send-retry");
		const spawnCounterFile = join(root.agentDir, "spawn-count.txt");
		const callCounterFile = join(root.agentDir, "call-count.txt");
		setConfig(root, {
			fx: stdioServer([
				"--tools",
				"1",
				"--spawn-counter-file",
				spawnCounterFile,
				"--call-counter-file",
				callCounterFile,
			]),
		});
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const connection = getMcpService().getConnection("fx");
		if (connection === undefined) throw new Error("missing fx connection");
		const tool = registeredTool(pi, "mcp_fx_tool_1");
		const initialGeneration = connection.generation;
		const firstClient = connection.client;
		let failedSendAttempts = 0;
		firstClient.callTool = async () => {
			failedSendAttempts += 1;
			throw new Error("transport closed before write");
		};

		const result = await tool.execute(
			"tc-failed-send",
			{ value: "retried" },
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);

		expect(textContent(result)).toBe("fixture tool_1 value=retried mode=alpha");
		expect(failedSendAttempts).toBe(1);
		expect(connection.generation).toBe(initialGeneration + 1);
		expect(readNumberFile(spawnCounterFile)).toBe(2);
		expect(readNumberFile(callCounterFile)).toBe(1);
	});

	it("surfaces a retriable failed-to-send retry failure without looping", async () => {
		const root = mcpRoot("failed-send-retry-fails");
		const spawnCounterFile = join(root.agentDir, "spawn-count.txt");
		const callCounterFile = join(root.agentDir, "call-count.txt");
		setConfig(root, {
			fx: stdioServer([
				"--tools",
				"1",
				"--spawn-counter-file",
				spawnCounterFile,
				"--call-counter-file",
				callCounterFile,
			]),
		});
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const connection = getMcpService().getConnection("fx");
		if (connection === undefined) throw new Error("missing fx connection");
		const tool = registeredTool(pi, "mcp_fx_tool_1");
		const originalRenew = connection.renew.bind(connection);
		let firstSendFailures = 0;
		let retrySendFailures = 0;
		vi.spyOn(connection, "renew").mockImplementation(async () => {
			const renewedClient = await originalRenew();
			renewedClient.callTool = async () => {
				retrySendFailures += 1;
				throw new Error("transport closed after reconnect");
			};
			return renewedClient;
		});
		connection.client.callTool = async () => {
			firstSendFailures += 1;
			throw new Error("transport closed before write");
		};

		await expect(
			tool.execute(
				"tc-retry-fails",
				{ value: "never" },
				undefined,
				undefined,
				testContext() as ExtensionToolContext,
			),
		).rejects.toThrow(/ToolExecError: Error: transport closed after reconnect/);

		expect(firstSendFailures).toBe(1);
		expect(retrySendFailures).toBe(1);
		expect(connection.renew).toHaveBeenCalledTimes(1);
		expect(readNumberFile(spawnCounterFile)).toBe(2);
		expect(readNumberFileOrZero(callCounterFile)).toBe(0);
	});

	it("sends a queued call exactly once after reconnecting a dead transport", async () => {
		const root = mcpRoot("queued");
		const pidFile = join(root.agentDir, "fixture.pid");
		const callCounterFile = join(root.agentDir, "call-count.txt");
		setConfig(root, {
			fx: stdioServer(["--tools", "1", "--pid-file", pidFile, "--call-counter-file", callCounterFile]),
		});
		const pi = capturingPi();
		await attach(root, pi);
		await awaitMcpToolRegistration("fx");
		const tool = registeredTool(pi, "mcp_fx_tool_1");
		const firstPid = readNumberFile(pidFile);
		process.kill(firstPid, "SIGKILL");
		await assertProcessDead(firstPid);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 31_000);

		const result = await tool.execute(
			"tc-after-crash",
			{ value: "after" },
			undefined,
			undefined,
			testContext() as ExtensionToolContext,
		);

		expect(textContent(result)).toBe("fixture tool_1 value=after mode=alpha");
		expect(readNumberFile(callCounterFile)).toBe(1);
	});
});
