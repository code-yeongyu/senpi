import { reasonedBeforeFirstDelta, STREAMED_DELTA_TYPES } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "../../core/agent-session.ts";

/** The rate covers this much of the most recent streaming. */
const WINDOW_MS = 3000;
/** Below this much streaming a rate is mostly timer noise. */
const MIN_SPAN_MS = 500;
const PUBLISH_MS = 500;
const ASCII_CHARS_PER_TOKEN = 4;

interface Sample {
	readonly at: number;
	readonly tokens: number;
}

/** Token count of streamed text before the provider reports it: ASCII packs about four characters into a token. */
function estimateDeltaTokens(text: string): number {
	let ascii = 0;
	let other = 0;
	for (const char of text) {
		if (char.charCodeAt(0) < 128) ascii++;
		else other++;
	}
	return ascii / ASCII_CHARS_PER_TOKEN + other;
}

/**
 * Output tokens per second of the running turn. While a message streams the rate is an estimate over the last few
 * seconds; the message's reported usage then replaces it and calibrates the next estimate. Tool time never counts.
 */
export class LiveThroughput {
	private readonly now: () => number;
	private samples: Sample[] = [];
	private calibration = 1;
	private messageStart = 0;
	private firstDelta: number | undefined;
	private lastDelta = 0;
	private estimated = 0;
	private thinkingStreamed = false;
	private publishedAt = Number.NEGATIVE_INFINITY;
	private turnTokens = 0;
	private turnMs = 0;
	private current: number | undefined;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	get rate(): number | undefined {
		return this.current;
	}

	observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.turnTokens = 0;
				this.turnMs = 0;
				this.current = undefined;
				this.beginMessage();
				break;
			case "message_start":
				if (event.message.role === "assistant") this.beginMessage();
				break;
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (!STREAMED_DELTA_TYPES.has(update.type) || !("delta" in update)) break;
				if (update.type === "thinking_delta") this.thinkingStreamed = true;
				this.addDelta(update.delta);
				break;
			}
			case "message_end":
				if (event.message.role === "assistant") this.endMessage(event.message);
				break;
			case "agent_end":
				if (this.turnMs >= MIN_SPAN_MS) this.current = (this.turnTokens / this.turnMs) * 1000;
				break;
		}
	}

	private beginMessage(): void {
		this.samples = [];
		this.messageStart = this.now();
		this.firstDelta = undefined;
		this.estimated = 0;
		this.thinkingStreamed = false;
		this.publishedAt = Number.NEGATIVE_INFINITY;
	}

	private addDelta(delta: string): void {
		const at = this.now();
		const tokens = estimateDeltaTokens(delta);
		this.firstDelta ??= at;
		this.lastDelta = at;
		this.estimated += tokens;
		this.samples.push({ at, tokens });
		const stale = this.samples.findIndex((sample) => sample.at >= at - WINDOW_MS);
		if (stale > 0) this.samples.splice(0, stale);
		const first = this.samples[0];
		if (first === undefined || at - first.at < MIN_SPAN_MS || at - this.publishedAt < PUBLISH_MS) return;
		// The first delta opens the window, so its own tokens were generated before it.
		const received = this.samples.reduce((sum, sample) => sum + sample.tokens, 0) - first.tokens;
		this.current = ((received * this.calibration) / (at - first.at)) * 1000;
		this.publishedAt = at;
	}

	private endMessage(message: Extract<AgentSessionEvent, { type: "message_end" }>["message"]): void {
		if (message.role !== "assistant" || this.firstDelta === undefined) return;
		const output = message.usage.output;
		if (message.stopReason === "aborted" || message.stopReason === "error" || output <= 0) return;
		// Reasoning that never streamed is in `output` too, so such a message is timed from its start.
		const hidden = reasonedBeforeFirstDelta(message, this.thinkingStreamed);
		const elapsed = this.lastDelta - (hidden ? this.messageStart : this.firstDelta);
		if (!hidden && this.estimated > 0) this.calibration = Math.min(4, Math.max(0.25, output / this.estimated));
		if (elapsed <= 0) return;
		this.turnTokens += output;
		this.turnMs += elapsed;
		if (elapsed >= MIN_SPAN_MS) this.current = (output / elapsed) * 1000;
	}
}
