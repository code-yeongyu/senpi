import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { clientInputFingerprint, type RpcClientInput } from "../../../src/modes/rpc/client-admission-record.ts";
import { handleClientInput } from "../../../src/modes/rpc/client-input-handler.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#9594: a message passed on from someone else is only text, whatever it starts with.
const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const TEXTS = ["/goal pause", "/review the diff please"];

async function open() {
	const ran = vi.fn();
	const harness = await createHarness({
		extensionFactories: [
			(pi: ExtensionAPI) =>
				pi.registerCommand("goal", { description: "a known command", handler: async () => ran() }),
		],
	});
	harnesses.push(harness);
	const send = async (command: RpcClientInput) => {
		const answers: Record<string, unknown>[] = [];
		await handleClientInput(harness.session, command, {
			output: (record) => answers.push(record as Record<string, unknown>),
			promptCalls: new Set(),
		});
		return answers.find((record) => record.type === "response");
	};
	const read = () =>
		harness.session.messages.filter((message) => message.role === "user").map((message) => getMessageText(message));
	return { harness, ran, send, read };
}

/** Holds the model's first reply until `release`, so that the session is busy meanwhile. */
async function busy(opened: Awaited<ReturnType<typeof open>>) {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	opened.harness.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("first");
		},
		fauxAssistantMessage("second"),
		fauxAssistantMessage("third"),
	]);
	const turn = opened.harness.session.prompt("work");
	await entered.promise;
	return async () => {
		release.resolve();
		await turn;
		await opened.harness.session.waitForIdle();
	};
}

describe.each(["steer", "follow_up"] as const)("%s as text", (type) => {
	it.each(TEXTS)("starts a turn with %j unchanged on an idle session", async (message) => {
		const opened = await open();
		opened.harness.setResponses([fauxAssistantMessage("ok")]);

		const answer = await opened.send({ type, message, whenIdle: "start", expandPromptTemplates: false });
		await opened.harness.session.waitForIdle();

		expect(answer).toMatchObject({ success: true, data: { disposition: "started" } });
		expect(opened.read()).toEqual([message]);
		expect(opened.ran).not.toHaveBeenCalled();
	});

	it.each([undefined, "start"] as const)("reaches a running turn unchanged (whenIdle: %s)", async (whenIdle) => {
		const opened = await open();
		const finish = await busy(opened);

		for (const message of TEXTS)
			expect(await opened.send({ type, message, whenIdle, expandPromptTemplates: false })).toMatchObject({
				success: true,
				data: { disposition: "queued" },
			});
		await finish();

		expect(opened.read()).toEqual(["work", ...TEXTS]);
		expect(opened.ran).not.toHaveBeenCalled();
	});

	it("sends an unknown command as text when asked to, and still runs a known one", async () => {
		const opened = await open();
		opened.harness.setResponses([fauxAssistantMessage("ok")]);

		await opened.send({ type, message: "/review it", whenIdle: "start", unknownCommandAsText: true });
		await opened.harness.session.waitForIdle();
		await opened.send({ type, message: "/goal pause", whenIdle: "start", unknownCommandAsText: true });

		expect(opened.read()).toEqual(["/review it"]);
		expect(opened.ran).toHaveBeenCalledOnce();
	});

	it("changes nothing without the fields", async () => {
		const idle = await open();
		await idle.send({ type, message: "/goal pause", whenIdle: "start" });
		expect(idle.ran).toHaveBeenCalledOnce();
		expect(await idle.send({ type, message: "/review it", whenIdle: "start" })).toMatchObject({ success: false });

		const running = await open();
		const finish = await busy(running);
		expect(await running.send({ type, message: "/goal pause" })).toMatchObject({ success: false });
		await finish();
		expect(running.read()).toEqual(["work"]);
	});

	it("is another message than the same words as a command, and an old record keeps its fingerprint", () => {
		const plain = clientInputFingerprint({ type, message: "/goal pause" });
		expect(clientInputFingerprint({ type, message: "/goal pause", expandPromptTemplates: false })).not.toBe(plain);
		expect(clientInputFingerprint({ type, message: "/goal pause", expandPromptTemplates: true })).toBe(plain);
		expect(clientInputFingerprint({ type, message: "/goal pause", unknownCommandAsText: false })).toBe(plain);
	});
});
