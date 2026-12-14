import { afterEach, expect, it, vi } from "vitest";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { createMcpPromptCommandSync } from "../../src/core/extensions/builtin/mcp/prompts.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness } from "../suite/harness.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function twoServers() {
	const changing = new MrtrScript([]);
	const stable = new MrtrScript([]);
	const first = await startMrtrServer(changing);
	cleanup.push(first.close);
	const second = await startMrtrServer(stable);
	cleanup.push(second.close);
	const service = new McpService();
	cleanup.push(() => service.dispose("quit"));
	let owner: ExtensionAPI | undefined;
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerMcpServer("changing", { type: "http", url: first.url, auth: false, exposure: "direct" });
				pi.registerMcpServer("stable", { type: "http", url: second.url, auth: false, exposure: "direct" });
			},
			(pi) => {
				owner = pi;
				return createMcpExtension(service)(pi);
			},
		],
	});
	cleanup.push(async () => harness.cleanup());
	await harness.session.bindExtensions({ mode: "tui" });
	expect(await service.whenAttachSettled(10_000)).toBe("settled");
	const connection = service.getConnection("changing");
	const peer = service.getConnection("stable");
	if (!owner || !connection || !peer) throw new Error("Missing TUI catalog");
	const pi = owner;
	const lists = (script: MrtrScript) => script.methodLog.filter((method) => method === "tools/list").length;
	// The connect signal can fire while startup still owns registration and skip its re-list.
	// Exercise a connect refresh after both catalogs settle, before switching to fake timers.
	const changingLists = lists(changing);
	const stableLists = lists(stable);
	expect(Math.min(changingLists, stableLists)).toBeGreaterThanOrEqual(1);
	connection.markToolsChanged("connect");
	peer.markToolsChanged("connect");
	await waitForCondition(() => lists(changing) > changingLists && lists(stable) > stableLists, 10_000);
	expect(pi.getAllTools().map((tool) => tool.name)).toContain("mcp_stable_fixture");

	const update = async () => {
		changing.tools = [{ name: "updated", inputSchema: { type: "object" } }];
		const registered = new Promise<void>((resolve) => {
			const off = service.onMcpRegistrationChanged(() => {
				if (!pi.getAllTools().some((tool) => tool.name === "mcp_changing_updated")) return;
				off();
				resolve();
			});
		});
		connection.markToolsChanged();
		await vi.advanceTimersByTimeAsync(1000);
		await registered;
	};
	return { changing, stable, service, pi, connection, update, runner: harness.getExtensionRunner() };
}

// #8611: an idle terminal must not schedule its next refresh while publishing the previous one.
it("stays idle for 30 seconds after a zero-TTL tools and prompts update", async () => {
	const { changing, service, pi, connection, update } = await twoServers();
	changing.toolsListExtra = { ttlMs: 0 };
	changing.promptsListExtra = { ttlMs: 0 };
	vi.useFakeTimers();
	const changes = vi.fn();
	connection.onToolsChanged(changes);
	await update();
	const listed = [...changing.methodLog];
	await vi.advanceTimersByTimeAsync(30_000);
	expect(changes).toHaveBeenCalledTimes(1);
	expect(changing.methodLog).toEqual(listed);
	service.noteMcpTurnStart(pi);
	expect(changes).toHaveBeenCalledTimes(1);
});

it("publishes a changed server without registering the other server's tools again", async () => {
	const { pi, stable, update, runner } = await twoServers();
	const original = runner.getToolDefinition("mcp_stable_fixture");
	if (!original) throw new Error("Missing registered stable tool");
	const registrations = vi.spyOn(pi, "registerTool");
	const requests = [...stable.methodLog];
	vi.useFakeTimers();
	await update();
	const names = registrations.mock.calls.map(([tool]) => tool.name);
	expect(names).toContain("mcp_changing_updated");
	expect(names).not.toContain("mcp_stable_fixture");
	expect(runner.getToolDefinition("mcp_stable_fixture")).toBe(original);
	expect(stable.methodLog).toEqual(requests);
	expect(runner.getToolDefinition("mcp_stable_fixture")?.parameters).toBe(original.parameters);
});

it("refreshes expired prompts on command lookup, never during registration", async () => {
	const { changing, service, pi, connection, update } = await twoServers();
	changing.promptsListExtra = { ttlMs: 100 };
	vi.useFakeTimers();
	await update();
	const commands = createMcpPromptCommandSync(service, pi);
	const changes = vi.fn();
	connection.onToolsChanged(changes);
	try {
		await vi.advanceTimersByTimeAsync(200);
		commands.register();
		expect(changes).not.toHaveBeenCalled();
		expect(commands.list().has("mcp:changing:fixture")).toBe(true);
		expect(changes).toHaveBeenCalledTimes(1);
	} finally {
		commands.dispose();
	}
});
