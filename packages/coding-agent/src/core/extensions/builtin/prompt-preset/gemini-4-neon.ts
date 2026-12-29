// Gemini 4 Neon system prompt (senpi#8279).
//
// 2026-12-29. Evidence: 272 local sessions (34,140 Neon turns) on the default prompt, read against the
// Opus 5.5 and 5.6 turns recorded in the same session files, plus Google's Gemini 4 Neon developer guide, the
// "engineer agentic prompts" guide and "Prompt design strategies". Google publishes no Neon prompting guide.
// The way Neon works needed no change: 47.5% of its tool messages in coding turns carried parallel calls
// and it re-read 0.4% of files, so Working the Task, Verification and Hard Limits are the shared text and
// Argon's eval paragraph is not used. What readers struggled with is how it reports, so the changes are:
// - Shared sections render in full wording (contract.ts): the terse wording is the style its replies echoed.
//   This link is a hypothesis, not a measured cause.
// - Intent Gate (terminal): the English template is replaced by a two-clause line in the user's language. The
//   template drew a 303-character median line, and 62 of 308 Korean asks got an English opening. The Neon
//   guide also advises against loose text before a tool call, so the line is short and skipped for notices.
// - Handoff: progress only. Of the replies that ended with Now, 52.9% filled it with "no task remains",
//   which the todo tool's closing cue asked for; the `progress-block` cue kind changes that cue with it.
// - Style: 26.0% of the replies to a person named internal handles (call, monitor and task ids) against 2.7%
//   and 0.5% on Opus 5.5 and 5.6, and some answers to "fix this" stopped at the cause and offered a choice.
// - Search grounding and the `gemini` workstation wording are Argon's.
// Thinking depth is a setting (the guide's default is high), so the prompt never asks for it.
// The wording has not been A/B tested on the live model.

import {
	type BuildDynamicSystemPromptOptions,
	buildDynamicSystemPrompt,
	type DynamicPromptCoreContext,
} from "../../../dynamic-prompt/build.ts";
import { buildHandoffSection, REPLY_LANGUAGE_RULE } from "../../../dynamic-prompt/handoff.ts";
import { buildIdentitySection } from "../../../dynamic-prompt/identity.ts";
import { buildIntentGate } from "../../../dynamic-prompt/intent-gate.ts";
import { buildPoliciesSection } from "../../../dynamic-prompt/policies.ts";
import { buildStyleSection } from "../../../dynamic-prompt/style.ts";
import { buildVerificationSection } from "../../../dynamic-prompt/verification.ts";
import { buildWorkingTaskSection } from "../../../dynamic-prompt/working-task.ts";
import { GEMINI_4_SEARCH_GROUNDING } from "./gemini-4-argon.ts";

const TERMINAL_ROUTING = `Open a turn that starts new work with one line of at most two short clauses, in the user's language: what you will do, and the observable result that ends the turn. The tool calls that start the work follow in the same response. Write no such line for a notice or for a message that needs no work.

Only the user's explicit request commits you to implementation. Once the result you named holds, deliver the final message and stop. Never surface other prompt scaffolding ("Step 0", "Thinking level", XML tool-call examples) in user-facing output.`;

/** The slots stay one paragraph with these labels, which `core/handoff-block.ts` parses. */
const PROGRESS_HANDOFF = `## Handoff

A handoff is for someone following work that is still open. Write one when you create a multi-task todo list (in that message or the next one), at each todo phase change, and at a blocker or plan change. Give each slot its own line, with no blank line between them:

Ask: [the user's original request] - wanted: [the outcome they asked for].
For you: [what they need to know now - ledger N/M done, findings, blockers].
Now: [the todo task in progress].
Next: [the next open task].

Keep Ask and wanted to twelve words each. After the first handoff, For you holds only what changed since the last one. Keep the labels exactly as written, with Now and Next repeating the todo labels verbatim. The Next you name is executed in this same response with tool calls; a Next with nothing after it is a defect. Between handoffs, work without narration.

Once every task is closed, write no handoff: the final message is the result itself.`;

const ASK_RULE =
	'Permission-begging ("Shall I?") is prohibited: when the user asked for a fix, finding the cause is not the end, so fix it in the same turn, and offer a choice only when the options lead to different outcomes.';

const FINAL_MESSAGE =
	'Write the final message for someone who saw none of the work: what happened and what it means for them, in plain sentences, then how it was verified. Keep every fact they need and drop only detail that does not change what they do next. Name things by what they are ("the staging deploy"), never by internal handles such as call, monitor, or task ids; give a commit, PR, or link only when the reader will use it. State results flatly, without exclamation marks or praise for your own work, and leave out progress on other work the request did not ask about. If a background job is still running, say in one sentence what the user will get when it ends.';

function buildGemini4NeonCore(context: DynamicPromptCoreContext): string {
	const { surface, sharedSections } = context;
	return [
		buildIdentitySection(context.appName, sharedSections),
		buildIntentGate({ tools: context.tools, surface, sharedSections, terminalRouting: TERMINAL_ROUTING }),
		buildWorkingTaskSection({ sharedSections }),
		buildVerificationSection({ surface, sharedSections }),
		...(context.toolSection ? [context.toolSection] : []),
		buildPoliciesSection({ sharedSections }),
		surface === "chat" ? buildHandoffSection({ surface, sharedSections }) : PROGRESS_HANDOFF,
		buildStyleSection({
			surface,
			sharedSections,
			askRule: ASK_RULE,
			finalMessage: surface === "chat" ? FINAL_MESSAGE : `${FINAL_MESSAGE} ${REPLY_LANGUAGE_RULE[surface]}`,
		}),
	].join("\n\n");
}

export function buildGemini4NeonPrompt(options: BuildDynamicSystemPromptOptions): string {
	return buildDynamicSystemPrompt({
		...options,
		corePrompt: buildGemini4NeonCore,
		...(options.selectedTools.includes("web_search") ? { tuningSection: GEMINI_4_SEARCH_GROUNDING } : {}),
		workstationDialect: "gemini",
	});
}
