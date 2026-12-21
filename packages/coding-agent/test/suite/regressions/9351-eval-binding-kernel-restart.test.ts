import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { JsonValue } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { EvalBindingScope, ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getMessageText } from "../harness.ts";

const hasPython = await promisify(execFile)("python3", ["--version"], { timeout: 5000 }).then(
	() => true,
	() => false,
);

// senpi#9351: lifecycle.kernel must be invalidated when an implicit restart replaces the kernel.
it.skipIf(!hasPython)(
	"aborts the prior lifecycle.kernel signal and issues a distinct live signal after a Python interpreter crash",
	async () => {
		const kernels: AbortSignal[] = [];
		const probe: ExtensionFactory = (api) => {
			api.registerEvalBinding({
				name: "kernelProbe",
				documentation: "kernelProbe() returns the dispatch count",
				javascript: 'globalThis.kernelProbe = () => tool.__eval_binding__({ name: "kernelProbe", input: null })',
				python: 'def kernelProbe(): return tool["__eval_binding__"](name="kernelProbe", input=None)',
				dispatch: async (_input, scope: EvalBindingScope): Promise<JsonValue> => {
					const kernel = scope.lifecycle?.kernel;
					if (kernel === undefined) throw new Error("missing kernel lifecycle");
					kernels.push(kernel);
					return `call-${kernels.length}`;
				},
			});
		};
		const tempDir = mkdtempSync(join(tmpdir(), "senpi-eval-binding-kernel-restart-"));
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			settingsManager: SettingsManager.inMemory({}),
			extensionFactories: [probe],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const harness = await createHarness({ resourceLoader: loader });
		const runPython = async (code: string): Promise<string> =>
			getMessageText(
				await harness.session.executeTool("eval", {
					language: "py",
					code,
					summary: "probe binding kernel lifecycle",
				}),
			);
		try {
			await harness.session.bindExtensions({});
			expect(await runPython("print(kernelProbe())")).toContain("call-1");
			await runPython("import os\nos._exit(1)").catch(() => "");
			expect(await runPython("print(kernelProbe())")).toContain("call-2");

			expect(kernels).toHaveLength(2);
			const [before, after] = kernels;
			expect(before?.aborted).toBe(true);
			expect(before?.reason).toBe("reset");
			expect(after).not.toBe(before);
			expect(after?.aborted).toBe(false);
		} finally {
			harness.cleanup();
			rmSync(tempDir, { recursive: true, force: true });
		}
	},
);
