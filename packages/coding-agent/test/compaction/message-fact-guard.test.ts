import type { UserMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { estimateTotalTokens } from "../../src/core/compaction/overflow-retry.ts";
import { messageEdited } from "../../src/core/message-facts.ts";
import { takeUndeclaredEdits } from "../support/message-fact-guard.ts";

// senpi#9703: an in-place edit that skips messageEdited() fails the test that made it, in every test of this suite.
it("catches an in-place edit that was not declared, and none that was", () => {
	const message: UserMessage = { role: "user", content: "a question", timestamp: 1 };
	estimateTotalTokens([message]);
	message.content = "a question, now with a much longer answer to give";
	messageEdited(message);
	estimateTotalTokens([message]);
	expect(takeUndeclaredEdits()).toEqual([]);

	message.content = "cut";
	estimateTotalTokens([message]);

	expect(takeUndeclaredEdits()).not.toEqual([]);
});
