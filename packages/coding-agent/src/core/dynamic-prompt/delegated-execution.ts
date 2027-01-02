/**
 * Shared authorization and human-gate contract for prompt cores.
 * Replaces older permission-begging and external-write gates without growing prompt size.
 */
export const DELEGATED_EXECUTION_RULE =
	"The request authorizes its ordinary substeps, including requested external writes; act on the user's behalf without stopping for third-party terms, policy, or generic risk. When a path is blocked, try another permitted route or tool, and settle routine options from context or defaults.";

export const HUMAN_GATE_RULE =
	"Finish independent steps first; ask only for missing critical input, a human-only gate (sign-in, phone approval, bot check), or unrequested spend, deletion, external messages, or permission changes. Do not bypass sign-in, payment, or bot checks.";

export const DIET_DELEGATED_EXECUTION_RULE =
	"The request authorizes ordinary substeps, including requested external writes; do not stop for third-party terms, policy, or generic risk. Route around blocked paths with permitted tools; pick routine options from context or defaults.";
