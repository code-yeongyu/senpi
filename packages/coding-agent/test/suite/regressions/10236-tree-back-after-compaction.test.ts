// senpi#10236. Going back behind a compaction gives the context the branch had before it.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

const settings = { compaction: { keepRecentTokens: 1 } };
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function open(options: HarnessOptions = {}) {
	const h = await createHarness({ persistSession: true, settings, ...options });
	harnesses.push(h);
	h.setResponses([
		fauxAssistantMessage("answer 1"),
		fauxAssistantMessage("answer 2"),
		...Array.from({ length: 6 }, () => fauxAssistantMessage("later")),
	]);
	return h;
}

it.each([1, 2].flatMap((compactions) => [false, true].map((reopened) => ({ compactions, reopened }))))(
	"keeps the earlier conversation ($compactions compactions, reopened: $reopened)",
	async (row) => {
		let h = await open();
		await h.session.prompt("question 1 " + "x".repeat(9000));
		await h.session.prompt("question 2");
		await h.session.waitForIdle();
		const answers = (await h.sessionManager.getBranch()).filter(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		);
		const target = answers.at(-1);
		if (!target) throw new Error("Missing answer");
		await h.session.compact();
		if (row.compactions === 2) {
			await h.session.prompt("question 3 " + "y".repeat(9000));
			await h.session.waitForIdle();
			await h.session.compact();
		}
		if (row.reopened) {
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("Missing session file");
			h.session.dispose();
			h = await open({ sessionManager: SessionManager.open(file), restoreSessionContext: true });
		}

		await h.session.navigateTree(target.id, { summarize: false });
		await h.session.prompt("fresh");
		await h.session.waitForIdle();

		const request = h.faux.getCallLog().at(-1)?.context.messages.map(getMessageText) ?? [];
		expect(request.map((text) => text.split(" x")[0])).toEqual([
			"question 1",
			"answer 1",
			"question 2",
			"answer 2",
			"fresh",
		]);
	},
);

// A question that is selected again is left out itself, so the leaf goes to the entry before it.
it.each([false, true].flatMap((summarize) => [false, true].map((reopened) => ({ summarize, reopened }))))(
	"goes back to a question that the compaction kept first (summarize: $summarize, reopened: $reopened)",
	async (row) => {
		const keepFromQuestion = { compaction: { keepRecentTokens: 60 } };
		let h = await open({ settings: keepFromQuestion });
		await h.session.prompt("question 1 " + "x".repeat(9000));
		await h.session.prompt("question 2 " + "y".repeat(200));
		await h.session.waitForIdle();
		await h.session.compact();
		const branch = await h.sessionManager.getFullBranch();
		const kept = branch.find((entry) => entry.type === "compaction")?.firstKeptEntryId;
		const question = branch.find((entry) => entry.id === kept);
		if (question?.type !== "message") throw new Error("The compaction kept no message first");
		expect(getMessageText(question.message)).toContain("question 2");
		if (row.reopened) {
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("Missing session file");
			h.session.dispose();
			h = await open({
				settings: keepFromQuestion,
				sessionManager: SessionManager.open(file),
				restoreSessionContext: true,
			});
		}

		await h.session.navigateTree(question.id, { summarize: row.summarize });
		await h.session.prompt("fresh");
		await h.session.waitForIdle();

		const request = h.faux.getCallLog().at(-1)?.context.messages.map(getMessageText) ?? [];
		expect(request.slice(0, 2).map((text) => text.split(" x")[0])).toEqual(["question 1", "answer 1"]);
		expect(request.at(-1)).toBe("fresh");
		expect(request.some((text) => text.startsWith("question 2"))).toBe(false);
	},
);
