import type { SessionEntry } from "../../../session-manager.ts";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "../../types.ts";
import { freshEscapeResidueRetry } from "./escape-residue.ts";
import { TOOL_NAMES } from "./family.ts";
import { formatUserMessage, parseAskUserAnswerFrame } from "./format.ts";
import { ASK_USER_SETTLEMENT_ENTRY, emitAskUserClosed } from "./notify.ts";
import { getPendingQuestions } from "./registry.ts";
import { gatesAction, type SavedQuestion, savedQuestionOf } from "./saved-question.ts";
import {
	type AskUserVariant,
	DEFAULT_ASK_USER_TIMEOUT_MS,
	type QuestionRequest,
	type QuestionResponse,
	toCanonical,
} from "./schema.ts";
import { deliverAnswer, settlementOf, startQuestion } from "./tool.ts";

const ASK_USER_RESUMED_ENTRY = "ask-user:resumed";

export type DanglingQuestion = {
	readonly toolCallId: string;
	readonly variant: AskUserVariant;
	readonly args: unknown;
	/** The question as it was asked; a session file without a readable one cannot say whether an action hangs on it. */
	readonly saved: SavedQuestion | "unreadable" | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function variantFor(name: string): AskUserVariant | undefined {
	if (name === TOOL_NAMES.claude) return "claude";
	if (name === TOOL_NAMES.codex) return "codex";
	return undefined;
}

/** Questions of the branch without an outcome, except those already open in this process. */
export function findDanglingQuestions(entries: readonly SessionEntry[], sessionId: string): DanglingQuestion[] {
	const open = new Set(getPendingQuestions(sessionId).map((entry) => entry.request.requestId));
	const savedQuestions = new Map<string, SavedQuestion | "unreadable">();
	const results = new Set<string>();
	/** Results a restart wrote for calls it cut: they end the call, not the question. */
	const cut = new Set<string>();
	const accepted = new Set<string>();
	const resumed = new Set<string>();
	const settled = new Set<string>();
	for (const entry of entries) {
		const question = savedQuestionOf(entry);
		if (question !== undefined) savedQuestions.set(...question);
		if (entry.type === "message" && entry.message.role === "user") {
			const content = entry.message.content;
			const texts =
				typeof content === "string"
					? [content]
					: content.flatMap((part) => (part.type === "text" ? [part.text] : []));
			for (const text of texts) {
				const frame = parseAskUserAnswerFrame(text);
				if (frame) settled.add(frame.requestId);
			}
		}
		if (entry.type === "custom" && entry.customType === ASK_USER_RESUMED_ENTRY && isRecord(entry.data)) {
			const toolCallId = entry.data.toolCallId;
			if (typeof toolCallId === "string") resumed.add(toolCallId);
		}
		if (entry.type === "message" && entry.message.role === "toolResult") {
			results.add(entry.message.toolCallId);
			const details = entry.message.details;
			if (isRecord(details) && details.interrupted !== undefined) cut.add(entry.message.toolCallId);
			if (!entry.message.isError && isRecord(details) && details.accepted === true && details.status === "pending") {
				accepted.add(entry.message.toolCallId);
			}
		}
		if (
			entry.type === "custom" &&
			entry.customType === ASK_USER_SETTLEMENT_ENTRY &&
			isRecord(entry.data) &&
			typeof entry.data.requestId === "string"
		)
			settled.add(entry.data.requestId);
	}
	const dangling: DanglingQuestion[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
		const content = entry.message.content;
		for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex--) {
			const block = content[blockIndex];
			if (block?.type !== "toolCall" || block.incomplete === true) continue;
			const variant = variantFor(block.name);
			if (!variant || settled.has(block.id) || open.has(block.id)) continue;
			const saved = savedQuestions.get(block.id);
			const call = { toolCallId: block.id, variant, args: block.arguments, saved };
			if (typeof saved === "object" && saved.required) {
				// Only an outcome ends a question that gates an action: neither the result a restart wrote for its cut call
				// nor an earlier restart that showed it again.
				const ended =
					results.has(block.id) && !cut.has(block.id) && (saved.waitForAnswer || !accepted.has(block.id));
				if (!ended) dangling.push(call);
				continue;
			}
			const request = requestFromCall(call, DEFAULT_ASK_USER_TIMEOUT_MS);
			if (results.has(block.id) && (request?.waitForAnswer === true || !accepted.has(block.id))) continue;
			if (resumed.has(block.id)) continue;
			dangling.push(call);
		}
	}
	return dangling;
}

/** The request of an ordinary call as recorded, or undefined when its arguments form no question set. */
function requestFromCall(dangling: DanglingQuestion, timeoutMs: number): QuestionRequest | undefined {
	try {
		return toCanonical(dangling.variant, dangling.args, { requestId: dangling.toolCallId, timeoutMs });
	} catch {
		return undefined;
	}
}

type ResumeApi = Pick<ExtensionAPI, "appendEntry" | "sendUserMessage" | "events">;

/**
 * The refusal of a question that gates an action and cannot be shown again, or undefined while it still can. It gets no
 * new time from a restart, and one that cannot be read back exactly as it was asked is refused, never shown differently.
 */
function refusal(
	{ toolCallId, saved }: DanglingQuestion,
	now: number,
): { request: QuestionRequest; response: QuestionResponse } | undefined {
	if (typeof saved !== "object") {
		const request = { requestId: toolCallId, questions: [], waitForAnswer: false, timeoutMs: 0, required: true };
		return { request, response: { status: "orphaned-after-restart", answers: {}, unanswered: [] } };
	}
	if (now < saved.askedAtMs + saved.timeoutMs) return undefined;
	const { askedAtMs: _askedAtMs, ...asked } = saved;
	return {
		request: { requestId: toolCallId, ...asked },
		response: {
			status: "timed_out",
			answers: {},
			unanswered: saved.questions.map((question) => question.id),
			autoResolvedAfterMs: saved.timeoutMs,
		},
	};
}

/** Whether the run stood still on this question, so nothing may go on before it is settled. */
export function heldTheRun({ saved }: DanglingQuestion): boolean {
	return gatesAction(saved) && (typeof saved !== "object" || saved.waitForAnswer);
}

/**
 * A start without a question UI (print mode) cannot ask, so a question that gates an action ends as refused there. No turn
 * is started for it: the refusal goes ahead of the prompt the start was made for.
 */
export function refuseGatingQuestions(
	pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage" | "events">,
	dangling: readonly DanglingQuestion[],
): void {
	for (const question of dangling) {
		if (!gatesAction(question.saved)) continue;
		const { request, response } = refusal(question, Number.POSITIVE_INFINITY) ?? {};
		if (request === undefined || response === undefined) continue;
		const lost: QuestionResponse = { ...response, status: "orphaned-after-restart" };
		pi.appendEntry(ASK_USER_SETTLEMENT_ENTRY, settlementOf(request, lost));
		emitAskUserClosed(pi, request.requestId, lost);
		pi.sendMessage(
			{
				customType: "ask-user-refused",
				content: formatUserMessage(lost, request.requestId, request.questions, true),
				display: false,
			},
			{ deliverAs: "nextTurn" },
		);
	}
}

/** Whether this `session_start` restores the branch's dangling questions; its caller reads the branch only then. */
export function resumesDanglingQuestions(
	event: Pick<SessionStartEvent, "reason" | "sizesOnly">,
	ctx: Pick<ExtensionContext, "hasUI">,
): boolean {
	// Diagnostic sizes-only startup starts no turn, so it restores nothing.
	if (event.sizesOnly) return false;
	// senpi#4764: the CLI's initial runtime passes no explicit session_start
	// event, so a restarted CLI opening an existing session file arrives with
	// reason "startup" — the same as a fresh session. That is safe to include:
	// a fresh session has no branch entries, so findDanglingQuestions finds
	// nothing, while a reopened file's dangling question is restored exactly
	// like on the switch_session "resume" path.
	// Headless startup (print mode, `-p` / `--mode json`) has no question UI:
	// restoring there would settle the question as `orphaned-after-restart`
	// (sending a follow-up message and starting a model turn the user never
	// asked for) and write the `ask-user:resumed` marker, so a later
	// interactive open could never re-ask it. Skip startup restores entirely
	// when `ctx.hasUI` is false; resume/reload keep their existing no-UI
	// orphan delivery. A question that gates an action is the exception: it ends as refused there, without a turn
	// (`refuseGatingQuestions`). Note: CLI `--fork <file>` also arrives as "startup"
	// with copied branch entries, so a fork re-presents the source's dangling
	// question, unlike runtime `/fork` (reason "fork", excluded above). The
	// event carries no signal telling a forked startup from a plain restart,
	// so this divergence is documented, not filtered.
	if (event.reason !== "resume" && event.reason !== "reload" && event.reason !== "startup") return false;
	return event.reason !== "startup" || ctx.hasUI;
}

/**
 * Publishes the dangling questions, read before publishing so it never waits on a read (senpi#4827). Resolves once every
 * question that held the run is settled, false when the session closed over one instead.
 */
export function resumeDanglingQuestions(
	pi: ResumeApi,
	ctx: ExtensionContext,
	dangling: readonly DanglingQuestion[],
): Promise<boolean> {
	const settingsTimeoutMs =
		(ctx.getAskUserSettings?.().timeoutMinutes ?? DEFAULT_ASK_USER_TIMEOUT_MS / 60_000) * 60_000;
	const holding: Promise<QuestionResponse>[] = [];
	for (const question of dangling) {
		const { toolCallId, variant, saved } = question;
		pi.appendEntry(ASK_USER_RESUMED_ENTRY, { toolCallId });
		const now = Date.now();
		const show = (request: QuestionRequest, askedAtMs?: number): Promise<QuestionResponse> =>
			// The runtime registration owns delivery, including after another reload.
			startQuestion(
				pi,
				ctx,
				request,
				ctx.signal,
				{ timedOut: false, unavailable: false, escapeResidue: freshEscapeResidueRetry() },
				variant,
				{ resuming: true, ...(askedAtMs === undefined ? {} : { askedAtMs }) },
			);
		if (typeof saved === "object" && !saved.required) {
			const { questions, waitForAnswer } = saved;
			void show({ requestId: toolCallId, questions, waitForAnswer, timeoutMs: settingsTimeoutMs });
			continue;
		}
		const refused = refusal(question, now);
		if (refused !== undefined) {
			pi.appendEntry(ASK_USER_SETTLEMENT_ENTRY, settlementOf(refused.request, refused.response));
			emitAskUserClosed(pi, toolCallId, refused.response);
			deliverAnswer(pi, ctx, refused.request, refused.response, variant);
			continue;
		}
		if (typeof saved !== "object") continue;
		const { askedAtMs, ...asked } = saved;
		const answer = show({ requestId: toolCallId, ...asked }, Math.min(askedAtMs, now));
		if (heldTheRun(question)) holding.push(answer);
	}
	return Promise.all(holding).then((answers) => answers.every((answer) => answer.cancelOrigin !== "session_closed"));
}
