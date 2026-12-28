import type { AgentSession } from "../../core/agent-session.ts";
import { resolveCustomModel } from "../../core/custom-model.ts";
import { defaultModelPerProvider } from "../../core/model-resolver.ts";
import { isVirtualModel } from "../../core/virtual-models.ts";

const usage = "Use /model --custom provider/id[:effort] [--context-window tokens] for this session only.";

/** Only an explicit request can create an unlisted ID. Never resolve it by substring or across providers. */
export function customModelCommand(
	argument: string,
	session: AgentSession,
): ReturnType<typeof resolveCustomModel> | { readonly error: string } {
	const [flag, reference, option, value, ...extra] = argument.split(/\s+/);
	if (flag !== "--custom") return undefined;
	const slash = reference?.indexOf("/") ?? -1;
	if (slash < 1 || extra.length || (option !== undefined && option !== "--context-window")) return { error: usage };
	const provider = reference.slice(0, slash).toLowerCase();
	const id = reference.slice(slash + 1);
	if (!id || id.startsWith(":") || id.split("/").some((part) => !part) || /[\x00-\x1f\x7f]/.test(id)) {
		return { error: usage };
	}
	const contextWindow = option ? Number(value) : undefined;
	if (contextWindow !== undefined && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(contextWindow))) {
		return { error: "The context window must be a positive whole number of tokens." };
	}
	if (session.scopedModels.length) return { error: "Custom IDs are unavailable while the model list is restricted." };
	const candidates = session.modelRuntime
		.getModels()
		.filter((model) => model.provider.toLowerCase() === provider && !isVirtualModel(model));
	if (!candidates.length) return { error: `No configured models for provider "${provider}". Check /model or /login.` };
	return resolveCustomModel(candidates, id, {
		defaultId: defaultModelPerProvider[candidates[0].provider],
		contextWindow,
	});
}
