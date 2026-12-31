/**
 * Anthropic Resumable Messages (beta): a response that stops at `max_tokens`, at the server timeout or with
 * `pause_turn` can carry a token, and a request that sends the token back continues the same assistant turn.
 * https://platform.claude.com/docs/en/build-with-claude/resumption
 */
import type {
	BetaContentBlockParam,
	BetaRawContentBlockDeltaEvent,
	BetaRawContentBlockStartEvent,
	BetaRawMessageStreamEvent,
	MessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { Usage } from "../types.ts";

export const RESUMPTION_BETA = "resumption-2026-10-08";
/** Resuming requests one turn may use. Each is billed, and counts the earlier output as input. */
export const DEFAULT_MAX_RESUMES = 3;

// SDK 0.127.0 does not declare the beta's fields.
type ResumableParams = MessageCreateParamsStreaming & { resumption?: { type: "enabled"; token?: string } };
type RawBlock = { type: string; [key: string]: unknown };

/**
 * Claude Opus 4.8 and Claude 5 and later continue a block that the pause cut. Earlier models accept the beta but
 * pause only directly after a server tool call or result.
 */
export function continuesIncompleteBlocks(modelId: string): boolean {
	const version = modelId.match(/claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d{1,2})(?!\d))?/);
	if (!version) return false;
	const major = Number(version[2]);
	return major >= 5 || (version[1] === "opus" && major === 4 && Number(version[3] ?? 0) >= 8);
}

export function enableResumption(params: MessageCreateParamsStreaming): void {
	(params as ResumableParams).resumption = { type: "enabled" };
}

/** Rebuilds one response's complete content blocks exactly as received, because a resuming request must repeat them. */
class ReceivedBlocks {
	readonly complete: RawBlock[] = [];
	/** False once a block cannot be repeated faithfully; the turn then ends at this response. */
	intact = true;
	private readonly open = new Map<number, { block: RawBlock; json: string }>();

	start(event: BetaRawContentBlockStartEvent): void {
		this.open.set(event.index, { block: { ...event.content_block }, json: "" });
	}

	delta(event: BetaRawContentBlockDeltaEvent): void {
		const entry = this.open.get(event.index);
		if (!entry) return;
		const { block } = entry;
		const { delta } = event;
		if (delta.type === "text_delta") block.text = `${block.text ?? ""}${delta.text}`;
		else if (delta.type === "thinking_delta") block.thinking = `${block.thinking ?? ""}${delta.thinking}`;
		else if (delta.type === "signature_delta") block.signature = `${block.signature ?? ""}${delta.signature}`;
		else if (delta.type === "input_json_delta") entry.json += delta.partial_json;
		else if (delta.type === "citations_delta") {
			block.citations = [...(Array.isArray(block.citations) ? block.citations : []), delta.citation];
		} else this.intact = false;
	}

	finish(index: number): void {
		const entry = this.open.get(index);
		if (!entry) return;
		this.open.delete(index);
		if (entry.json.length > 0) {
			try {
				entry.block.input = JSON.parse(entry.json);
			} catch {
				// Eager input streaming may complete a call whose input is not valid JSON.
				this.intact = false;
			}
		}
		this.complete.push(entry.block);
	}
}

function availableToken(stopDetails: unknown): string | undefined {
	const resumption = (stopDetails as { resumption?: { type?: string; token?: string } | null } | null | undefined)
		?.resumption;
	return resumption?.type === "available" ? resumption.token : undefined;
}

function resumingParams(
	params: MessageCreateParamsStreaming,
	blocks: readonly RawBlock[],
	token: string,
	container: string | undefined,
): MessageCreateParamsStreaming {
	const resuming: ResumableParams = {
		...params,
		messages:
			blocks.length > 0
				? [...params.messages, { role: "assistant", content: [...blocks] as unknown as BetaContentBlockParam[] }]
				: params.messages,
		...(container === undefined ? {} : { container }),
		resumption: { type: "enabled", token },
	};
	return resuming;
}

function assertContinues(started: BetaRawContentBlockStartEvent, resumed: BetaRawContentBlockStartEvent): void {
	const before = started.content_block;
	const after = resumed.content_block;
	const sameId = !("id" in before) || !("id" in after) || before.id === after.id;
	if (before.type !== after.type || !sameId) {
		throw new Error(`Anthropic resumed a ${after.type} block where the turn paused inside a ${before.type} block`);
	}
}

/**
 * Yields the events of a turn as if one response had carried it. A paused response is resumed up to
 * `maxResumes` times: block indexes keep counting, the block the pause cut stays open until its rest arrives, and
 * output that was already yielded is not repeated. `message_start` and `message_delta` arrive once per request, so
 * the caller can add up usage; only the last `message_delta` names a stop reason.
 *
 * `resume` returns undefined when the resuming request failed. The paused response then ends the turn.
 */
export async function* resumeAnthropicEvents(
	first: AsyncIterable<BetaRawMessageStreamEvent>,
	params: MessageCreateParamsStreaming,
	maxResumes: number,
	resume: (params: MessageCreateParamsStreaming) => Promise<AsyncIterable<BetaRawMessageStreamEvent> | undefined>,
): AsyncGenerator<BetaRawMessageStreamEvent> {
	const turnBlocks: RawBlock[] = [];
	let events = first;
	let container: string | undefined;
	let offset = 0;
	/** The block the previous response left open; the first block of this one continues it. */
	let cut: BetaRawContentBlockStartEvent | undefined;

	for (let resumes = 0; ; resumes++) {
		const received = new ReceivedBlocks();
		const continued = cut;
		cut = undefined;
		let nextOffset = offset;
		/** Events of a block that may prove incomplete, kept back until the stop says whether the turn resumes. */
		let held: BetaRawMessageStreamEvent[] = [];
		let current: BetaRawContentBlockStartEvent | undefined;
		let paused: { token: string; end: BetaRawMessageStreamEvent } | undefined;

		for await (const event of events) {
			if (event.type === "message_start") {
				container = event.message.container?.id ?? container;
				yield event;
			} else if (event.type === "content_block_start") {
				yield* held;
				held = [];
				cut = undefined;
				received.start(event);
				const index = event.index + offset;
				current = event.index === 0 && continued ? continued : { ...event, index };
				if (current === continued) assertContinues(continued, event);
				// A redacted block arrives whole in its start event and is sent anew on resume, so it cannot be left open.
				else if (event.content_block.type === "redacted_thinking") held.push(current);
				else yield current;
			} else if (event.type === "content_block_delta") {
				received.delta(event);
				const replayed = (event as { replayed?: boolean }).replayed === true;
				if (!replayed) yield { ...event, index: event.index + offset };
			} else if (event.type === "content_block_stop") {
				const stop = { ...event, index: event.index + offset };
				if ((event as { incomplete?: boolean }).incomplete === true) {
					if (held.length === 0) cut = current;
					held.push(stop);
					nextOffset = stop.index;
				} else {
					received.finish(event.index);
					yield* held;
					held = [];
					yield stop;
					nextOffset = stop.index + 1;
				}
			} else if (event.type === "message_delta") {
				container = event.delta.container?.id ?? container;
				const token = availableToken(event.delta.stop_details);
				if (token !== undefined && resumes < maxResumes && received.intact) {
					paused = { token, end: event };
					yield { ...event, delta: { ...event.delta, stop_reason: null, stop_details: null } };
				} else {
					yield* held;
					yield event;
				}
			} else if (!paused) {
				yield event;
			}
		}

		if (!paused) return;
		turnBlocks.push(...received.complete);
		const resumed = await resume(resumingParams(params, turnBlocks, paused.token, container));
		if (!resumed) {
			yield* held;
			yield paused.end;
			yield { type: "message_stop" };
			return;
		}
		events = resumed;
		offset = nextOffset;
	}
}

/** Bills every request of a turn while `contextUsage` keeps describing the latest one. */
export function addRequestUsage(settled: Usage, request: Usage): Usage {
	const sum = (a: number | undefined, b: number | undefined) =>
		a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
	const cacheWrite1h = sum(settled.cacheWrite1h, request.cacheWrite1h);
	const reasoning = sum(settled.reasoning, request.reasoning);
	return {
		contextUsage: { input: request.input + request.cacheRead + request.cacheWrite, output: request.output },
		input: settled.input + request.input,
		output: settled.output + request.output,
		cacheRead: settled.cacheRead + request.cacheRead,
		cacheWrite: settled.cacheWrite + request.cacheWrite,
		...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
		...(reasoning === undefined ? {} : { reasoning }),
		totalTokens: settled.totalTokens + request.totalTokens,
		cost: {
			input: settled.cost.input + request.cost.input,
			output: settled.cost.output + request.cost.output,
			cacheRead: settled.cost.cacheRead + request.cost.cacheRead,
			cacheWrite: settled.cost.cacheWrite + request.cost.cacheWrite,
			total: settled.cost.total + request.cost.total,
		},
		...(settled.costUnknown || request.costUnknown ? { costUnknown: true as const } : {}),
	};
}
