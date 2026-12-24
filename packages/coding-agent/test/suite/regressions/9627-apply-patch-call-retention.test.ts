import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const indexPath = fileURLToPath(
	new URL("../../../src/core/extensions/builtin/gpt-apply-patch/index.ts", import.meta.url),
);

// senpi#9627: a module-level map kept the patch text of every finished call until the process exited, about 1.12 heap
// bytes per patch character. It runs under Bun because long sessions run on Bun's JSC.
describe("apply_patch call retention", () => {
	it("keeps no patch text once the cards of finished calls are gone", () => {
		const output = execFileSync(
			"bun",
			[
				"--eval",
				`
import { heapStats } from "bun:jsc";
import { createApplyPatchTool } from ${JSON.stringify(indexPath)};
const gc = async () => { for (let i = 0; i < 3; i++) { await new Promise(setImmediate); Bun.gc(true); } return heapStats().heapSize; };
const theme = { fg: (_name, text) => text, bg: (_name, text) => text, bold: (text) => text, inverse: (text) => text };
const tool = createApplyPatchTool();
const renderCall = (call) => {
	const body = Array.from({ length: 400 }, (_, line) => "+call " + call + " line " + line + " of the added file").join("\\n");
	const args = { input: "*** Begin Patch\\n*** Add File: added-" + call + ".txt\\n" + body + "\\n*** End Patch" };
	const context = { args, toolCallId: "call-" + call, invalidate() {}, lastComponent: undefined, state: {}, cwd: "/", executionStarted: true, argsComplete: true, isPartial: false, expanded: false, showImages: false, isError: false };
	return { chars: args.input.length, text: tool.renderCall(args, theme, context).render(120).join("").trim() };
};
renderCall(0);
const before = await gc();
let chars = 0;
let text = "";
for (let call = 1; call <= 200; call++) {
	const rendered = renderCall(call);
	chars += rendered.chars;
	text = rendered.text;
}
const after = await gc();
console.log(JSON.stringify({ retainedPerPatchChar: (after - before) / chars, text }));
`,
			],
			{ encoding: "utf8", timeout: 20_000 },
		);
		const result = JSON.parse(output.trim().split("\n").at(-1) ?? "{}") as {
			retainedPerPatchChar: number;
			text: string;
		};
		expect(result.text).toBe("apply_patch: Patching: added-200.txt");
		expect(result.retainedPerPatchChar).toBeLessThan(0.5);
	});
});
