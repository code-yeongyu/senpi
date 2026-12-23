import { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { registerMcpCommands } from "../../../src/core/extensions/builtin/mcp/commands.ts";
import { McpManagerView } from "../../../src/core/extensions/builtin/mcp/manager-view.ts";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { StaleExtensionContextError } from "../../../src/core/extensions/stale-context-error.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { initTheme, theme } from "../../../src/modes/interactive/theme/theme.ts";
import { createUi } from "../../mcp/fixtures/commands.ts";
import { cleanupRoots, fakePi, makeRoot, setConfig, stdioServer } from "../../mcp/fixtures/service-lifecycle.ts";
import { createHarness } from "../harness.ts";

// senpi#9563: the session was closed or replaced while its own reconnect ran, and the internal message for extension
// authors reached the user. The server and the reconnect are real; only the moment the session goes is chosen here.
const cleanup: Array<() => Promise<void>> = [];
const originalAgentDir = process.env[ENV_AGENT_DIR];

beforeEach(() => initTheme("dark"));
afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupRoots(cleanup);
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
});

async function setup(replaced = true) {
	const root = makeRoot("9563", cleanup);
	process.env[ENV_AGENT_DIR] = root.agentDir;
	setConfig(root, { linear: { ...stdioServer(["--tools", "1"]), auth: false } });
	const service = new McpService();
	cleanup.push(() => service.dispose("quit"));
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{ cwd: root.cwd, isProjectTrusted: () => true },
		fakePi(),
		{ agentDir: root.agentDir },
	);
	await service.whenAttachSettled();
	const harness = await createHarness({ extensionFactories: [(pi) => registerMcpCommands(pi, service)] });
	cleanup.push(async () => harness.cleanup());
	const ui = createUi();
	const tui = new TUI(new VirtualTerminal(120, 36));
	tui.requestRender = () => {};
	cleanup.push(async () => tui.stop());
	ui.custom = async <T>(factory: Parameters<typeof ui.custom<T>>[0]): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			Promise.resolve(factory(tui, theme, new KeybindingsManager(), resolve)).catch(reject);
		});
	const errors: string[] = [];
	await harness.session.bindExtensions({
		uiContext: ui,
		mode: "tui",
		onError: ({ error }) => void errors.push(error),
	});
	const runner = harness.getExtensionRunner();
	const reconnect = service.reconnectServer.bind(service);
	vi.spyOn(service, "reconnectServer").mockImplementation(async (name) => {
		await reconnect(name);
		if (replaced) runner.invalidate();
	});
	return { service, harness, ui, errors };
}

describe("MCP reconnect in a session that is replaced meanwhile (#9563)", () => {
	it("ends the typed command without an error, with the server connected", async () => {
		const { service, harness, ui, errors } = await setup();

		await harness.session.prompt("/mcp reconnect linear");

		expect(errors).toEqual([]);
		expect(JSON.stringify(ui.notifications)).not.toContain("stale");
		expect(service.getConnection("linear")?.state).toBe("connected");
	});

	it("still reports a failed attach while its own session is alive", async () => {
		const { service, harness, ui } = await setup(false);
		vi.spyOn(service, "attachSession").mockRejectedValue(new StaleExtensionContextError("another session is gone"));

		await harness.session.prompt("/mcp reconnect linear");

		expect(JSON.stringify(ui.notifications)).toContain("MCP reconnect linear failed: another session is gone");
	});

	it("says in the /mcp manager that the server connected", async () => {
		const { service, harness, errors } = await setup();
		const choices: Array<string | undefined> = ["linear", "reconnect", undefined, undefined];
		const details: string[] = [];
		vi.spyOn(McpManagerView.prototype, "menu").mockImplementation(async (build) => {
			const menu = await build();
			if (menu.details) details.push(menu.details);
			return choices.shift();
		});

		await harness.session.prompt("/mcp");

		expect(details).toEqual(["MCP reconnect linear connected"]);
		expect(errors).toEqual([]);
		expect(service.getConnection("linear")?.state).toBe("connected");
	});
});
