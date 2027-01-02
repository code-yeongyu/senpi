import { existsSync, renameSync, writeFileSync } from "node:fs";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

/** The test waits for the name and reads at once, so the name appears only with its whole text. */
function publish(name: string, text: string): void {
	writeFileSync(`${name}.part`, text);
	renameSync(`${name}.part`, name);
}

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
				publish("detached", JSON.stringify(context.messages));
				// Only what the person wrote last: the words also occur in the prompt's own text ("no answer means").
				if (!JSON.stringify(context.messages.at(-1)).includes("answer me")) return stream;
			}
			if (resumed) publish("request", JSON.stringify(context.messages));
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
