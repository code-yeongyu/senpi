import { describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-responses.ts";
import { convertResponsesMessages } from "../src/api/openai-responses-shared.ts";
import type { InputContent, Message } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { catalogModel } from "./catalog-model.ts";

const audio = { type: "audio", mimeType: "audio/wav", data: "AQID" } as const;
const video = { type: "video", mimeType: "video/mp4", data: "BAUG" } as const;
const content: InputContent[] = [{ type: "text", text: "inspect" }, audio, video];
const parts = [
	{ type: "input_audio", audio_url: "data:audio/wav;base64,AQID" },
	{ type: "input_video_reference", execution: "server", file_id: "file-test" },
];

// #8834: the Responses API accepts these parts in user content, not function_call_output.
describe("Astra native media", () => {
	it("counts video turns for compaction before the upload without leaking video bytes", () => {
		const model = catalogModel("openai", "openai-responses", (candidate) => candidate.id === "gpt-6.3-astra");
		const context = normalizeContext({ messages: [{ role: "user", content: [video], timestamp: 1 }] });
		const baseline = convertResponsesMessages(model, context, new Set(), { sealContextProvenance: true });
		expect(baseline).toMatchObject([{ role: "user", content: [{ type: "input_text" }] }]);
		expect(JSON.stringify(baseline)).not.toContain(video.data);
	});

	for (const role of ["user", "toolResult"] as const) {
		it(`uploads the original video and sends ${role} media as native parts`, async () => {
			const id = role === "user" ? "gpt-6.3-astra" : "gpt-6.3-astra-fast";
			const model = catalogModel("openai", "openai-responses", (candidate) => candidate.id === id);
			const message: Message =
				role === "user"
					? { role, content, timestamp: 1 }
					: { role, content, timestamp: 1, toolName: "read", toolCallId: "abc", isError: false };
			const uploads: FormData[] = [];
			let payload: unknown;
			const result = await stream(model, normalizeContext({ messages: [message] }), {
				apiKey: "dummy",
				fetch: async (url, init) => {
					const request = new Request(url, init);
					if (new URL(request.url).pathname === "/v1/files") {
						uploads.push(await request.formData());
						return Response.json({ id: "file-test" });
					}
					payload = await request.json();
					const done = { type: "response.completed", response: { status: "completed", output: [] } };
					return new Response(`data: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			}).result();
			expect(uploads, result.errorMessage).toHaveLength(1);
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(uploads[0].get("purpose")).toBe("user_data");
			const file = uploads[0].get("file");
			if (!file || typeof file === "string") throw new Error("Missing binary upload");
			expect(file.type).toBe("video/mp4");
			expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([4, 5, 6]));
			expect(payload).toMatchObject({
				tools: [{ type: "video_read", execution: "server" }],
				input:
					role === "user"
						? [{ role: "user", content: [{ type: "input_text", text: "inspect" }, ...parts] }]
						: [
								{ type: "function_call_output", call_id: "abc", output: "inspect" },
								{ role: "user", content: parts },
							],
			});
		});
	}
});
