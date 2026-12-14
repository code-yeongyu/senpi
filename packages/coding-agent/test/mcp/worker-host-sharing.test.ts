import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostMcpRegistry } from "../../src/core/extensions/builtin/mcp/host-registry.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { SessionCommandRouter } from "../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../src/modes/rpc/session-registry.ts";
import { waitForReconnect } from "./fixtures/reconnect.ts";
import {
	cleanupRoots,
	fakePi,
	makeRoot,
	readCounter,
	requiredPid,
	setConfig,
	stdioServer,
} from "./fixtures/service-lifecycle.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(() => cleanupRoots(cleanup));

function fixture() {
	const root = makeRoot("worker-sharing", cleanup);
	const mcpRegistry = new HostMcpRegistry();
	cleanup.push(() => mcpRegistry.dispose());
	const server = { ...stdioServer(["--tools", "1"]), lifecycle: "eager" };
	async function worker(cwd = root.cwd, env?: Record<string, string>) {
		const service = new McpService({ mcpRegistry });
		cleanup.push(() => service.dispose("quit"));
		const pi = Object.assign(fakePi(), { sessionKind: "worker" as const });
		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{ cwd, isProjectTrusted: () => true },
			pi,
			{ agentDir: root.agentDir, env },
		);
		expect(await service.whenAttachSettled(10_000)).toBe("settled");
		return service;
	}
	return { root, mcpRegistry, server, worker };
}

function connection(service: McpService) {
	const current = service.getConnection("fx");
	if (!current) throw new Error("missing fixture connection");
	return current;
}

// senpi#8654: count real stdio processes, not the session-local connection objects.
describe("task workers in one RPC host", () => {
	it("starts one process per launch identity for concurrent workers", async () => {
		const { root, server, worker } = fixture();
		setConfig(root, {
			fx: { ...server, env: { OMO_AST_GREP_PROJECT_CWD: root.cwd } },
			local: { ...stdioServer(["--pid-file", join(root.cwd, "server.pid")]), lifecycle: "eager" },
		});
		const workers = await Promise.all([worker(), worker(), worker()]);
		const pids = workers.map((service) => [requiredPid(service, "fx"), requiredPid(service, "local")]);
		expect(new Set(pids.flat()).size).toBe(2);
		expect(pids[0][0]).not.toBe(pids[0][1]);
		expect(pids).toEqual([pids[0], pids[0], pids[0]]);
	});

	it("keeps the original process callable across worker exits and a later attach", async () => {
		const { root, server, worker } = fixture();
		setConfig(root, { fx: { ...server, env: { PROJECT_CWD: root.cwd } } });
		const first = await worker();
		const pid = requiredPid(first, "fx");
		const second = await worker();
		await first.dispose("quit");
		expect(requiredPid(second, "fx")).toBe(pid);
		expect(
			await connection(second).client.callTool({ name: "tool_1", arguments: { value: "second" } }),
		).toMatchObject({ content: [{ text: "fixture tool_1 value=second mode=alpha" }] });
		await second.dispose("quit");
		expect(requiredPid(await worker(), "fx")).toBe(pid);
	});

	it("restarts a crashed server once for all surviving workers", async () => {
		const { root, worker } = fixture();
		const counter = join(root.agentDir, "starts");
		setConfig(root, {
			fx: {
				...stdioServer(["--tools", "1", "--crash-after", "2", "--spawn-counter-file", counter]),
				env: { PROJECT_CWD: root.cwd },
				lifecycle: "eager",
			},
		});
		const first = await worker();
		const second = await worker();
		const pid = requiredPid(first, "fx");
		const recovered = waitForReconnect(connection(first));
		for (const value of ["one", "two"])
			await connection(first).client.callTool({ name: "tool_1", arguments: { value } });
		await recovered;
		const replacement = requiredPid(first, "fx");
		expect(replacement).not.toBe(pid);
		expect(requiredPid(second, "fx")).toBe(replacement);
		expect(await readCounter(counter)).toBe(2);
		expect(await connection(second).client.callTool({ name: "tool_1" })).toMatchObject({
			content: [{ text: "fixture tool_1 value=ok mode=alpha" }],
		});
	});

	it("reaps idle servers when the RPC host shuts down", async () => {
		const { root, mcpRegistry, server, worker } = fixture();
		setConfig(root, { fx: server });
		const child = await worker();
		const pid = requiredPid(child, "fx");
		await child.dispose("quit");
		process.kill(pid, 0);
		const registry = new RpcSessionRegistry({
			agentDir: root.agentDir,
			mcpRegistry,
			createRuntime: async () => {
				throw new Error("no new sessions during shutdown");
			},
		});
		const router = new SessionCommandRouter(registry, new SessionEventWriter(() => {}), { cwd: root.cwd });
		await router.dispose();
		expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
	});

	it("separates different worker directories and session-dependent declarations", async () => {
		const { root, server, worker } = fixture();
		const other = makeRoot("other-worker", cleanup);
		setConfig(root, {
			fx: { ...server, env: { PROJECT_CWD: root.cwd } },
			private: { ...server, env: { PROJECT_CWD: root.cwd, LABEL: `\${SESSION_ID:-private}` } },
		});
		const first = await worker();
		const second = await worker();
		const elsewhere = await worker(other.cwd);
		expect(requiredPid(first, "fx")).not.toBe(requiredPid(elsewhere, "fx"));
		expect(requiredPid(first, "private")).not.toBe(requiredPid(second, "private"));
	});

	it.each([{ $env: "SESSION_ID" }, { $concat: ["prefix-", { $env: "SESSION_ID" }] }])(
		"keeps structured session references private even with identical resolved values (%j)",
		async (reference) => {
			const { root, server, worker } = fixture();
			setConfig(root, { fx: { ...server, env: { PROJECT_CWD: root.cwd, LABEL: reference } } });
			const env = { SESSION_ID: "same" };
			const a = await worker(root.cwd, env);
			const b = await worker(root.cwd, env);
			expect(requiredPid(a, "fx")).not.toBe(requiredPid(b, "fx"));
		},
	);
});
