import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SessionPageReader } from "../../../src/core/session-page-reader.ts";
import {
	appendReduction,
	createReductionHarness,
	reductionSeed,
	renderReduction,
	savedReduction,
	textAssistant,
} from "../../support/context-reduction-fixture.ts";
import type { Harness } from "../harness.ts";

// senpi#9701: whether the answered request is still on the branch is structure the session manager holds in memory, so
// the end of a reply reads no earlier message from the session file.
const harnesses: Harness[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const h of harnesses.splice(0).reverse()) h.cleanup();
});

/** A session reopened from its file (bodies stay there) that has just sent a request from its current leaf. */
async function requestFromReopenedSession(): Promise<{ h: Harness; leaf: string }> {
	const { h: first } = await createReductionHarness();
	harnesses.push(first);
	appendReduction(first, reductionSeed());
	const file = first.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session");
	const { h } = await createReductionHarness({ sessionManager: SessionManager.open(file), siblingOf: first });
	harnesses.push(h);
	const leaf = h.sessionManager.getLeafId();
	if (!leaf) throw new Error("Expected a leaf");
	await renderReduction(h);
	expect((await savedReduction(h)).engaged).toBe(true);
	return { h, leaf };
}

function reply() {
	const message = textAssistant(400, 100);
	message.usage.input = 72_000;
	message.usage.totalTokens = 72_000;
	return message;
}

describe("message_end of a reply in a reopened session (senpi#9701)", () => {
	it("records the request's usage without reading a body from the session file", async () => {
		const { h } = await requestFromReopenedSession();
		const message = reply();
		appendReduction(h, [message]);
		const reads = vi.spyOn(SessionPageReader.prototype, "readLines");

		await h.getExtensionRunner().emitMessageEnd({ type: "message_end", message });

		expect(reads).not.toHaveBeenCalled();
		expect(await savedReduction(h)).toMatchObject({ anchorTokens: 72_000 });
		// The reader that does need the bodies goes through the counted seam.
		expect(reads).toHaveBeenCalled();
	});

	it("records nothing for a request whose branch was left", async () => {
		const { h, leaf } = await requestFromReopenedSession();
		const parent = (await h.sessionManager.getEntry(leaf))?.parentId;
		if (!parent) throw new Error("Expected an earlier entry");
		const earlier = (await h.sessionManager.getEntry(parent))?.parentId;
		if (!earlier) throw new Error("Expected an earlier entry");
		h.sessionManager.branch(earlier);
		const leafBefore = h.sessionManager.getLeafId();

		await h.getExtensionRunner().emitMessageEnd({ type: "message_end", message: reply() });

		expect(h.sessionManager.getLeafId()).toBe(leafBefore);
	});

	it("still records after a compaction that keeps the request's branch", async () => {
		const { h, leaf } = await requestFromReopenedSession();
		await h.sessionManager.appendCompaction("summary", leaf, 80_000);

		await h.getExtensionRunner().emitMessageEnd({ type: "message_end", message: reply() });

		expect(await savedReduction(h)).toMatchObject({ anchorTokens: 72_000 });
	});
});

describe("SessionManager.isOnBranch (senpi#9701)", () => {
	it("answers from the current leaf's path only", () => {
		const manager = SessionManager.inMemory();
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const left = manager.appendMessage({ role: "user", content: "left", timestamp: 2 });
		manager.branch(root);
		const right = manager.appendMessage({ role: "user", content: "right", timestamp: 3 });

		expect([root, left, right, "unknown"].map((id) => manager.isOnBranch(id))).toEqual([true, false, true, false]);
		manager.resetLeaf();
		expect(manager.isOnBranch(root)).toBe(false);
	});
});
