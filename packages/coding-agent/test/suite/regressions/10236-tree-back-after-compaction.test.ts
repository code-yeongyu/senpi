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

it.each([
	{ compactions: 1, reopened: false },
	{ compactions: 1, reopened: true },
	{ compactions: 2, reopened: false },
	{ compactions: 2, reopened: true },
])("keeps the earlier conversation ($compactions compactions, reopened: $reopened)", async (row) => {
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
});
