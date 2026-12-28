import type { AgentMessage } from "@earendil-works/pi-agent-core";

const isToolCall = (part: { readonly type: string }): boolean => part.type === "toolCall";

/**
 * Message writes the session file refused. The first error of a run is reported once, by whoever
 * owns the run (its prompt, or the continuation that started it); the refused messages leave the
 * model context before the next prompt, so that context matches what a reload shows.
 */
export class TranscriptWriteFailures {
	private runFailure: { readonly error: unknown } | undefined;
	private reported = false;
	private unsavedStep: { readonly error: unknown } | undefined;
	private endedForStep = false;
	private readonly refused = new Map<AgentMessage, { readonly error: unknown }>();

	startRun(): void {
		this.runFailure = undefined;
		this.reported = false;
		this.unsavedStep = undefined;
		this.endedForStep = false;
	}

	record(message: AgentMessage, error: unknown): void {
		this.refused.set(message, { error });
		this.runFailure ??= { error };
		if (message.role === "toolResult" || (message.role === "assistant" && message.content.some(isToolCall)))
			this.unsavedStep ??= { error };
	}

	refusal(message: AgentMessage): { readonly error: unknown } | undefined {
		return this.refused.get(message);
	}

	/** The refused tool call or tool result of this run: a resume would repeat that step, and any step after it. */
	get stepNotSaved(): { readonly error: unknown } | undefined {
		return this.unsavedStep;
	}

	/** The run ends because of `stepNotSaved`: tools an extension runs from here on are not steps of it. */
	endSteps(): void {
		this.unsavedStep = undefined;
		this.endedForStep = true;
	}

	/** The run ended because of `stepNotSaved`; its own request must not be asked again. */
	get endedForUnsavedStep(): boolean {
		return this.endedForStep;
	}

	takeReport(): { readonly error: unknown } | undefined {
		if (this.reported || !this.runFailure) return undefined;
		this.reported = true;
		return this.runFailure;
	}

	/** `messages` without the refused ones, or `undefined` when none of them is there. */
	takeRefusedOut(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
		if (this.refused.size === 0) return undefined;
		const refused = this.refused;
		const kept = messages.filter((message) => !refused.has(message));
		refused.clear();
		return kept.length === messages.length ? undefined : kept;
	}
}
