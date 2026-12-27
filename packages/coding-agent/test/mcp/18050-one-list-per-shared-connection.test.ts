import { afterEach, expect, it } from "vitest";
import { HostMcpRegistry } from "../../src/core/extensions/builtin/mcp/host-registry.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { SharedMcpLease } from "../../src/core/extensions/builtin/mcp/shared-lease.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { attach, cleanupRoots, fakePi, makeRoot, setConfig, waitForCondition } from "./fixtures/service-lifecycle.ts";

const SESSIONS = 12;
const cleanup: Array<() => Promise<void>> = [];
const services: McpService[] = [];
const registries: HostMcpRegistry[] = [];
afterEach(async () => {
	await Promise.all(services.splice(0).map((service) => service.dispose("quit")));
	for (const registry of registries.splice(0)) await registry.dispose();
	await cleanupRoots(cleanup);
});

const offers = (pi: ReturnType<typeof fakePi>, name: string) => pi.registeredTools.includes(name);
const tool = (name: string) => ({ name, inputSchema: { type: "object" } });

async function sessionsOnOneConnection() {
	const root = makeRoot("one-list", cleanup);
	const script = new MrtrScript([]);
	const server = await startMrtrServer(script);
	cleanup.push(server.close);
	setConfig(root, { fx: { type: "http", url: server.url, auth: false, lifecycle: "eager" } });
	const registry = new HostMcpRegistry();
	registries.push(registry);
	const sessions = [];
	for (let index = 0; index < SESSIONS; index++) {
		const service = new McpService({ mcpRegistry: registry });
		services.push(service);
		const pi = fakePi();
		await attach(service, root, "startup", true, pi);
		await service.whenAttachSettled(10_000);
		sessions.push({ service, pi });
	}
	const lease = sessions[0]?.service.getConnection("fx");
	if (!(lease instanceof SharedMcpLease)) throw new Error("expected the sessions to share one connection");
	const lists = () => script.methodLog.filter((method) => method === "tools/list").length;
	return { script, sessions, lists, connection: lease.shared.connection };
}

// oh-my-openagent#18050: every session of a host asked the server for the list its shared connection had just fetched.
it("lists a server's tools once per change for all sessions of one connection", async () => {
	const { script, sessions, lists, connection } = await sessionsOnOneConnection();
	const before = lists();
	script.tools = [tool("fixture"), tool("added")];

	connection.markToolsChanged();

	await waitForCondition(() => sessions.every(({ pi }) => offers(pi, "mcp_fx_added")), 10_000);
	expect(lists() - before).toBe(1);
});

it("leaves no session with the first list when the server changes its tools twice in a row", async () => {
	const { script, sessions, lists, connection } = await sessionsOnOneConnection();
	const before = lists();
	let answers = 0;
	Object.defineProperty(script, "tools", {
		// The server answers the first change with a list its second change has already replaced.
		get: () => {
			if (++answers > 1) return [tool("fixture"), tool("newest")];
			connection.markToolsChanged();
			return [tool("fixture"), tool("outdated")];
		},
	});

	connection.markToolsChanged();

	await waitForCondition(() => sessions.every(({ pi }) => offers(pi, "mcp_fx_newest")), 10_000);
	expect(lists() - before).toBe(2);
});
