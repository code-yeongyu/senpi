import {
	type AssistantMessage,
	type FauxResponseStep,
	fauxAssistantMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import type { OpenAiRemoteCompactionDependencies } from "../../src/core/extensions/builtin/compaction/openai-remote.ts";
import { TRANSPORT_IMAGE_BUDGET_BYTES } from "../../src/core/messages.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	vi.unstubAllEnvs();
});

const PICTURE_BYTES = 6 * 1024 * 1024;
const PICTURES = 7;
const REQUEST_LIMIT = TRANSPORT_IMAGE_BUDGET_BYTES + 1024 * 1024;
const TOO_LARGE = '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}';

interface PictureSessionOptions {
	blockImages?: boolean;
	api?: string;
	provider?: string;
	/** Dependencies of the builtin compaction extension; `false` leaves the extension out. */
	compaction?: OpenAiRemoteCompactionDependencies | false;
	/** End the session inside a turn, so that compaction summarizes the turn's prefix too. */
	splitTurn?: boolean;
}

/** A session holding 42 MiB of pictures, like the one that sent 40.7 to 49.3 MiB summary requests. */
async function createPictureSession(options: PictureSessionOptions = {}): Promise<Harness> {
	const { compaction = {} } = options;
	const harness = await createHarness({
		models: [{ id: "vision", contextWindow: 1_000_000, maxTokens: 32_000, input: ["text", "image"] }],
		api: options.api,
		provider: options.provider,
		settings: { compaction: { enabled: true, keepRecentTokens: 1 }, images: { blockImages: options.blockImages } },
		extensionFactories: compaction === false ? [] : [(pi) => compactionExtension(pi, compaction)],
	});
	harnesses.push(harness);
	const model = harness.getModel();
	const reply = (text: string, timestamp: number) => {
		const message = fauxAssistantMessage(text, { timestamp });
		harness.sessionManager.appendMessage({
			...message,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...message.usage, input: 600_000, totalTokens: 600_000 },
		});
	};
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
		reply(`seen ${index}`, index * 2 + 2);
	}
	if (options.splitTurn) reply("KEEP_AFTER_COMPACTION", 100);
	else harness.sessionManager.appendMessage({ role: "user", content: "KEEP_AFTER_COMPACTION", timestamp: 100 });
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

/** Record every summary request, and answer one that still has pictures with a 413 when `refusePictures` is set. */
function recordSummaries(harness: Harness, refusePictures = false): ReturnType<typeof measure>[] {
	const sent: ReturnType<typeof measure>[] = [];
	const answer: FauxResponseStep = (context) => {
		const request = measure(context);
		sent.push(request);
		return refusePictures && request.pictures > 0
			? fauxAssistantMessage("", { stopReason: "error", errorMessage: TOO_LARGE })
			: fauxAssistantMessage("SUMMARY");
	};
	harness.setResponses(Array.from({ length: 6 }, () => answer));
	return sent;
}

// senpi#9482: requests that shorten a conversation carried every picture of the history.
describe("pictures in requests that shorten a conversation", () => {
	it("keeps the first summary request inside the image budget of a normal turn", async () => {
		const harness = await createPictureSession();
		const sent = recordSummaries(harness);

		await expect(harness.session.compact()).resolves.toMatchObject({ summary: expect.stringContaining("SUMMARY") });

		expect(sent).toHaveLength(1);
		expect(sent[0].bytes).toBeLessThan(REQUEST_LIMIT);
		expect(sent[0].pictures).toBeGreaterThan(0);
	});

	it("answers a 413 with a request without pictures and reports no failure", async () => {
		const harness = await createPictureSession();
		const sent = recordSummaries(harness, true);

		await expect(harness.session.compact()).resolves.toMatchObject({ summary: expect.stringContaining("SUMMARY") });

		expect(sent).toHaveLength(2);
		expect(sent[0].bytes).toBeLessThan(REQUEST_LIMIT);
		expect(sent[1].pictures).toBe(0);
		expect(harness.eventsOfType("compaction_end")).toEqual([
			expect.objectContaining({ reason: "manual", accepted: true, aborted: false }),
		]);
	});

	it("sends no picture when the session blocks images", async () => {
		const harness = await createPictureSession({ blockImages: true });
		const sent = recordSummaries(harness);

		await harness.session.compact();

		expect(sent.map((request) => request.pictures)).toEqual([0]);
	});

	it("keeps the summary made while idle inside the budget, also after a 413", async () => {
		const settled = Promise.withResolvers<void>();
		const harness = await createPictureSession({ compaction: { onSpeculativeJobSettled: settled.resolve } });
		const sent = recordSummaries(harness, true);
		await harness.session.bindExtensions({ mode: "rpc" });

		await harness.getExtensionRunner().emit({ type: "agent_end", messages: harness.session.messages });
		await settled.promise;

		expect(sent).toHaveLength(2);
		expect(sent[0].bytes).toBeLessThan(REQUEST_LIMIT);
		expect(sent[0].pictures).toBeGreaterThan(0);
		expect(sent[1].pictures).toBe(0);
	});

	it.each([
		{ first: "responses-v2", later: ["websocket", "compact-endpoint"], v2: true, webSocket: true },
		{ first: "websocket", later: ["compact-endpoint"], v2: false, webSocket: true },
		{ first: "compact-endpoint", later: [], v2: false, webSocket: false },
	])("limits the $first compaction and drops the pictures after its 413", async ({ first, later, v2, webSocket }) => {
		const remote: { transport: string; bytes: number; pictures: number }[] = [];
		const record = (transport: string, body: string) => {
			remote.push({ transport, bytes: body.length, pictures: body.split('"type":"input_image"').length - 1 });
		};
		const harness = await createPictureSession({
			api: "openai-responses",
			provider: "openai",
			compaction: {
				streamRunner: (model, _context, options) => ({
					result: async (): Promise<AssistantMessage> => {
						const payload = await options.onPayload?.({ model: model.id, input: [] }, model);
						record(options.transport === "websocket" ? "websocket" : "responses-v2", JSON.stringify(payload));
						return fauxAssistantMessage("", { stopReason: "error", errorMessage: TOO_LARGE });
					},
				}),
				fetch: async (_url, init) => {
					record("compact-endpoint", String(init?.body));
					return new Response(TOO_LARGE, { status: 413 });
				},
			},
		});
		Object.assign(harness.getModel(), {
			compat: { supportsRemoteCompactionV2: v2, supportsWebSocket: webSocket },
		});
		// The runtime has its own openai transport; this puts the faux provider in its place.
		harness.modelRegistry.registerProvider("openai", { api: "openai-responses", apiKey: "faux-key", streamSimple });
		const local = recordSummaries(harness);

		await expect(harness.session.compact()).resolves.toMatchObject({ summary: expect.stringContaining("SUMMARY") });

		expect(remote.map((request) => request.transport)).toEqual([first, ...later]);
		expect(remote[0].bytes).toBeLessThan(REQUEST_LIMIT);
		expect(remote[0].pictures).toBeGreaterThan(0);
		expect([...remote.slice(1), ...local].map((request) => request.pictures)).toEqual([...later.map(() => 0), 0]);
	});

	// The turn's last picture moves the cutoff, so only the turn-prefix summary is still an exact prefix of the turn.
	it.each([
		{ splitTurn: false, withPictures: [true, false] },
		{ splitTurn: true, withPictures: [false, true, false] },
	])(
		"falls back to text when a cache-friendly summary gets a 413 (splitTurn: $splitTurn)",
		async ({ splitTurn, withPictures }) => {
			vi.stubEnv("SENPI_EXPERIMENTAL", "1");
			const harness = await createPictureSession({ compaction: false, splitTurn });
			const sent = recordSummaries(harness, true);

			await expect(harness.session.compact()).resolves.toMatchObject({
				summary: expect.stringContaining("SUMMARY"),
			});

			expect(sent.map((request) => request.pictures > 0)).toEqual(withPictures);
			for (const request of sent) expect(request.bytes).toBeLessThan(REQUEST_LIMIT);
		},
	);
});
