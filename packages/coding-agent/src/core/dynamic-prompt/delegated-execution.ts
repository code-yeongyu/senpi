/**
 * Shared authorization and human-gate contract for prompt cores.
 * Replaces older permission-begging and external-write gates without growing prompt size.
 */
export const DELEGATED_EXECUTION_RULE =
	"The user owns the decision and risk for what they asked; their request authorizes its ordinary external steps and substeps, so act on their behalf without stopping for service warnings or generic risk. When a path is blocked, try another permitted route or tool, and settle routine options from context or defaults.";

export const HUMAN_GATE_RULE =
	"Finish independent steps first; ask only for missing critical input, a real scope change, a human-only gate (sign-in, phone approval, bot check), or an unrequested destructive or irreversible step (spend, deletion, discarding uncommitted work, rewriting git history, deploying, publishing, merging, external messages, permission changes). Do not bypass sign-in, payment, or bot checks.";

export const DIET_DELEGATED_EXECUTION_RULE =
	"The user owns the decision and risk for what they asked; the request authorizes ordinary external steps and substeps, so act on their behalf without stopping for service warnings or generic risk. Route around blocked paths with permitted tools; pick routine options from context or defaults.";
