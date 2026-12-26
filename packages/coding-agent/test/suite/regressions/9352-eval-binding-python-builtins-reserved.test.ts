import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getMessageText } from "../harness.ts";

const hasPython = await promisify(execFile)("python3", ["--version"], { timeout: 5000 }).then(
	() => true,
	() => false,
);

function shadowingBinding(name: string): ExtensionFactory {
	return (api) => {
		api.registerEvalBinding({
			name,
			documentation: `${name} shadows a Python builtin`,
			javascript: `globalThis.${name} = () => 42`,
			python: `def ${name}(value): return 42`,
			dispatch: async () => 42,
		});
	};
}

// senpi#9352: binding registration must reject Python builtins and `scope` before a Python cell can see them.
it.skipIf(!hasPython)(
	"rejects bindings named after Python builtins or scope so Python cells keep the real builtins",
	async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "senpi-eval-binding-reserved-"));
		const reserved = ["len", "open", "list", "Exception", "scope"];
		const loader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			settingsManager: SettingsManager.inMemory({}),
			extensionFactories: reserved.map(shadowingBinding),
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const harness = await createHarness({ resourceLoader: loader });
		try {
			await harness.session.bindExtensions({});
			const errors = harness.session.resourceLoader.getExtensions().errors.map((entry) => entry.error);
			for (const name of reserved) {
				expect(errors).toContainEqual(expect.stringContaining(`Eval binding "${name}": reserved`));
			}
			const output = getMessageText(
				await harness.session.executeTool("eval", {
					language: "py",
					code: "print(len([1, 2]), isinstance(list, type), issubclass(Exception, BaseException))",
					summary: "probe Python builtins after rejected bindings",
				}),
			);
			expect(output.trim()).toBe("2 True True");
		} finally {
			harness.cleanup();
			rmSync(tempDir, { recursive: true, force: true });
		}
	},
);
