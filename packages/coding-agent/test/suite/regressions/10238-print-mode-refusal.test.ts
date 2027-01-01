// senpi#10238. A declined reply leaves the session's messages. Print mode still reports it.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import * as output from "../../../src/core/output-guard.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createHarness, type Harness } from "../harness.ts";

const declined = fauxAssistantMessage("", {
	stopReason: "error",
	stopDetails: { type: "refusal" },
	errorMessage: "Declined under the usage policy",
});
const call = () => fauxAssistantMessage([fauxToolCall("look", {})], { stopReason: "toolUse" });
let stdout = "";
let stderr = "";
const harnesses: Harness[] = [];
beforeEach(() => {
	stdout = stderr = "";
	vi.spyOn(output, "writeRawStdout").mockImplementation((text) => {
		stdout += text;
	});
	vi.spyOn(console, "error").mockImplementation((text) => {
		stderr += text;
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function setup(policyRefusalRecovery = false) {
	const h = await createHarness({
		settings: { retry: { policyRefusalRecovery } },
		tools: [
			{
				name: "look",
				label: "Look",
				description: "Look",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "seen" }], details: {} }),
			},
		],
	});
	harnesses.push(h);
	const print = (mode: "text" | "json" = "text") =>
		runPrintMode(
			{ session: h.session, setRebindSession() {}, dispose: async () => {} } as unknown as AgentSessionRuntime,
			{ mode, initialMessage: "task" },
		);
	return { h, print };
}

it.each(["text", "json"] as const)("ends with 1 when the model declines (%s)", async (mode) => {
	const { h, print } = await setup();
	h.setResponses([call(), declined]);
	expect(await print(mode)).toBe(1);
	if (mode === "text") {
		expect(stderr).toContain("Declined under the usage policy");
		expect(stdout).toBe("");
	}
});

it("does not print the answer of an earlier run", async () => {
	const { h, print } = await setup();
	h.setResponses([fauxAssistantMessage("earlier answer"), declined]);
	await h.session.prompt("before");
	expect(await print()).toBe(1);
	expect(stdout).toBe("");
});

it("prints the answer that followed a declined request", async () => {
	const { h, print } = await setup(true);
	h.setResponses([call(), declined, fauxAssistantMessage("done without it")]);
	expect(await print()).toBe(0);
	expect(stdout).toBe("done without it\n");
});
