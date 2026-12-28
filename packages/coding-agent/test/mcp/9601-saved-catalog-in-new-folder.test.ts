import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { capturingPi } from "./fixtures/register-call.ts";
import { cleanupRoots, makeRoot, stdioServer, type TestRoot } from "./fixtures/service-lifecycle.ts";

// senpi#9601: an extension's local server starts in the session's folder, and that folder was part of the key its saved
// tool list is found by. In a new folder its tools joined after the first request, which rewrote the cached prompt.
const cleanups: Array<() => Promise<void>> = [];
afterEach(() => cleanupRoots(cleanups));

/** A session in `folder` whose server's start is held until `gate` exists. */
async function session(root: TestRoot, folder: string, gate: string, extraArgs: string[] = []) {
	const cwd = join(root.cwd, folder);
	mkdirSync(cwd, { recursive: true });
	const service = new McpService();
	cleanups.push(() => service.dispose("quit"));
	const pi = capturingPi();
	const config = { ...stdioServer(["--start-gate", gate, ...extraArgs]), exposure: "direct", startupTimeoutMs: 1 };
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{
			cwd,
			isProjectTrusted: () => true,
			getRegisteredMcpServers: () => [{ name: "fx", config, extensionPath: "<fixture>", registrationCwd: cwd }],
		},
		pi,
		{ agentDir: root.agentDir },
	);
	return { service, pi };
}

const served = (pi: { activeTools: string[] }) => pi.activeTools.filter((name) => name.startsWith("mcp_")).sort();

/** The tools a finished first session saved; the gate is closed again, so the next server start is held. */
async function savedByFirstSession(root: TestRoot, gate: string): Promise<string[]> {
	writeFileSync(gate, "");
	const first = await session(root, "one", gate);
	expect(await first.service.whenAttachSettled(10_000)).toBe("settled");
	await first.service.dispose("quit");
	rmSync(gate);
	expect(served(first.pi)).not.toEqual([]);
	return served(first.pi);
}

describe("the saved tool list of an extension's local server (senpi#9601)", () => {
	it("serves the first request in a new folder, and the server is asked again there", async () => {
		const root = makeRoot("9601-new-folder", cleanups);
		const gate = join(root.agentDir, "start");
		const saved = await savedByFirstSession(root, gate);

		const second = await session(root, "two", gate);
		expect(served(second.pi)).toEqual(saved);

		writeFileSync(gate, "");
		expect(await second.service.whenAttachSettled(10_000)).toBe("settled");
		expect(second.service.getConnection("fx")?.state).toBe("connected");
		expect(served(second.pi)).toEqual(saved);
	});

	it("does not serve another server under the same name", async () => {
		const root = makeRoot("9601-other-server", cleanups);
		const gate = join(root.agentDir, "start");
		await savedByFirstSession(root, gate);

		const other = await session(root, "two", gate, ["--tools", "2"]);

		expect(served(other.pi)).toEqual([]);
		writeFileSync(gate, "");
		expect(await other.service.whenAttachSettled(10_000)).toBe("settled");
	});
});
