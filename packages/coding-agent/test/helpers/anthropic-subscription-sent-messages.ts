import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { streamAnthropicSubscription } from "../../src/core/extensions/builtin/anthropic-subscription/stream.ts";

export const TEST_MODEL: Model<Api> = {
	id: "claude-test",
	name: "claude-test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 1_000,
};

/**
 * The messages the Claude subscription lane is about to send for a request. Its request hook sees them before the lane
 * starts anything, and refusing there keeps Claude Code from running.
 */
export async function sentByLane(messages: Message[]): Promise<Message[]> {
	let sent: Message[] | undefined;
	const onPayload = (payload: unknown) => {
		sent = (payload as { messages: Message[] }).messages;
		throw new Error("captured");
	};
	await streamAnthropicSubscription(TEST_MODEL, { messages }, { cwd: process.cwd(), onPayload }).result();
	if (sent === undefined) throw new Error("the lane showed no request");
	return sent;
}
