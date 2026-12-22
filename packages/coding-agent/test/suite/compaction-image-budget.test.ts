import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { TRANSPORT_IMAGE_BUDGET_BYTES } from "../../src/core/messages.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const PICTURE_BYTES = 6 * 1024 * 1024;
const PICTURES = 7;

/** A session holding 42 MiB of pictures, like the one that sent 40.7 to 49.3 MiB summary requests. */
async function createPictureSession(settings: { blockImages?: boolean } = {}): Promise<Harness> {
	const harness = await createHarness({
		models: [{ id: "vision", contextWindow: 1_000_000, maxTokens: 32_000, input: ["text", "image"] }],
		settings: { compaction: { enabled: true, keepRecentTokens: 1 }, images: settings },
		extensionFactories: [compactionExtension],
	});
	harnesses.push(harness);
	const model = harness.getModel();
	harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: 0 });
	for (let index = 0; index < PICTURES; index++) {
		harness.sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: `picture ${index}` },
				{ type: "image", mimeType: "image/png", data: String(index).repeat(PICTURE_BYTES) },
			],
			timestamp: index * 2 + 1,
		});
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage(`seen ${index}`, { timestamp: index * 2 + 2 }),
			api: model.api,
			provider: model.provider,
			model: model.id,
		});
	}
	harness.sessionManager.appendMessage({ role: "user", content: "KEEP_AFTER_COMPACTION", timestamp: 100 });
	harness.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	return harness;
}

/** What one outgoing request carries, read when it is sent. */
function measure(context: TranscriptContext): { bytes: number; pictures: number } {
	return {
		bytes: JSON.stringify(context.messages).length,
		pictures: context.messages.reduce(
			(count, message) =>
				count +
				(Array.isArray(message.content) ? message.content.filter((block) => block.type === "image").length : 0),
			0,
		),
	};
}

// senpi#9482: requests that shorten a conversation carried every picture of the history.
describe("pictures in requests that shorten a conversation", () => {
	it("keeps the first summary request inside the image budget of a normal turn", async () => {
		const harness = await createPictureSession();
		const sent: ReturnType<typeof measure>[] = [];
		harness.setResponses([
			(context) => {
				sent.push(measure(context));
				return fauxAssistantMessage("SUMMARY");
			},
		]);

		await expect(harness.session.compact()).resolves.toMatchObject({ summary: expect.stringContaining("SUMMARY") });

		expect(sent).toHaveLength(1);
		expect(sent[0].bytes).toBeLessThan(TRANSPORT_IMAGE_BUDGET_BYTES + 1024 * 1024);
		expect(sent[0].pictures).toBeGreaterThan(0);
	});

	it("answers a 413 with a request without pictures and reports no failure", async () => {
		const harness = await createPictureSession();
		const sent: ReturnType<typeof measure>[] = [];
		harness.setResponses([
			(context) => {
				sent.push(measure(context));
				return fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
				});
			},
			(context) => {
				sent.push(measure(context));
				return fauxAssistantMessage("SUMMARY");
			},
		]);

		await expect(harness.session.compact()).resolves.toMatchObject({ summary: expect.stringContaining("SUMMARY") });

		expect(sent).toHaveLength(2);
		expect(sent[0].bytes).toBeLessThan(TRANSPORT_IMAGE_BUDGET_BYTES + 1024 * 1024);
		expect(sent[1].pictures).toBe(0);
		expect(harness.eventsOfType("compaction_end")).toEqual([
			expect.objectContaining({ reason: "manual", accepted: true, aborted: false }),
		]);
	});

	it("sends no picture when the session blocks images", async () => {
		const harness = await createPictureSession({ blockImages: true });
		const sent: ReturnType<typeof measure>[] = [];
		harness.setResponses([
			(context) => {
				sent.push(measure(context));
				return fauxAssistantMessage("SUMMARY");
			},
		]);

		await harness.session.compact();

		expect(sent.map((request) => request.pictures)).toEqual([0]);
	});
});
