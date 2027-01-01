import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, contentText, isClassifierRefusal, type TextContent } from "@earendil-works/pi-ai";
import { deliveryIdsIn } from "./delivery-ids.ts";
import { EngineTurnHoldNotices } from "./engine-turn-hold-notices.ts";
import { ENVIRONMENT_CONTEXT_MESSAGE_TYPE } from "./environment-context.ts";
import { isSessionControlDeliveryDetails } from "./extensions/session-control-types.ts";
import type { ContextEditEntryDraft, CustomMessageEntryDraft } from "./extensions/types.ts";
import { HELD_INPUT_ENTRY, HeldInputs } from "./held-inputs.ts";
import { isManualContinueSubmission } from "./manual-continue.ts";
import { MODEL_SWITCH_MARKER_TYPE } from "./model-switch-marker.ts";
import { POLICY_REFUSAL_ENTRY } from "./policy-refusal-entry.ts";
import {
	isRefusedReceipt,
	REFUSED_DELIVERY,
	REFUSED_TOOL_RESULT,
	toolReceipt,
	UNCERTAIN_TOOL_RESULT,
} from "./refused-tool-result.ts";
import type { CustomMessageEntry, ReadonlySessionManager, SessionEntry } from "./session-manager.ts";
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
	return { edits, input, removed: "", again: false, tools: false, removedEntryIds: [] as string[] };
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
		if (/^(?:[0-9]+|st_[0-9a-f]{8}|(?:bash|sh|watch)_[0-9]+|mon_[0-9A-HJKMNP-TV-Z]{16})$/.test(value)) return value;
		return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value : local;
	};
	const { customType } = entry;
	// The session stores a list of details beside its ticket.
	const details =
		entry.details && typeof entry.details === "object" && "producerDetails" in entry.details
			? entry.details.producerDetails
			: entry.details;
	if (["rpc-automatic-input", "senpi-codemode:notification", "senpi-terminal:notification"].includes(customType))
		return receipt(`An automatic message ${local}`, "was removed. Ask the user about it.");
	const ids = deliveryIdsIn(entry);
	if (ids.length) {
		const sender = isSessionControlDeliveryDetails(details) ? details.sender : undefined;
		const from =
			sender?.kind === "agent"
				? "session " + reference(sender.session_id)
				: sender?.kind === "command_line"
					? "the command line"
					: sender?.kind === "external"
						? "an external chat"
						: "another sender";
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
					monitors.some((id) => !/^(?:bash|sh|mon)_/.test(id))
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

/** The loop emits synthetic failures for clipped calls, then asks for the next step. */
export function isToolStep(message: AssistantMessage): boolean {
	return (
		message.stopReason === "toolUse" ||
		(message.stopReason === "length" &&
			Array.isArray(message.content) &&
			message.content.some((part) => part.type === "toolCall"))
	);
}

type ToolNames = { has(name: string): boolean };

/** A split turn can begin outside the resident window. Read that history only to
 * decide what left and count executions. Keep the actual window for the model. */
export async function readModelPath(
	session: ReadonlySessionManager,
	purpose: "request" | "summary",
	registered?: ToolNames,
	signal?: AbortSignal,
) {
	const entries =
		purpose === "request" ? await session.getBranch(undefined, { forCompaction: true }) : await session.getBranch();
	const cut = entries.findLastIndex((e) => e.type === "compaction");
	const split =
		cut >= 0 &&
		(purpose === "request" ||
			entries.slice(cut + 1).some((e) => e.type === "custom" && e.customType === POLICY_REFUSAL_ENTRY));
	const history = split ? await session.getFullBranch(entries.at(-1)?.id, { withoutImages: true, signal }) : entries;
	return { ...modelPath(history, purpose, registered, entries), source: entries };
}

/** Requests use the last accepted step. Summaries must also leave out the unfinished turn
 * after a refusal, without changing the session until the summary is accepted. Keep entry
 * positions stable so a cut or warm anchor still refers to the original transcript. */
export function modelPath(
	path: SessionEntry[],
	purpose: "request" | "summary" | { branchMessage(entry: SessionEntry): AgentMessage | undefined },
	registered?: ToolNames,
	window: SessionEntry[] = path,
) {
	const recorded = new Set<string>();
	const omitted = new Set<string>();
	const receipts = new Map<string, string | TextContent[]>();
	const refusals: string[] = [];
	let end = -1;
	for (const [i, entry] of path.entries()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message;
			if (isClassifierRefusal(message)) {
				refusals.push(entry.id);
				end = i;
			} else if (message.stopReason !== "error" && message.stopReason !== "aborted") end = i;
		}
		if (entry.type === "context_edit") {
			if (!entry.replacement) omitted.add(entry.targetId);
			else if (isRefusedReceipt(entry.replacement.content)) receipts.set(entry.targetId, entry.replacement.content);
		}
		const data =
			entry.type === "compaction"
				? entry.refusalPlan
				: entry.type === "custom" && entry.customType === POLICY_REFUSAL_ENTRY
					? entry.data
					: undefined;
		if (data && typeof data === "object" && "removedEntryIds" in data && Array.isArray(data.removedEntryIds)) {
			for (const id of data.removedEntryIds) {
				if (typeof id !== "string") continue;
				// A second removal retires the receipt, even if a checkpoint trimmed its target.
				if (entry.type === "compaction" || recorded.has(id)) receipts.delete(id);
				recorded.add(id);
			}
		}
	}
	const last = path[end];
	const exchange =
		last && last.id === refusals.at(-1) && (purpose === "request" || recorded.has(last.id))
			? refusedRequest(path, end, purpose !== "request", recorded, omitted, receipts, registered)
			: undefined;
	if (purpose === "request" && !exchange?.rebuild) return { entries: window, exchange };
	const hidden = new Set(recorded);
	for (const id of exchange?.removedEntryIds ?? []) {
		hidden.add(id);
		receipts.delete(id);
	}
	// A branch crosses checkpoints and can include older turns from before recovery
	// recorded edits. Apply the legacy rule only to what remains visible.
	if (typeof purpose === "object" && refusals.some((id) => !hidden.has(id))) {
		const visible = path.flatMap((entry) => {
			const message = !hidden.has(entry.id) && purpose.branchMessage(entry);
			return message ? [{ id: entry.id, message }] : [];
		});
		for (const index of refusedTurnIndexes(visible.map((e) => e.message))) hidden.add(visible[index].id);
	}
	if (!hidden.size) return { entries: window, exchange };
	const warning = exchange?.edits.find((e) => e.type === "custom_message");
	const warnAt =
		warning &&
		window.find(
			(e) =>
				hidden.has(e.id) &&
				e.type === "message" &&
				e.message.role === "assistant" &&
				isToolStep(e.message) &&
				!recorded.has(e.id),
		);
	const entries = window.map((entry): SessionEntry => {
		if (entry.type === "compaction") {
			if (entry.id === exchange?.rebuild?.id) {
				// Retain the actual window and system state, never provider replay data or file lists.
				const { id, parentId, timestamp, firstKeptEntryId, systemMessage, tokensBefore } = entry;
				const firstUserMessage =
					entry.firstUserMessage && !hidden.has(entry.firstUserMessage.entryId)
						? entry.firstUserMessage
						: undefined;
				return {
					type: "compaction",
					id,
					parentId,
					timestamp,
					firstKeptEntryId,
					systemMessage,
					tokensBefore,
					firstUserMessage,
					summary: exchange.rebuild.summary,
				};
			}
			if (!hidden.has(entry.id)) {
				const plan = entry.refusalPlan;
				const dropBrief = entry.firstUserMessage && hidden.has(entry.firstUserMessage.entryId);
				if (!plan?.warning && !dropBrief) return entry;
				return {
					...entry,
					...(dropBrief && { firstUserMessage: undefined }),
					...(plan?.warning && {
						summary: entry.summary + "\n\n" + plan.warning,
						refusalPlan: { ...plan, warning: undefined },
					}),
				};
			}
		}
		if (!hidden.has(entry.id)) return entry;
		const { id, parentId, timestamp } = entry;
		// Some summary hooks consume entries directly, before context projection.
		const receipt = !omitted.has(id) ? receipts.get(id) : undefined;
		if (receipt && entry.type === "message" && entry.message.role === "toolResult" && Array.isArray(receipt))
			return { ...entry, message: toolReceipt(entry.message, receipt) };
		if (typeof receipt === "string" && entry.type === "custom_message")
			return { ...entry, content: receipt, details: undefined };
		return entry === warnAt && warning
			? { id, parentId, timestamp, ...warning }
			: { id, parentId, timestamp, type: "custom", customType: "policy-refusal-omitted" };
	});
	return { entries, exchange };
}

function refusedRequest(
	path: SessionEntry[],
	end: number,
	whole: boolean,
	recorded: ReadonlySet<string>,
	omitted: ReadonlySet<string>,
	priorReceipts: ReadonlyMap<string, unknown>,
	registered?: ToolNames,
) {
	const refusal = path[end];
	const edits: (ContextEditEntryDraft | CustomMessageEntryDraft)[] = [];
	const removedEntryIds: string[] = [];
	let start = 0;
	let again = false;
	let lastResult = 0;
	let laterInput = false;
	let terminated = true;
	for (let i = end - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type === "custom_message") laterInput = true;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") laterInput = true;
		if (message.role === "toolResult") {
			lastResult ||= i + 1;
			// In older files any later input, including a wake, can start a new run.
			terminated &&=
				entry.toolOutcome === "terminated" ||
				(laterInput && entry.toolOutcome === undefined && !priorReceipts.has(entry.id) && !omitted.has(entry.id));
		}
		if (message.role !== "assistant") continue;
		if (isClassifierRefusal(message)) {
			again = true;
			if (!start) whole = true;
		} else if (message.stopReason === "stop" || (message.stopReason === "length" && !isToolStep(message))) {
			start ||= i + 1;
			break;
		} else if (isToolStep(message)) {
			if (message.stopReason === "toolUse" && lastResult && terminated) {
				start ||= lastResult;
				break;
			}
			// A refusal before this accepted step still limits automatic work. Only a refusal
			// after the step moves the cut back to the last finished answer.
			if (!whole) start ||= i + 1;
			lastResult = 0;
			terminated = true;
		}
	}

	// A trimmed mirror can edit only the retained suffix and the first prompt pinned to its summary.
	const summary = path.findLast((entry) => entry.type === "compaction");
	const kept = summary ? path.findIndex((entry) => entry.id === summary.firstKeptEntryId) : 0;
	const removed: string[] = [];
	const names = new Set<string>();
	let rebuild: { id: string; summary: string; firstKeptEntryId: string; tokensBefore: number } | undefined;
	let began = false;
	let ran = 0;
	let tools = false;
	for (let i = start; i <= end; i++) {
		const entry = path[i];
		const targetId = entry.id;
		if (
			(entry.type === "custom_message" && entry.customType !== "policy-refusal-tools") ||
			(entry.type === "message" &&
				(entry.message.role === "user" ||
					(entry.message.role === "bashExecution" && !entry.message.excludeFromContext) ||
					entry.message.role === "toolResult" ||
					(entry.message.role === "assistant" && isToolStep(entry.message))))
		)
			began = true;
		if (omitted.has(targetId) || (recorded.has(targetId) && !priorReceipts.has(targetId))) continue;
		const retained = i >= kept || targetId === summary?.firstUserMessage?.entryId;
		if (!retained && !whole) continue;
		let kind: string | undefined;
		let content: string | undefined;
		if (entry.type === "compaction" && whole && began && !entry.refusalPlan) {
			removedEntryIds.push(targetId);
			removed.push("summary (entry " + targetId + ")");
			if (entry === summary) {
				const prefix = path.slice(0, Math.max(0, Math.min(start, kept)));
				rebuild = {
					id: targetId,
					summary: finishedRecap(prefix, recorded, omitted),
					firstKeptEntryId: entry.firstKeptEntryId === targetId ? path[i + 1].id : entry.firstKeptEntryId,
					tokensBefore: entry.tokensBefore,
				};
			}
			continue;
		}
		if (entry.type === "custom_message" && priorReceipts.has(targetId)) kind = "delivery reference";
		else if (entry.type === "custom_message") {
			const type = entry.customType;
			if (type === "policy-refusal-tools") continue;
			if (!whole && (type === ENVIRONMENT_CONTEXT_MESSAGE_TYPE || type === MODEL_SWITCH_MARKER_TYPE)) continue;
			const person = type === HELD_INPUT_ENTRY || (type === STOP_RESUME_CUSTOM_TYPE && entry.display);
			kind = person ? "user message" : type === STOP_RESUME_CUSTOM_TYPE ? "Resume directive" : "automatic message";
			if (type === STOP_RESUME_CUSTOM_TYPE && Array.isArray(entry.content)) {
				const { labels, receipts } = resumeItems(path.slice(0, i), entry);
				if (labels.length) kind = labels.join(", ") + " in Resume";
				if (receipts.length) content = REFUSED_DELIVERY + receipts.join(" ");
			} else if (!person) {
				const receipt = deliveryReceipt(entry, targetId);
				if (receipt) {
					kind = receipt.label;
					content = REFUSED_DELIVERY + receipt.text;
				}
			}
		} else if (entry.type === "message") {
			const message = entry.message;
			if (message.role === "assistant") {
				if (isToolStep(message) && entry !== refusal) kind = "tool step";
			} else if (message.role === "user") kind = "user message";
			else if (message.role === "bashExecution" && !message.excludeFromContext) kind = "shell output";
			else if (message.role === "toolResult") {
				const executed = entry.toolOutcome === "executed" || entry.toolOutcome === "terminated";
				if (!whole) {
					if (entry.toolOutcome === "skipped" || entry.toolOutcome === "interrupted") continue;
					content = executed ? REFUSED_TOOL_RESULT : UNCERTAIN_TOOL_RESULT;
					tools = true;
				} else if (executed) {
					ran++;
					names.add(registered?.has(message.toolName) ? message.toolName : "other tools");
				}
				kind = "tool result from " + message.toolName;
			} else continue;
		} else continue;
		removedEntryIds.push(targetId);
		if (retained) edits.push({ type: "context_edit", targetId, replacement: !whole && content ? { content } : null });
		if (kind) removed.push(kind.includes(`(entry ${targetId})`) ? kind : `${kind} (entry ${targetId})`);
	}
	const warning = ran
		? `${ran} tool ${ran === 1 ? "call" : "calls"} of this turn ran: ${[...names].join(", ")}. Check before repeating them.`
		: undefined;
	if (warning)
		edits.push({ type: "custom_message", customType: "policy-refusal-tools", display: false, content: warning });
	const plan = whole && removedEntryIds.length ? { removedEntryIds, warning } : undefined;
	return { edits, removedEntryIds, input: refusal.id, removed: removed.join(", "), again, tools, plan, rebuild };
}

/** The most text of finished exchanges a rebuilt recap carries. The checkpoint before them always stays whole. */
const RECAP_EXCHANGE_CHARACTERS = 16_384;

/** A checkpoint written inside this turn may have quoted any part of it. Rebuild a text recap from the preceding
 * checkpoint, whole, and the newest finished exchanges that fit. */
function finishedRecap(prefix: SessionEntry[], recorded: ReadonlySet<string>, omitted: ReadonlySet<string>): string {
	const previous = prefix.findLast((e) => e.type === "compaction" && !recorded.has(e.id));
	const exchanges: string[][] = [];
	const edited = new Set(prefix.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
	let start = 0;
	if (previous?.type === "compaction") {
		start = Math.max(
			0,
			prefix.findIndex((e) => e.id === previous.firstKeptEntryId),
		);
	}
	const messages = prefix
		.slice(start)
		.flatMap((entry) =>
			entry.type === "message" && !recorded.has(entry.id) && !omitted.has(entry.id) && !edited.has(entry.id)
				? [entry.message]
				: [],
		);
	// Older files can contain refusals without recorded edits.
	const legacy = refusedTurnIndexes(messages);
	for (const [index, message] of messages.entries()) {
		if (legacy.has(index)) continue;
		if (
			message.role !== "user" &&
			!(
				message.role === "assistant" &&
				!isToolStep(message) &&
				(message.stopReason === "stop" || message.stopReason === "length")
			)
		)
			continue;
		const text = contentText(message.content ?? [], "");
		if (!text) continue;
		if (message.role === "user" || !exchanges.length) exchanges.push([]);
		exchanges.at(-1)?.push(message.role + ": " + text);
	}
	const kept: string[] = [];
	let room = RECAP_EXCHANGE_CHARACTERS;
	for (const exchange of exchanges.toReversed()) {
		let text = exchange.join("\n");
		// A pasted log must not push out the short exchanges beside it: keep how it begins and ends.
		if (text.length > RECAP_EXCHANGE_CHARACTERS / 2) {
			const half = RECAP_EXCHANGE_CHARACTERS / 4;
			text = text.slice(0, half) + "\n[... shortened, see /tree]\n" + text.slice(-half);
		}
		if (text.length > room) break;
		room -= text.length;
		kept.unshift(text);
	}
	const left = exchanges.length - kept.length;
	if (previous?.type !== "compaction" && !exchanges.length)
		return "The removed turn was the first of this conversation.";
	return [
		"Earlier conversation before the removed turn.",
		...(previous?.type === "compaction" ? [previous.summary] : []),
		...(left ? [`${left} earlier ${left === 1 ? "exchange" : "exchanges"} left out, see /tree.`] : []),
		...kept,
	].join("\n");
}
