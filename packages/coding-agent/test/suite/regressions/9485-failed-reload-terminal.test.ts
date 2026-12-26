import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9485: a reload that failed after the extensions were shut down starts the same instances again. The terminal
// extension then claimed the bundle it had parked, tore down "its previous" bundle, which was the same one, and refused
// every terminal call for the rest of the session. The real loader is used, so a good reload builds a new generation.
describe("terminals after a reload that failed half way (senpi#9485)", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	async function openSession(extensionFactories: ExtensionFactory[] = []) {
		const root = makeTempDir(join(tmpdir(), "senpi-9485-"));
		const agentDir = join(root, "agent");
		const cwd = join(root, "cwd");
		mkdirSync(agentDir);
		mkdirSync(cwd);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
			extensionFactories,
		});
		await loader.reload();
		harness = await createHarness({ persistSession: true, resourceLoader: loader });
		const { session } = harness;
		await session.bindExtensions({ mode: "rpc" });
		const call = async (tool: string, params: Record<string, unknown>): Promise<string> => {
			const { content } = await session.executeTool(tool, params);
			return content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		};
		return { session, loader, call };
	}

	it("keeps a running background job and starts new terminals", async () => {
		const { session, loader, call } = await openSession();
		await call("bash", { command: "cat", run_in_background: true });
		vi.spyOn(loader, "reload").mockRejectedValueOnce(new Error("resources unavailable (injected)"));

		await expect(session.reload()).rejects.toThrow("resources unavailable (injected)");

		expect(await call("bash_output", { bash_id: "bash_1" })).toContain("running");
		expect(await call("bash", { command: "echo started" })).toContain("started");
	});

	it("keeps them when the load repeated for a trust change during the shutdown fails", async () => {
		const { session, loader, call } = await openSession([
			(pi) => {
				pi.on("session_shutdown", (event) => {
					if (event.reason !== "reload" || harness === undefined) return;
					const { settingsManager } = harness;
					settingsManager.setProjectTrusted(!settingsManager.isProjectTrusted());
				});
			},
		]);
		await call("bash", { command: "cat", run_in_background: true });
		const load = loader.reload.bind(loader);
		const reloads = vi
			.spyOn(loader, "reload")
			.mockImplementationOnce(load)
			.mockRejectedValueOnce(new Error("resources unavailable (injected)"));

		await expect(session.reload()).rejects.toThrow("resources unavailable (injected)");

		expect(reloads).toHaveBeenCalledTimes(2);
		expect(await call("bash_output", { bash_id: "bash_1" })).toContain("running");
		expect(await call("bash", { command: "echo started" })).toContain("started");
	});

	it("hands the same terminals to the next reload that succeeds", async () => {
		const { session, loader, call } = await openSession();
		await call("bash", { command: "cat", run_in_background: true });
		vi.spyOn(loader, "reload").mockRejectedValueOnce(new Error("resources unavailable (injected)"));
		await expect(session.reload()).rejects.toThrow("resources unavailable (injected)");

		await session.reload();

		expect(await call("bash_output", { bash_id: "bash_1" })).toContain("running");
		expect(await call("bash", { command: "echo started" })).toContain("started");
	});
});
