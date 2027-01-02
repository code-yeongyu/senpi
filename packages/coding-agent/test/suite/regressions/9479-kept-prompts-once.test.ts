/** Prompts that several Stops kept are delivered once each, and none is left out (senpi#9479). */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

type Stage = "input" | "before_agent_start";
let harness: Harness;
let atHandler: Array<() => void>;
let holding: Array<() => void>;
/** The prompt whose handler is held; its later calls answer at once. */
let holdText: string | undefined;

afterEach(() => {
	for (const release of holding) release();
	harness.cleanup();
});

async function open(stage: Stage): Promise<void> {
	atHandler = [];
	holding = [];
	const extension = (pi: ExtensionAPI) => {
		const handler = async (text: string) => {
			if (!holdText || !text.includes(holdText)) return;
			holdText = undefined;
			const { promise, resolve } = Promise.withResolvers<void>();
			holding.push(resolve);
			atHandler.shift()?.();
			await promise;
		};
		if (stage === "input") pi.on("input", ({ text }) => handler(text));
		else pi.on("before_agent_start", ({ prompt }) => handler(prompt));
	};
	harness = await createHarness({
		persistSession: true,
		resourceLoader: createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([extension]) }),
	});
	harness.setResponses(Array.from({ length: 6 }, (_, index) => fauxAssistantMessage(`answer ${index}`)));
}

/** Sends `text` and stops while the extension's handler holds it. The handler ends normally afterwards. */
async function sendAndStop(text: string): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	atHandler.push(resolve);
	holdText = text;
	const sent = harness.session.prompt(text, { clientMessageId: text });
	await promise;
	await harness.session.stop();
	await sent;
	for (const release of holding.splice(0)) release();
	await harness.session.waitForSettledSessionWork();
}

async function send(text: string): Promise<void> {
	await harness.session.prompt(text, { clientMessageId: text });
	await harness.session.waitForSettledSessionWork();
}

/** The letters of the person's prompts, in the order the model got them. */
async function delivered(): Promise<string> {
	const entries = await harness.sessionManager.getEntries();
	const texts = entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "user"
			? [getMessageText(entry.message)]
			: entry.type === "custom_message"
				? [getMessageText(entry)]
				: [],
	);
	return texts
		.flatMap((text) => text.match(/\bprompt [A-Z]\b/g) ?? [])
		.join(" ")
		.replaceAll("prompt ", "");
}

describe.each<Stage>(["input", "before_agent_start"])("two prompts stopped in a %s handler", (stage) => {
	it("go with the resume once, and not again with the next prompt", async () => {
		await open(stage);
		await sendAndStop("prompt A");
		await sendAndStop("prompt B");

		await harness.session.resumeSession();
		await harness.session.waitForSettledSessionWork();
		await send("prompt D");

		expect(await delivered()).toBe("A B D");
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});

	it("both go ahead of the next prompt, and not again with the one after it", async () => {
		await open(stage);
		await sendAndStop("prompt A");
		await sendAndStop("prompt B");

		await send("prompt C");
		await send("prompt D");

		expect(await delivered()).toBe("A B C D");
		expect(harness.session.pausedHeldInputCount).toBe(0);
	});
});

it("a kept prompt goes once when the sender withdrew the prompt after it", async () => {
	await open("input");
	await sendAndStop("prompt A");
	const { promise, resolve } = Promise.withResolvers<void>();
	atHandler.push(resolve);
	holdText = "prompt B";
	const cancel = new AbortController();
	const withdrawn = harness.session.prompt("prompt B", { clientMessageId: "b", signal: cancel.signal });
	await promise;
	cancel.abort();
	// It ends with its handler.
	for (const release of holding.splice(0)) release();
	await expect(withdrawn).rejects.toThrow();

	await harness.session.resumeSession();
	await harness.session.waitForSettledSessionWork();
	await send("prompt D");

	expect(await delivered()).toBe("A D");
});
