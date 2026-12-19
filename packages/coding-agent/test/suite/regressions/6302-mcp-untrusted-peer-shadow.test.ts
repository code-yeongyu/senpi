// Regression: senpi#6302 / senpi#8334. An untrusted peer session sharing the process-wide MCP
// service in the same cwd produces `{ state: "untrusted" }` stubs for project-configured servers.
// Those non-enabled stubs must not shadow a live trusted session's enabled project server in
// McpService.#effectiveConfig, while the untrusted peer itself must receive neither tools nor
// access to that server's connection.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import mcpExtension from "../../../src/core/extensions/builtin/mcp/index.ts";
import { getMcpService, resetMcpServiceForTests } from "../../../src/core/extensions/builtin/mcp/service.ts";
import toolSearchExtension from "../../../src/core/extensions/builtin/tool-search/index.ts";
import { DefaultResourceLoader, type ResourceLoader } from "../../../src/core/resource-loader.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { LoadExtensionsResult } from "../../../src/index.ts";
import {
	cleanupRoots,
	makeRoot,
	stdioServer,
	type TestRoot,
	writeProjectConfig,
} from "../../mcp/fixtures/service-lifecycle.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const TOOL = "mcp_projfx_tool_1";
const REGISTRATION_TIMEOUT_MS = 8_000;

const cleanupTasks: Array<() => Promise<void>> = [];
const open = new Set<Harness>();
const originalAgentDir = process.env[ENV_AGENT_DIR];
let root: TestRoot;

function mcpExtensions(): Promise<LoadExtensionsResult> {
	return createTestExtensionsResult([
		{ path: "<builtin:tool-search>", factory: toolSearchExtension },
		{ path: "<builtin:mcp>", factory: mcpExtension },
	]);
}

function reloadableLoader(initial: LoadExtensionsResult): ResourceLoader {
	let current = initial;
	return {
		...createTestResourceLoader(),
		getExtensions: () => current,
		reload: async () => {
			current = await mcpExtensions();
		},
	};
}

function registeredNames(harness: Harness): string[] {
	return harness.session.getAllTools().map(({ name }) => name);
}

function untilToolRegistered(harness: Harness, name: string): Promise<void> {
	const service = getMcpService();
	return new Promise((resolve, reject) => {
		if (registeredNames(harness).includes(name)) {
			resolve();
			return;
		}
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error(`${name} never registered in session ${harness.session.sessionId}`));
		}, REGISTRATION_TIMEOUT_MS);
		const unsubscribe = service.onMcpRegistrationChanged(() => {
			if (!registeredNames(harness).includes(name)) return;
			clearTimeout(timeout);
			unsubscribe();
			resolve();
		});
	});
}

beforeEach(() => {
	resetMcpServiceForTests();
	root = makeRoot("6302-mcp-untrusted-peer-shadow", cleanupTasks);
	process.env[ENV_AGENT_DIR] = root.agentDir;
});

afterEach(async () => {
	for (const harness of [...open]) {
		await harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
		open.delete(harness);
		harness.cleanup();
	}
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = originalAgentDir;
	await cleanupRoots(cleanupTasks);
});

describe("senpi#6302: untrusted peer does not shadow a trusted session's project MCP server", () => {
	it(
		"trusted session keeps calling its project MCP tool after an untrusted peer attaches in the same cwd, and the untrusted peer gets no access",
		async () => {
			// Project-only MCP config (nothing in global <agentDir>/mcp.json).
			writeProjectConfig(root.cwd, {
				projfx: {
					...stdioServer(["--tools", "1"]),
					exposure: "direct",
					lifecycle: "eager",
				},
			});

			// Session A: trusted project session in root.cwd.
			const sessionA = await createHarness({
				cwd: root.cwd,
				projectTrusted: true,
				resourceLoader: reloadableLoader(await mcpExtensions()),
			});
			open.add(sessionA);
			await sessionA.getExtensionRunner().emit({ type: "session_start", reason: "startup" });
			await untilToolRegistered(sessionA, TOOL);
			const service = getMcpService();
			await service.whenAttachSettled(REGISTRATION_TIMEOUT_MS);

			const connectionBefore = service.getConnection("projfx");
			expect(connectionBefore).toBeDefined();
			const pidBefore = connectionBefore?.getRootPid();
			const generationBefore = connectionBefore?.generation;

			// Call before untrusted peer B attaches: succeeds.
			const before = await sessionA.session.executeTool(TOOL, { value: "before-peer" });
			expect(before).not.toHaveProperty("details.error");
			expect(getMessageText(before)).toContain("fixture tool_1 value=before-peer");

			// Session B: untrusted sidecar-like SDK session in the same cwd, sharing the process MCP
			// service with no saved project-trust decision (resolves project as untrusted).
			writeFileSync(
				join(root.agentDir, "settings.json"),
				JSON.stringify({ enabledBuiltinExtensions: ["tool-search", "mcp"] }),
			);
			const peerSettings = SettingsManager.create(root.cwd, root.agentDir);
			const peerLoader = new DefaultResourceLoader({
				cwd: root.cwd,
				agentDir: root.agentDir,
				settingsManager: peerSettings,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			});
			await peerLoader.reload();
			const { session: sessionB } = await createAgentSession({
				cwd: root.cwd,
				agentDir: root.agentDir,
				settingsManager: peerSettings,
				resourceLoader: peerLoader,
				model: sessionA.getModel(),
				sessionManager: SessionManager.inMemory(root.cwd),
			});
			try {
				await sessionB.bindExtensions({
					mode: "print",
					onError: ({ error }) => {
						throw new Error(error);
					},
				});
				await service.whenAttachSettled(REGISTRATION_TIMEOUT_MS);

				// (1) Trusted session A's connection was not retired and its tool call still succeeds.
				expect(service.getConnection("projfx")?.getRootPid()).toBe(pidBefore);
				expect(service.getConnection("projfx")?.generation).toBe(generationBefore);
				const afterAttach = await sessionA.session.executeTool(TOOL, { value: "after-peer-attach" });
				expect(afterAttach).not.toHaveProperty("details.error");
				expect(getMessageText(afterAttach)).toContain("fixture tool_1 value=after-peer-attach");

				// (2) Untrusted peer B is not offered the project server's tools and cannot invoke them.
				expect(sessionB.getAllTools().map(({ name }) => name)).not.toContain(TOOL);
				expect(sessionB.getActiveToolNames()).not.toContain(TOOL);
				await expect(sessionB.executeTool(TOOL, { value: "from-untrusted-peer" })).rejects.toThrow();
			} finally {
				await sessionB.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				sessionB.dispose();
			}
			await service.whenAttachSettled(REGISTRATION_TIMEOUT_MS);

			// Trusted session A keeps working after untrusted peer B quits.
			const afterQuit = await sessionA.session.executeTool(TOOL, { value: "after-peer-quit" });
			expect(afterQuit).not.toHaveProperty("details.error");
			expect(getMessageText(afterQuit)).toContain("fixture tool_1 value=after-peer-quit");
		},
		REGISTRATION_TIMEOUT_MS * 2,
	);
});
