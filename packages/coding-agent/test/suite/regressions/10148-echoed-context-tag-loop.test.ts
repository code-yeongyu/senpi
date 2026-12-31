import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import { createGoal, readGoal } from "../../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../../src/core/extensions/builtin/goal/store-ref.ts";
import ttsrExtension from "../../../src/core/extensions/builtin/ttsr/index.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";
import { expectTtsrActivation } from "../ttsr-activation-assertions.ts";

const ANSWER = "The build is green and the pull request is merged.";
const ECHO = [
	"<environment_context/>",
	"Stop.",
	"",
	"(End.)",
	"STOP.",
	"",
	"<system-reminder/>",
	"(Done.)",
	"End.",
	"",
].join("\n");
const ACTIVATION = { owner: "echoed-context-tag", rules: ["echoed-context-tag"] };

// senpi#10148
describe("a reply that echoes engine context tags after its answer", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function start(
		options: { model?: string; goal?: boolean; flag?: readonly [string, string | boolean] } = {},
	): Promise<Harness> {
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: options.model ?? "gemini-4-test" }],
			extensionFactories: options.goal ? [goalExtension, ttsrExtension] : [ttsrExtension],
			...(options.flag ? { extensionFlagValues: new Map([options.flag]) } : {}),
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return harness;
	}

	const replies = (harness: Harness) =>
		harness.session.messages
			.filter((message) => message.role === "assistant")
			.map((message) => [message.stopReason, getMessageText(message)]);
	const nudges = (harness: Harness) =>
		harness.session.messages.filter(
			(message) => message.role === "custom" && message.customType === "ttsr-injection",
		);

	it("runs the input queued behind it once and keeps the answer as a completed reply", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage([fauxText(`${ANSWER}\n${ECHO.repeat(400)}`)]),
			fauxAssistantMessage([fauxText("the follow-up is answered")]),
		]);
		let queued = false;
		harness.session.subscribe((event) => {
			if (event.type !== "message_update" || queued) return;
			queued = true;
			void harness.session.followUp("and the follow-up?");
		});

		await harness.session.prompt("status?");

		expect(replies(harness)).toEqual([
			["stop", ANSWER],
			["stop", "the follow-up is answered"],
		]);
		expect(harness.faux.getCallLog()).toHaveLength(2);
		expect(nudges(harness)).toEqual([]);
		expect(harness.eventsOfType("agent_end").every((event) => event.aborted !== true)).toBe(true);
		expectTtsrActivation(await harness.sessionManager.getEntries(), { ...ACTIVATION, remediation: "trim" });
	});

	it("trims a short echo off a reply that ended by itself, and keeps its tool call", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage([fauxText(`${ANSWER}\n<environment_context/>\n(Done.)`), fauxToolCall("missing", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("finished")]),
		]);

		await harness.session.prompt("status?");

		expect(replies(harness)).toEqual([
			["toolUse", ANSWER],
			["stop", "finished"],
		]);
	});

	it("corrects a reply that holds nothing but the echo", async () => {
		const harness = await start();
		harness.setResponses([
			fauxAssistantMessage([fauxText(ECHO.repeat(40))]),
			fauxAssistantMessage([fauxText(ANSWER)]),
		]);

		await harness.session.prompt("status?");

		expect(nudges(harness)).toHaveLength(1);
		expect(replies(harness).at(-1)).toEqual(["stop", ANSWER]);
		expectTtsrActivation(await harness.sessionManager.getEntries(), { ...ACTIVATION, remediation: "nudge" });
	});

	it.each([
		["a clean reply", ANSWER],
		["an echoed one", `${ANSWER}\n${ECHO.repeat(40)}`],
	])("goes on with an active goal after %s", async (_name, text) => {
		const harness = await start({ goal: true });
		const ref = goalStoreRef(harness.sessionManager, harness.tempDir);
		await createGoal(ref, "Merge the pull request");
		harness.setResponses([
			fauxAssistantMessage([fauxText(text)]),
			fauxAssistantMessage([fauxToolCall("update_goal", { status: "complete" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("The goal is complete.")]),
		]);

		const completed = new Promise<void>((resolve) => {
			harness.session.subscribe((event) => {
				if (event.type === "tool_execution_end" && event.toolName === "update_goal") resolve();
			});
		});

		await harness.session.prompt("go on");
		await completed;
		await harness.session.waitForIdle();

		expect((await readGoal(ref))?.status).toBe("complete");
		expect(replies(harness)[0]).toEqual(["stop", ANSWER]);
	});

	it.each([
		["another model", { model: "claude-test" }],
		["a session that disabled the rule", { flag: ["ttsr-rules-disabled", "echoed-context-tag"] as const }],
		["a session that disabled stream rules", { flag: ["ttsr-disabled", true] as const }],
	])("does not touch the reply of %s", async (_name, options) => {
		const harness = await start(options);
		const text = `${ANSWER}\n<environment_context/>\n(Done.)\n<system-reminder/>\nStop.`;
		harness.setResponses([fauxAssistantMessage([fauxText(text)])]);

		await harness.session.prompt("status?");

		expect(replies(harness)).toEqual([["stop", text]]);
	});
});
