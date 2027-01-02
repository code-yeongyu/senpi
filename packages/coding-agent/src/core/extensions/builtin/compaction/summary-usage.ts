import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "../../types.ts";

/**
 * One row per summary call, written when the call answers: a retried, refused, cancelled or never applied summary was
 * paid for as well (senpi#7686).
 */
export function recordSummaryUsage(
	context: Pick<ExtensionContext, "recordUsage">,
	model: { provider: string; id: string },
	usage: Usage | undefined,
): void {
	recordCallUsage(context, "compaction", model, usage);
}

/** One row for a call outside the conversation. An all-zero usage is a provider that reported none; as a row it would read as free. */
export function recordCallUsage(
	context: Pick<ExtensionContext, "recordUsage">,
	kind: string,
	model: { provider: string; id: string },
	usage: Usage | undefined,
): void {
	if (!usage || usage.input + usage.output + usage.cacheRead + usage.cacheWrite + usage.totalTokens === 0) return;
	try {
		context.recordUsage?.(kind, model, usage);
	} catch {
		// The session was closed or reloaded while the call ran. After a reload it goes on, but this context may not write to
		// it any more, so that one call stays unrecorded.
	}
}
