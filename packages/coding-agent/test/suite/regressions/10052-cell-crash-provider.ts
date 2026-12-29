import { existsSync, writeFileSync } from "node:fs";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

/**
 * Its first answer starts a cell that writes `started` and never ends. The second request proves the cell is in the
 * background: it is written to `detached`, and answered only when it says "answer me". In a process started after that,
 * the first request is written to `request` and answered.
 */
export default function (pi: ExtensionAPI) {
	let requests = 0;
	pi.registerProvider("crash-test", {
		name: "crash-test",
		baseUrl: "http://localhost:0",
		apiKey: "faux-key",
		api: "crash-test",
		models: [
			{
				id: "offline",
				name: "offline",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 1024,
			},
		],
		streamSimple(model, context) {
			const stream = createAssistantMessageEventStream();
			const resumed = requests === 0 && existsSync("detached");
			requests++;
			if (requests === 2) {
				const messages = JSON.stringify(context.messages);
				writeFileSync("detached", messages);
				if (!messages.includes("answer me")) return stream;
			}
			if (resumed) writeFileSync("request", JSON.stringify(context.messages));
			const cell = {
				language: "js",
				code: 'await Bun.write("started", "1"); await new Promise(() => {})',
				summary: "send the letter",
				on_timeout: "detach",
			};
			const reply =
				requests > 1 || resumed
					? fauxAssistantMessage("done")
					: fauxAssistantMessage(fauxToolCall("eval", cell), { stopReason: "toolUse" });
			const message = { ...reply, provider: model.provider, model: model.id, api: model.api };
			stream.push({ type: "start", partial: { ...message, content: [] } });
			stream.push({ type: "done", reason: reply.stopReason === "toolUse" ? "toolUse" : "stop", message });
			stream.end(message);
			return stream;
		},
	});
}
