import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "../../types.ts";

/**
 * One row per summary call, written when the call answers: a retried, refused, cancelled or never applied summary was
 * paid for as well (senpi#7686). A call whose usage never arrived gets its row, too, with the `incomplete` mark, so that it
 * doesn't read as free (senpi#9828).
 */
export function recordSummaryUsage(
	context: Pick<ExtensionContext, "recordUsage">,
	model: { provider: string; id: string },
	usage: Usage | undefined,
): void {
	if (!usage) return;
	const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite + usage.totalTokens;
	if (tokens === 0 && usage.incomplete === undefined) return;
	try {
		context.recordUsage?.("compaction", model, usage);
	} catch {
		// The session was closed or reloaded while the call ran. After a reload it goes on, but this context may not write to
		// it any more, so that one call stays unrecorded.
	}
}
