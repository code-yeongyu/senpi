import type { ExtensionRunner } from "./extensions/runner.ts";
import type { ReloadVetoDecision } from "./extensions/types.ts";

export async function checkSessionReloadVeto(
	runner: Pick<ExtensionRunner, "hasHandlers" | "emit">,
	busyReason: () => string | undefined,
): Promise<ReloadVetoDecision> {
	const before = busyReason();
	if (before) return { cancelled: true, reason: before };
	const result = runner.hasHandlers("session_before_reload")
		? await runner.emit({ type: "session_before_reload" })
		: undefined;
	const after = busyReason();
	if (after) return { cancelled: true, reason: after };
	if (result?.cancel !== true) return { cancelled: false };
	return result.reason === undefined ? { cancelled: true } : { cancelled: true, reason: result.reason };
}
