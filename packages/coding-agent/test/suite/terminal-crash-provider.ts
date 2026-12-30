import { existsSync, writeFileSync } from "node:fs";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export default function (pi: ExtensionAPI) {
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
			const resumed = existsSync("ready");
			if (resumed) writeFileSync("request", JSON.stringify(context.messages), { flag: "wx" });
			const command = `trap '' HUP; sleep 90 & echo $$ > started; mv started ready; wait # ${"x".repeat(300)}end`;
			const reply = resumed
				? fauxAssistantMessage("done")
				: fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
			const message = { ...reply, provider: model.provider, model: model.id, api: model.api };
			stream.push({ type: "start", partial: { ...message, content: [] } });
			stream.push({ type: "done", reason: resumed ? "stop" : "toolUse", message });
			stream.end(message);
			return stream;
		},
	});
}
