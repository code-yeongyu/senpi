/** Two sessions of one program that declare one server name with different settings have a connection each (senpi#9615). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { capturingPi, registeredTool } from "../../mcp/fixtures/register-call.ts";
import {
	attach,
	cleanupRoots,
	makeRoot,
	readCounter,
	setConfig,
	stdioServer,
	type TestRoot,
	writeProjectConfig,
} from "../../mcp/fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
let service: McpService;

afterEach(async () => {
	await service.dispose("quit");
	await cleanupRoots(cleanupTasks);
});

/** A session whose `fx` server offers `tools` tools; its processes are counted in `counter`. */
async function session(name: string, tools: number, root: TestRoot = makeRoot(name, cleanupTasks)) {
	const counter = join(root.agentDir, "spawns.txt");
	setConfig(root, {
		fx: {
			...stdioServer(["--tools", String(tools), "--spawn-counter-file", counter]),
			exposure: "search",
			lifecycle: "eager",
		},
	});
	const pi = capturingPi();
	await attach(service, root, "startup", true, pi);
	await service.whenAttachSettled(8_000);
	const call = (tool: string) =>
		registeredTool(pi, tool).execute("call", { value: name }, undefined, undefined, {} as never);
	return { pi, root, counter, call, pid: () => service.getConnection("fx", pi)?.getRootPid() };
}

const startTwo = async () => {
	service = new McpService({ servesManySessions: true });
	return [await session("first", 1), await session("second", 2)] as const;
};
const textOf = (result: { content: readonly { type: string; text?: string }[] }) =>
	result.content.map((block) => block.text ?? "").join("");

it("gives each its own: status, calls, logs and counters", async () => {
	const [first, second] = await startTwo();

	expect(first.pid()).toBeGreaterThan(0);
	expect(second.pid()).toBeGreaterThan(0);
	expect(first.pid()).not.toBe(second.pid());
	expect(await service.getServerExposureStatus("fx", first.pi)).toMatchObject({ toolCount: 1 });
	expect(await service.getServerExposureStatus("fx", second.pi)).toMatchObject({ toolCount: 2 });
	expect(textOf(await first.call("mcp_fx_tool_1"))).toContain("value=first");
	expect(textOf(await second.call("mcp_fx_tool_2"))).toContain("value=second");

	service.recordCall("fx", 5, false, first.pi);
	expect(service.getOwnServerSnapshots(first.pi)).toMatchObject([{ name: "fx", counters: { callCount: 1 } }]);
	expect(service.getOwnServerSnapshots(second.pi)).toMatchObject([{ name: "fx", counters: { callCount: 0 } }]);
});

it("reconnects only the caller's, and the other's tools go on", async () => {
	const [first, second] = await startTwo();
	const [firstPid, secondPid] = [first.pid(), second.pid()];

	await service.reconnectServer("fx", first.pi);
	await attach(service, first.root, "reload", true, first.pi);
	await service.whenAttachSettled(8_000);

	expect(first.pid()).not.toBe(firstPid);
	expect(second.pid()).toBe(secondPid);
	expect(textOf(await second.call("mcp_fx_tool_2"))).toContain("value=second");
	expect(textOf(await first.call("mcp_fx_tool_1"))).toContain("value=first");
});

it("ends only the server of the session that leaves", async () => {
	const [first, second] = await startTwo();
	const firstPid = first.pid();

	await service.releaseSession(second.pi, "quit");

	expect(service.getSnapshot().connectionCount).toBe(1);
	expect(first.pid()).toBe(firstPid);
	expect(textOf(await first.call("mcp_fx_tool_1"))).toContain("value=first");
});

it("keeps a project's server of one folder going when the same project's session in another folder leaves", async () => {
	service = new McpService({ servesManySessions: true });
	const declared = { fx: { ...stdioServer(["--tools", "1"]), exposure: "search", lifecycle: "eager" } };
	const [first, second] = [makeRoot("tree-one", cleanupTasks), makeRoot("tree-two", cleanupTasks)];
	const open = async (cwd: string) => {
		writeProjectConfig(cwd, declared);
		const pi = capturingPi();
		await attach(service, { cwd, agentDir: first.agentDir }, "startup", true, pi);
		await service.whenAttachSettled(8_000);
		return pi;
	};
	const [one, two] = [await open(first.cwd), await open(second.cwd)];
	expect(service.getConnection("fx", one)?.getRootPid()).not.toBe(service.getConnection("fx", two)?.getRootPid());

	await service.releaseSession(one, "quit");

	const tool = registeredTool(two, "mcp_fx_tool_1");
	expect(textOf(await tool.execute("call", { value: "mine" }, undefined, undefined, {} as never))).toContain(
		"value=mine",
	);
});

it.each([
	["", "/"],
	["/", ""],
])(
	"keeps a project's server going when its first session leaves and both wrote the folder differently (%j, %j)",
	async (...ends) => {
		service = new McpService({ servesManySessions: true });
		const { cwd, agentDir } = makeRoot("spelling", cleanupTasks);
		writeProjectConfig(cwd, { fx: { ...stdioServer(["--tools", "1"]), exposure: "search", lifecycle: "eager" } });
		const [one, two] = [capturingPi(), capturingPi()];
		await attach(service, { cwd: cwd + ends[0], agentDir }, "startup", true, one);
		await attach(service, { cwd: cwd + ends[1], agentDir }, "startup", true, two);
		await service.whenAttachSettled(8_000);
		expect(service.getSnapshot().connectionCount).toBe(1);

		await service.releaseSession(one, "quit");

		const tool = registeredTool(two, "mcp_fx_tool_1");
		expect(textOf(await tool.execute("call", { value: "mine" }, undefined, undefined, {} as never))).toContain(
			"value=mine",
		);
	},
);

it("offers a server once to a session whose project declares what a peer has globally", async () => {
	service = new McpService({ servesManySessions: true });
	const global = await session("global", 1);
	// One person's agent folder: the peer's settings and the project's are the same to the letter.
	const { agentDir } = global.root;
	const { cwd } = makeRoot("project", cleanupTasks);
	writeProjectConfig(cwd, JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).mcpServers);
	const pi = capturingPi();

	await attach(service, { cwd, agentDir }, "startup", true, pi);
	await service.whenAttachSettled(8_000);

	expect([...pi.toolDefinitions.keys()].filter((name) => name.startsWith("mcp_fx"))).toEqual(["mcp_fx_tool_1"]);
	expect(service.getConnection("fx", pi)?.getRootPid()).not.toBe(global.pid());
});

it("still shares one server process between equal settings", async () => {
	service = new McpService({ servesManySessions: true });
	const first = await session("first", 1);
	const second = await session("second", 1, first.root);

	expect(second.pid()).toBe(first.pid());
	expect(await readCounter(first.counter)).toBe(1);
});
