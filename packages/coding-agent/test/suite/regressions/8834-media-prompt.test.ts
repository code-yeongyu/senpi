import { fauxAssistantMessage, type InputContent } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { validateRpcInboundRecord } from "../../../src/modes/rpc/method-classes-schema.ts";
import { createHarness } from "../harness.ts";

// #8834: the public prompt schema must admit the same binary parts a session persists.
it("accepts native media in RPC and retains the parts on the SDK user turn", async () => {
	const content = [
		{ type: "audio", mimeType: "audio/wav", data: "AQID" },
		{ type: "video", mimeType: "video/mp4", data: "BAUG" },
	] satisfies InputContent[];
	const record = { type: "prompt", message: "inspect", content };
	expect(validateRpcInboundRecord(record)).toEqual({ ok: true });
	expect(validateRpcInboundRecord({ ...record, content: [{ ...content[0], mimeType: "video/mp4" }] }).ok).toBe(false);
	const h = await createHarness();
	try {
		h.setResponses([fauxAssistantMessage("done")]);
		await h.session.prompt(record.message, { content });
		expect(h.session.messages.find((message) => message.role === "user")?.content).toEqual([
			{ type: "text", text: "inspect" },
			...content,
		]);
	} finally {
		h.cleanup();
	}
});
