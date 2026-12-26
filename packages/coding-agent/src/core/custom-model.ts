import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isValidThinkingLevel } from "../cli/args.ts";

// Keep the estimate on the selection, not the provider's catalog entry or the wire payload.
const inferredWindow = Symbol("inferred custom model context window");

interface CustomModelSelection {
	readonly model: Model<Api>;
	readonly thinkingLevel?: ThinkingLevel;
	readonly warning: string | undefined;
}

export function hasInferredWindow(model: Model<Api>): boolean {
	return Reflect.get(model, inferredWindow) === true;
}

/** A provider's own catalog is the only source of defaults for an unlisted ID. */
export function resolveCustomModel(
	candidates: readonly Model<Api>[],
	pattern: string,
	options: { readonly defaultId?: string; readonly cliThinking?: ThinkingLevel; readonly contextWindow?: number },
): CustomModelSelection | undefined {
	const exact = candidates.find((model) => model.id === pattern);
	const colon = pattern.lastIndexOf(":");
	const suffix = pattern.slice(colon + 1);
	const thinkingLevel =
		!exact && !options.cliThinking && colon > 0 && isValidThinkingLevel(suffix) ? suffix : undefined;
	const id = thinkingLevel ? pattern.slice(0, colon) : pattern;
	const listed = exact ?? candidates.find((model) => model.id === id);
	if (listed) {
		const model = options.contextWindow === undefined ? listed : { ...listed, contextWindow: options.contextWindow };
		return { model, thinkingLevel, warning: undefined };
	}

	const base = candidates.find((model) => model.id === options.defaultId) ?? candidates[0];
	if (!base) return undefined;
	const requested = options.cliThinking ?? thinkingLevel;
	const model = {
		...base,
		id,
		name: id,
		// A listed alias's wire ID belongs to that alias, never to the newly requested model.
		upstreamModelId: undefined,
		reasoning: requested && requested !== "off" ? true : base.reasoning,
		contextWindow: options.contextWindow ?? base.contextWindow,
		[inferredWindow]: options.contextWindow === undefined,
	};
	const estimate = hasInferredWindow(model)
		? ` Context window estimated at ${model.contextWindow} tokens from ${base.id}. Set contextWindow for this ID in models.json to override it.`
		: "";
	return {
		model,
		thinkingLevel,
		warning: `Model "${id}" not found for provider "${base.provider}". Using custom model id.${estimate}`,
	};
}
