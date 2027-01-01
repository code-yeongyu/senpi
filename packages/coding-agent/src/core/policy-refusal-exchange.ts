import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isClassifierRefusal } from "@earendil-works/pi-ai";
import { deliveryIdsIn } from "./delivery-ids.ts";
import { EngineTurnHoldNotices } from "./engine-turn-hold-notices.ts";
import { ENVIRONMENT_CONTEXT_MESSAGE_TYPE } from "./environment-context.ts";
import { isSessionControlDeliveryDetails } from "./extensions/session-control-types.ts";
import type { ContextEditEntryDraft } from "./extensions/types.ts";
import { HELD_INPUT_ENTRY, HeldInputs } from "./held-inputs.ts";
import { isManualContinueSubmission } from "./manual-continue.ts";
import { MODEL_SWITCH_MARKER_TYPE } from "./model-switch-marker.ts";
import {
	isRefusedReceipt,
	REFUSED_DELIVERY,
	REFUSED_TOOL_RESULT,
	UNCERTAIN_TOOL_RESULT,
} from "./refused-tool-result.ts";
import type { ContextEditableContent, CustomMessageEntry, SessionEntry } from "./session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "./stop-resume-directive.ts";

function isExchangeMessage(message: AgentMessage): boolean {
	return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

/**
 * Whether `message` opens a turn. A person's message always does. A message an extension sent does once the turn before
 * it has ended: that is a wake, such as a finished job's notice (senpi#9847). Inside a turn it only accompanies the turn.
 */
function opensTurn(message: AgentMessage, turnEnded: boolean): boolean {
	if (message.role === "user") return true;
	return message.role === "custom" && turnEnded;
}

/**
 * Whether `message` ends its turn. An error or an abort without any content answered nothing: nobody knows yet whether
 * the provider accepts that input, so a wake behind it joins the same turn (senpi#7989).
 */
function answers(message: AssistantMessage): boolean {
	if (message.stopReason === "toolUse") return false;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return true;
	return isClassifierRefusal(message) || message.content.some((part) => part.type !== "text" || part.text !== "");
}

interface Turn {
	readonly start: number;
	readonly end: number;
	readonly refused: boolean;
}

function turnsOf(messages: readonly AgentMessage[]): Turn[] {
	const turns: Turn[] = [];
	let start = 0;
	let refused = false;
	let turnEnded = false;
	for (const [index, message] of messages.entries()) {
		if (opensTurn(message, turnEnded)) {
			turns.push({ start, end: index, refused });
			start = index;
			refused = false;
			turnEnded = false;
		} else if (message.role === "assistant") {
			refused ||= isClassifierRefusal(message);
			turnEnded = answers(message);
		} else if (message.role === "compactionSummary") {
			// What the summary replaced has ended; a wake kept right behind it is the input of its own turn.
			turnEnded = true;
		}
	}
	turns.push({ start, end: messages.length, refused });
	return turns;
}

/**
 * Indexes of every message in a turn a provider policy refusal ended: from the input that started the turn to the
 * next input, tool calls together with their results. Replaying the refused input makes every later request refused
 * again, on any model (senpi#7989), so no request, compaction or summary may carry it. The refusal is recognized from
 * the recorded message alone, so a session written before the refusal was marked recovers on load.
 */
export function refusedTurnIndexes(messages: readonly AgentMessage[]): ReadonlySet<number> {
	const indexes = new Set<number>();
	for (const turn of turnsOf(messages)) {
		if (!turn.refused) continue;
		// Wakes are input while nothing has answered: at the start of their turn, and behind an unanswered one.
		let wakesAreInput = messages[turn.start]?.role === "custom";
		for (let index = turn.start; index < turn.end; index++) {
			const message = messages[index];
			if (!message) continue;
			if (message.role === "assistant") wakesAreInput = message.stopReason !== "toolUse" && !answers(message);
			else if (message.role !== "custom") wakesAreInput = false;
			if (isExchangeMessage(message) || (message.role === "custom" && wakesAreInput)) indexes.add(index);
		}
	}
	return indexes;
}

/**
 * The recorded `context_edit` marking each refused-turn message out of model context; the transcript keeps them. The
 * first user message a compaction carries, right before its summary, has no entry of its own to edit (senpi#9847).
 */
export function refusedTurn(
	messages: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
) {
	const edits: ContextEditEntryDraft[] = [...refusedTurnIndexes(messages)].flatMap((index) => {
		const message = messages[index];
		const carried = messages[index + 1]?.role === "compactionSummary";
		const targetId = message === undefined || carried ? undefined : entryIdOf(message);
		return targetId === undefined ? [] : [{ type: "context_edit", targetId, replacement: null }];
	});
	const first = messages[turnsOf(messages).at(-1)?.start ?? 0];
	const content = first?.role === "user" || first?.role === "custom" ? first.content : "";
	const input =
		typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");
	return { edits, input, removed: "", again: false, tools: false };
}

/** Routing fields are sender-controlled too. Fall back to the local entry, never a name or title. */
function deliveryReceipt(
	entry: Pick<CustomMessageEntry, "customType" | "details">,
	entryId: string,
): { label: string; text: string } | undefined {
	const receipt = (label: string, action: string) => ({ label, text: label + " " + action });
	const local = `(entry ${entryId})`;
	const reference = (value: unknown): string => {
		if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
		if (typeof value !== "string" || value.length > 80) return local;
		// The forms the engine gives its own tasks, commands and monitors. Anything wider could carry a sender's words.
		if (/^(?:[0-9]+|st_[0-9a-f]{8}|(?:bash|watch)_[0-9]+|mon_[0-9A-HJKMNP-TV-Z]{16})$/.test(value)) return value;
		return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value : local;
	};
	const { customType } = entry;
	// The session stores a list of details beside its ticket.
	const details =
		entry.details && typeof entry.details === "object" && "producerDetails" in entry.details
			? entry.details.producerDetails
			: entry.details;
	if (customType === "rpc-automatic-input")
		return receipt(`An automatic message ${local}`, "was removed. Ask the user about it.");
	const ids = deliveryIdsIn(entry);
	if (ids.length) {
		const sender = isSessionControlDeliveryDetails(details) ? details.sender : undefined;
		const from = sender?.kind === "agent" ? "session " + reference(sender.session_id) : "another session";
		const deliveries = [...new Set(ids.map(reference))].join(", ");
		return receipt(`Delivery ${deliveries} from ${from}`, "was removed. Ask the sender for an update.");
	}
	const child = (id: string) =>
		receipt(
			`Child task ${id}`,
			id === local
				? "sent an update. Ask the user about it."
				: `sent an update. Check task_output({task_id: "${id}"}) for its result.`,
		);
	if ((customType === "senpi-task.completion" || customType === "omo-senpi:wake") && Array.isArray(details)) {
		// A wake wraps each completion array. A held item keeps just its own array.
		const tasks = new Set<string>();
		for (const item of details) {
			const batch =
				item?.customType === "senpi-task.completion" && Array.isArray(item.details) ? item.details : [item];
			for (const detail of batch) {
				if (detail?.task_id === undefined) continue;
				const id = reference(detail.task_id);
				tasks.add(id.startsWith("st_") ? id : local);
			}
		}
		if (!tasks.size) return undefined;
		const children = [...tasks].map(child);
		return { label: children.map((c) => c.label).join(", "), text: children.map((c) => c.text).join(" ") };
	}
	if (details && typeof details === "object") {
		const task = "taskId" in details ? details.taskId : "task_id" in details ? details.task_id : undefined;
		if (task !== undefined) return child(reference(task));
		if ("monitors" in details && Array.isArray(details.monitors)) {
			const monitors = details.monitors.map((m: unknown) =>
				m && typeof m === "object" && "id" in m ? reference(m.id) : local,
			);
			if (monitors.length)
				return receipt(
					`Monitor ${[...new Set(monitors)].join(", ")}`,
					monitors.includes(local)
						? "sent an update. Ask the user about it."
						: "sent an update. Check bash_output for its status.",
				);
		}
	}
	if (customType.startsWith("senpi-monitor:"))
		return receipt(`Monitor ${local}`, "sent an update. Ask the user about it.");
	return undefined;
}

/** Resume writes a single entry. Only the person sees the IDs of the held human messages. */
function resumeItems(before: SessionEntry[], entry: CustomMessageEntry) {
	const labels: string[] = [];
	const receipts: string[] = [];
	if (entry.display) {
		const inputs = new HeldInputs(before, () => "").pending();
		for (const input of inputs) {
			const hasImages = Boolean(input.images?.length || input.content?.length);
			if (input.prepare && isManualContinueSubmission({ text: input.text, hasMessages: true, hasImages })) continue;
			labels.push(`user message ${JSON.stringify(input.inputId)} (entry ${input.entryId})`);
		}
		// A fork can start with the Resume entry itself.
		const details = entry.details;
		if (
			!labels.length &&
			details &&
			typeof details === "object" &&
			"held_input_details" in details &&
			Array.isArray(details.held_input_details)
		) {
			for (const input of details.held_input_details)
				if (typeof input?.inputId === "string") labels.push(`user message ${JSON.stringify(input.inputId)}`);
		}
		if (!labels.length) labels.push("user message");
	}
	const wakes = new EngineTurnHoldNotices(
		before,
		() => undefined,
		() => undefined,
	).messages();
	const messages = wakes.length ? wakes.map((wake) => wake.message) : [entry];
	for (const [index, message] of messages.entries()) {
		const receipt = deliveryReceipt(message, entry.id);
		if (receipt) {
			labels.push(receipt.label);
			receipts.push(receipt.text);
		} else if (wakes.length) labels.push(`automatic message ${index + 1}`);
	}
	return { labels, receipts };
}

/** Keep the call IDs paired. Reasoning and replay signatures belong to the original step. */
function withoutToolArguments(content: ContextEditableContent): AssistantMessage["content"] | undefined {
	if (
		!Array.isArray(content) ||
		!content.some((part) => part.type === "toolCall" && Object.keys(part.arguments ?? {}).length)
	)
		return undefined;
	const edited: AssistantMessage["content"] = [];
	for (const part of content) {
		if (part.type === "toolCall") {
			const call = { ...part, arguments: {} };
			delete call.thoughtSignature;
			delete call.openAICompletionsGoogleThoughtSignature;
			edited.push(call);
		} else if (part.type === "text" && part.text) {
			const { textSignature: _signature, ...text } = part;
			edited.push(text);
		}
	}
	return edited;
}

/** Find the accepted step and the finished turn independently. Timeouts and outage retries count as neither. */
export function refusedRequest(path: readonly SessionEntry[]) {
	const end = path.findLastIndex((e) => e.type === "message" && e.message.role === "assistant");
	const refusal = path[end];
	const edits: ContextEditEntryDraft[] = [];
	if (refusal?.type !== "message" || refusal.message.role !== "assistant" || !isClassifierRefusal(refusal.message))
		return { edits, input: "", removed: "", again: false, tools: false };

	let start = 0;
	let again = false;
	let lastResult = 0;
	let laterPrompt = false;
	let terminated = true;
	const omitted = new Set<string>();
	const references = new Set<string>();
	const replacements = new Map<string, ContextEditableContent>();
	for (let i = end - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type === "context_edit") {
			const content = entry.replacement?.content;
			if (content !== undefined && !replacements.has(entry.targetId)) replacements.set(entry.targetId, content);
			// A second decline can be caused by the reference itself. Tool receipts still pair with their calls.
			if (!entry.replacement) omitted.add(entry.targetId);
			else if (isRefusedReceipt(content)) {
				if (typeof content === "string") references.add(entry.targetId);
				else omitted.add(entry.targetId);
			}
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user" && entry.inputAttribution !== "agent") laterPrompt = true;
		if (message.role === "toolResult") {
			lastResult ||= i + 1;
			// Older files and sessions written with recovery off lack outcomes. A later human
			// prompt marks the previous batch as finished unless that result was itself refused.
			terminated &&=
				entry.toolOutcome === "terminated" ||
				(laterPrompt && entry.toolOutcome === undefined && !omitted.has(entry.id));
		}
		if (message.role !== "assistant") continue;
		if (isClassifierRefusal(message)) again = true;
		else if (message.stopReason === "stop" || message.stopReason === "length") {
			start ||= i + 1;
			break;
		} else if (message.stopReason === "toolUse") {
			if (lastResult && terminated) {
				start ||= lastResult;
				break;
			}
			// A refusal before this accepted step still limits automatic work. Only a refusal
			// after the step moves the cut back to the last finished answer.
			if (!again) start ||= i + 1;
			lastResult = 0;
			terminated = true;
		}
	}

	// A trimmed mirror can edit only the retained suffix and the first prompt pinned to its summary.
	const summary = path.findLast((entry) => entry.type === "compaction");
	const kept = summary ? path.findIndex((entry) => entry.id === summary.firstKeptEntryId) : 0;
	const removed: string[] = [];
	let tools = false;
	for (let i = start; i <= end; i++) {
		const entry = path[i];
		const targetId = entry.id;
		if (omitted.has(targetId) || (i < kept && targetId !== summary?.firstUserMessage?.entryId)) continue;
		let kind: string;
		let content: ContextEditableContent | undefined;
		if (entry.type === "custom_message" && references.has(targetId)) kind = "delivery reference";
		else if (entry.type === "custom_message") {
			const type = entry.customType;
			if (type === ENVIRONMENT_CONTEXT_MESSAGE_TYPE || type === MODEL_SWITCH_MARKER_TYPE) continue;
			const person = type === HELD_INPUT_ENTRY || (type === STOP_RESUME_CUSTOM_TYPE && entry.display);
			kind = person
				? "user message"
				: type === STOP_RESUME_CUSTOM_TYPE
					? "Resume directive"
					: type.startsWith("senpi-monitor:")
						? "monitor notice"
						: "automatic message";
			if (type === STOP_RESUME_CUSTOM_TYPE && Array.isArray(entry.content)) {
				const { labels, receipts } = resumeItems(path.slice(0, i), entry);
				if (labels.length) kind = labels.join(", ") + " in Resume";
				if (receipts.length) content = REFUSED_DELIVERY + receipts.join(" ");
			} else if (!person) {
				const receipt = deliveryReceipt(entry, targetId);
				if (receipt) content = REFUSED_DELIVERY + receipt.text;
			}
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				// Retry hides failed attempts only in memory. Keep them out when the edits rebuild context.
				if (entry === refusal || message.stopReason === "error" || message.stopReason === "aborted")
					edits.push({ type: "context_edit", targetId, replacement: null });
				if (!again || message.stopReason !== "toolUse") continue;
				content = withoutToolArguments(replacements.get(targetId) ?? message.content);
				if (!content) continue;
				kind = "tool arguments";
			} else if (message.role === "user") kind = "user message";
			else if (message.role === "bashExecution" && !message.excludeFromContext) kind = "shell output";
			else if (message.role === "toolResult") {
				if (entry.toolOutcome === "skipped" || entry.toolOutcome === "interrupted") continue;
				content =
					entry.toolOutcome === "executed" || entry.toolOutcome === "terminated"
						? REFUSED_TOOL_RESULT
						: UNCERTAIN_TOOL_RESULT;
				kind = "tool result from " + message.toolName;
				tools = true;
			} else continue;
		} else continue;
		edits.push({ type: "context_edit", targetId, replacement: content ? { content } : null });
		removed.push(`${kind} (entry ${targetId})`);
	}
	return { edits, input: refusal.id, removed: removed.join(", "), again, tools };
}
