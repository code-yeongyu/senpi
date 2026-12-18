import type { AssistantMessage } from "@earendil-works/pi-ai";

/**
 * One machine-written stderr line through which a print-mode run tells its parent when a usage limit it hit resets
 * (senpi#8793): the out-of-process schedule runner reads it to pause a recurring job until then. Written only from the
 * adapter's structured diagnostic, never from message text.
 */
const MARKER = "senpi:usage-limit-resets-at";
const MARKER_LINE = /^\[senpi:usage-limit-resets-at (\d{13,})\]$/m;

/** The reset (epoch ms) of a failed turn that ended on a usage limit, when the provider named one in the future. */
export function usageLimitResetsAt(
	message: Pick<AssistantMessage, "providerDiagnostic">,
	nowMs: number,
): number | undefined {
	const diagnostic = message.providerDiagnostic;
	const resetsAt = diagnostic?.resetsAt;
	return diagnostic?.category === "quota" && resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt > nowMs
		? resetsAt
		: undefined;
}

export function formatUsageLimitResetMarker(resetsAt: number): string {
	return `[${MARKER} ${Math.trunc(resetsAt)}]`;
}

/** The reset a marker line in `text` names, and `text` without that line. */
export function takeUsageLimitResetMarker(text: string): { readonly resetsAt?: number; readonly rest: string } {
	const match = MARKER_LINE.exec(text);
	if (match === null) return { rest: text };
	const rest = `${text.slice(0, match.index)}${text.slice(match.index + match[0].length)}`
		.replace(/\n{2,}/g, "\n")
		.trim();
	return { resetsAt: Number(match[1]), rest };
}
