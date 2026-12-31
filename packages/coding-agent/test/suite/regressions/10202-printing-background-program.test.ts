import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { createLocalBashOperations } from "../../../src/core/tools/bash.ts";
import { OUTPUT_CUT_NOTE } from "../../../src/core/tools/shell-operations.ts";
import { killTrackedDetachedChildren } from "../../../src/utils/shell.ts";

// senpi#10202: a program left with `&` that kept printing held its command until the time limit.
afterEach(() => killTrackedDetachedChildren());

async function run(command: string) {
	let output = "";
	const { exitCode } = await createLocalBashOperations().exec(command, tmpdir(), {
		onData: (data) => {
			output += data.toString();
		},
		timeout: 20,
	});
	return { exitCode, output };
}

it("gives the command back beside a program that prints on, and says that its output stops there", async () => {
	const { exitCode, output } = await run("while :; do echo tick; sleep 0.05; done &\necho up; exit 7");
	expect(exitCode).toBe(7);
	expect(output).toContain("up\n");
	expect(output.endsWith(OUTPUT_CUT_NOTE)).toBe(true);
});

it("says nothing beside a program that is quiet", async () => {
	expect(await run("sleep 30 &\necho up; exit 7")).toEqual({ exitCode: 7, output: "up\n" });
});
