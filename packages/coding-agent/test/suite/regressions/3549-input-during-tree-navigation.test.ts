/** senpi#3549: input queued while the session tree is being navigated is sent when the navigation ends. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

let harness: Harness | undefined;

afterEach(() => {
	harness?.cleanup();
	harness = undefined;
});

/** A session with two turns whose navigation back to the first answer waits in `session_before_tree`. */
async function heldNavigation() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	harness = await createHarness({
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.on("session_before_tree", async () => {
					reached.resolve();
					await release.promise;
					return { summary: { summary: "left branch", details: {} } };
				});
			},
		],
	});
	const { session } = harness;
	harness.setResponses(["one", "two", "three"].map((text) => fauxAssistantMessage(text)));
	await session.prompt("first");
	await session.prompt("second");
	const answer = (await session.sessionManager.getEntries()).find(
		(entry) => entry.type === "message" && entry.message.role === "assistant",
	);
	if (answer === undefined) throw new Error("the first turn left no answer");
	const start = () => {
		const navigation = session.navigateTree(answer.id, { summarize: true });
		return { navigation, reached: reached.promise, release: () => release.resolve() };
	};
	return { harness, session, start };
}

function nextSettle(session: Harness["session"]): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			unsubscribe();
			resolve();
		});
	});
}

it("sends input that was queued while the branch summary ran", async () => {
	const { harness, session, start } = await heldNavigation();
	const { navigation, reached, release } = start();
	await reached;
	await session.steer("typed during the summary", undefined, { clientMessageId: "client-1" });
	const settled = nextSettle(session);

	release();
	await navigation;
	await settled;

	expect(getUserTexts(harness)).toEqual(["first", "typed during the summary"]);
	expect(session.readPendingInputs()).toEqual([]);
});

it("leaves input that already waited before the navigation for the next prompt", async () => {
	const { harness, session, start } = await heldNavigation();
	await session.followUp("held from before", undefined, { clientMessageId: "client-1" });
	const { navigation, reached, release } = start();
	await reached;

	release();
	await navigation;
	await session.waitForIdle();

	expect(getUserTexts(harness)).toEqual(["first"]);
	expect(session.readPendingInputs().map((input) => input.state)).toEqual(["queued"]);
});
