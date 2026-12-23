import { existsSync, rmSync } from "node:fs";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

/**
 * An idle session swaps its pictures for tokens and keeps them only in its blob directory. Another process that opens
 * the same session removes that directory, because it sees the writers of its own process only. The next request then
 * carried the token as the picture's data, and the provider refused it and every request after it (senpi#1631).
 */

const RESIDENT_TOKEN_MARKER = "senpi-resident-string";
const PICTURE = Buffer.alloc(90 * 1024, 7).toString("base64");

const camera: AgentTool = {
	name: "camera",
	label: "camera",
	description: "Returns a picture",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [
			{ type: "text", text: "a picture" },
			{ type: "image", data: PICTURE, mimeType: "image/png" },
		],
		details: {},
	}),
};

describe("a session whose spilled strings were removed", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	/** A session that holds its picture as a token only, and the requests it sends from then on. */
	async function sessionWithSpilledPicture(): Promise<{ harness: Harness; turn: (text: string) => Promise<string> }> {
		const harness = await createHarness({ persistSession: true, tools: [camera] });
		harnesses.push(harness);
		const prompt = async (text: string, responses: FauxResponseStep[]): Promise<void> => {
			const idle = new Promise<void>((resolve) => {
				const unsubscribe = harness.session.subscribe((event) => {
					if (event.type !== "agent_idle") return;
					unsubscribe();
					resolve();
				});
			});
			harness.setResponses(responses);
			await harness.session.prompt(text);
			await idle;
		};
		const turn = async (text: string): Promise<string> => {
			let request = "";
			await prompt(text, [
				(context) => {
					request = JSON.stringify(context.messages);
					return fauxAssistantMessage("ack");
				},
			]);
			return request;
		};
		await prompt("look", [
			fauxAssistantMessage([fauxToolCall("camera", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("seen"),
		]);
		const store = harness.sessionManager.getResidentStore();
		await store.spillAllResidentAsync(0);
		expect(JSON.stringify(harness.agent.state.messages)).toContain(RESIDENT_TOKEN_MARKER);
		const blobs = store.resolvedBlobsDir() ?? "";
		expect(existsSync(blobs)).toBe(true);
		rmSync(blobs, { recursive: true });
		return { harness, turn };
	}

	it("sends the picture again, read from the session file, in the next request and the ones after it", async () => {
		const { harness, turn } = await sessionWithSpilledPicture();
		const restore = vi.spyOn(harness.sessionManager, "restoreResidentStrings");

		for (const text of ["next", "after a new idle release"]) {
			const request = await turn(text);
			expect(request).toContain(PICTURE);
			expect(request).not.toContain(RESIDENT_TOKEN_MARKER);
		}

		// The restored string is spilled again at idle, so the file is read once.
		expect(restore).toHaveBeenCalledTimes(1);
	});

	it("sends the picture after an extension reload", async () => {
		const { harness, turn } = await sessionWithSpilledPicture();

		await harness.session.reload();

		expect(await turn("next")).toContain(PICTURE);
	});

	it("sends a note, never the token, when the session file does not hold the picture either", async () => {
		const { harness, turn } = await sessionWithSpilledPicture();
		vi.spyOn(harness.sessionManager, "restoreResidentStrings").mockRejectedValue(new Error("unreadable"));

		const request = await turn("next");

		expect(request).not.toContain(RESIDENT_TOKEN_MARKER);
		expect(request).not.toContain('"type":"image"');
		expect(request).toContain("An image that was here is no longer available");
	});
});
