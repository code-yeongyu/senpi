import {
	openRealtimeSession,
	type RealtimeEvent,
	type RealtimeSession,
} from "@earendil-works/pi-ai/api/openai-realtime";
import type { AgentSession } from "../../core/agent-session.ts";
import { validateRpcInboundRecord } from "./method-classes-schema.ts";
import type { RpcSessionCommand } from "./rpc-session-command-types.ts";

/** One private audio stream per stdio connection. Never feed PCM to session history or host fanout. */
export class RpcRealtime {
	private controller?: AbortController;
	private stream?: RealtimeSession;

	close(): void {
		this.controller?.abort();
		this.controller = undefined;
		this.stream = undefined;
	}

	async handle(
		session: AgentSession,
		command: Extract<RpcSessionCommand, { type: "realtime" }>,
		emit: (event: RealtimeEvent) => void,
	): Promise<void> {
		const validation = validateRpcInboundRecord(command);
		if (!validation.ok) throw new Error(validation.reason);
		const { input } = command;
		if (input.type === "close") return this.close();
		if (input.type !== "start") {
			if (!this.stream) throw new Error("Realtime session is not ready.");
			return this.stream.send(input);
		}
		if (this.controller) throw new Error("Realtime session already active.");
		const model = session.model;
		if (model?.provider !== "openai" || model.api !== "openai-responses")
			throw new Error("Select an OpenAI Responses model before starting Realtime.");

		const controller = new AbortController();
		this.controller = controller;
		try {
			const auth = await session.modelRegistry.getApiKeyAndHeaders(model, { sessionId: session.sessionId });
			controller.signal.throwIfAborted();
			if (!auth.ok) throw new Error(auth.error);
			const stream = await openRealtimeSession({
				baseUrl: auth.baseUrl ?? model.baseUrl,
				apiKey: auth.apiKey,
				headers: { ...model.headers, ...auth.headers },
				model: input.model ?? auth.upstreamModelId ?? model.upstreamModelId ?? model.id,
				instructions: input.instructions,
				voice: input.voice,
				manualTurn: input.manualTurn,
				transcriptionModel: input.transcriptionModel,
				signal: controller.signal,
				onEvent: (event) => {
					if (this.controller !== controller) return;
					if (event.type === "closed") {
						this.controller = undefined;
						this.stream = undefined;
					}
					emit(event);
				},
			});
			if (this.controller !== controller) throw new Error("Realtime session closed during setup.");
			this.stream = stream;
		} catch (error) {
			if (this.controller === controller) this.close();
			throw error;
		}
	}
}
