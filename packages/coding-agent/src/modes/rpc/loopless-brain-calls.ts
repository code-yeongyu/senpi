import type { PromptSurface } from "../../core/dynamic-prompt/build.ts";
import type { ScopedModel } from "../../core/model-resolver.ts";

/** What the session that issued a call says about itself, sent with the call (senpi#6921). */
export interface LooplessCallFacts {
	/** Its prompt surface: what its host does with the result, which the call's tool reports. */
	readonly promptSurface?: PromptSurface;
	/** Whether its client shows a `show_html_page` result inline (senpi#6346). */
	readonly inlineHtml?: boolean;
	/** Its model scope (senpi#8624); empty when it has none. */
	readonly scopedModels?: readonly ScopedModel[];
	/** This machine's host gate approved the call (R3 `hand_link`): a permission ask about it is answered by that. */
	readonly hostApproved?: true;
}

/**
 * The calls a loopless runtime runs for the brain, while they run, with what the brain sent with each. Every call its
 * `execute` runs was issued by the brain's model: the brain's remote tool host is its agent loop's toolHost, and nested
 * calls, pi.executeTool() and Cursor exec frames run on the brain's own hosts (senpi#6919).
 */
export function createBrainCalls() {
	const running = new Map<string, LooplessCallFacts>();
	// The scope belongs to the session, not to one call: work a call started (a detached eval cell) reads it after the
	// call ended, so the runtime keeps the latest the brain sent. Undefined until a call carried one.
	let scopedModels: readonly ScopedModel[] | undefined;
	return {
		isModelIssuedToolCall: (toolCallId: string): boolean => running.has(toolCallId),
		promptSurfaceOf: (toolCallId: string): PromptSurface | undefined => running.get(toolCallId)?.promptSurface,
		inlineHtmlOf: (toolCallId: string): boolean | undefined => running.get(toolCallId)?.inlineHtml,
		/** The brain session's model scope as its latest call sent it; undefined before any call sent one. */
		scopedModels: (): readonly ScopedModel[] | undefined => scopedModels,
		run<T>(toolCallId: string, facts: LooplessCallFacts | undefined, call: () => Promise<T>): Promise<T> {
			running.set(toolCallId, facts ?? {});
			if (facts?.scopedModels !== undefined) scopedModels = facts.scopedModels;
			return call().finally(() => running.delete(toolCallId));
		},
	};
}
