import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import {
	appendReduction,
	createReductionHarness,
	reductionSeed,
	renderReduction,
	savedReduction,
	textAssistant,
} from "../support/context-reduction-fixture.ts";
import { createHarness, type Harness } from "./harness.ts";

// senpi#9626: every answer read the whole branch to look for one entry id.
describe("the compaction builtin's session reads when an answer ends", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	it("does not read the whole branch again for each answer", async () => {
		// Given a session that already answered once
		const harness = await createHarness({ persistSession: true, extensionFactories: [compactionExtension] });
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([1, 2, 3].map((run) => fauxAssistantMessage(`answer ${run}`)));
		await harness.session.prompt("first");
		const branchReads = vi.spyOn(harness.sessionManager, "getBranch");

		// When two more answers end
		await harness.session.prompt("second");
		await harness.session.prompt("third");

		// Then neither read the branch from its root
		expect(branchReads).not.toHaveBeenCalled();
	});

	async function requestSent() {
		const { h } = await createReductionHarness();
		harnesses.push(h);
		appendReduction(h, reductionSeed());
		const earlier = h.sessionManager.getLeafId();
		await renderReduction(h);
		const sentFrom = h.sessionManager.getLeafId();
		if (earlier === null || sentFrom === null || earlier === sentFrom)
			throw new Error("the request must save its frontier");
		const answer = textAssistant(400, 100);
		answer.usage.input = 72_000;
		answer.usage.totalTokens = 72_000;
		const end = () => h.getExtensionRunner().emitMessageEnd({ type: "message_end", message: answer });
		return { h, earlier, sentFrom, end };
	}

	it("does not record the usage of an answer whose request left the branch", async () => {
		// Given a request that was sent from an entry the session then moved away from
		const { h, earlier, end } = await requestSent();
		h.sessionManager.branch(earlier);
		const leaf = h.sessionManager.getLeafId();

		// When its answer ends
		await end();

		// Then nothing was recorded on the branch the session is on now
		expect(h.sessionManager.getLeafId()).toBe(leaf);
	});

	it("records the usage of an answer when the session came back to the branch of its request", async () => {
		// Given a session that wrote on another branch and came back, so it gained an entry its branch does not hold
		const { h, earlier, sentFrom, end } = await requestSent();
		h.sessionManager.branch(earlier);
		appendReduction(h, [{ role: "user", content: "elsewhere", timestamp: 401 }]);
		h.sessionManager.branch(sentFrom);

		// When the answer ends
		await end();

		// Then its usage is recorded
		expect(await savedReduction(h)).toMatchObject({ anchorTokens: 72_000 });
	});
});
