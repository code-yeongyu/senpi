import { fauxAssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

/** A turn held by its model answer, with a typed message, another session's message and a notice waiting behind it. */
async function busySession(deliverAs: "steer" | "followUp") {
	const harness = await createHarness({ persistSession: true });
	harnesses.push(harness);
	const gate = Promise.withResolvers<void>();
	const requests: string[] = [];
	const answer = (context: TranscriptContext) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("ok");
	};
	harness.setResponses([
		async (_context, options) => {
			options?.signal?.addEventListener("abort", () => gate.resolve(), { once: true });
			await gate.promise;
			return fauxAssistantMessage("first reply");
		},
		answer,
		answer,
		answer,
	]);
	const { session } = harness;
	const started = new Promise<void>((resolve) => {
		const stop = session.subscribe((event) => {
			if (event.type !== "agent_start") return;
			stop();
			resolve();
		});
	});
	const turn = session.prompt("start work");
	await started;
	const admission = session.externalAdmission;
	const admitted = admission.admit({
		delivery_id: "d-1",
		text: "from another session",
		deliverAs,
		...(deliverAs === "steer" ? { expected_turn_id: admission.turnEpoch } : {}),
	});
	expect(admitted.kind).toBe(deliverAs === "steer" ? "steered" : "queued");
	void session.sendCustomMessage(
		{ customType: "notice", content: "background job done", display: false },
		{ triggerTurn: true, deliverAs },
	);
	await session.prompt("typed here", { streamingBehavior: deliverAs });

	let editor = "";
	const terminal = Object.assign(Object.create(InteractiveMode.prototype), {
		runtimeHost: { session },
		compactionInFlightMessages: [],
		compactionQueuedMessages: [],
		compactionTransferAbortControllers: new Map(),
		editor: {
			getText: () => editor,
			setText: (text: string) => {
				editor = text;
			},
		},
		updatePendingMessagesDisplay: () => {},
	});
	return { session, turn, admission, requests, terminal, release: () => gate.resolve(), editor: () => editor };
}

it.each(["steer", "followUp"] as const)(
	"editing queued messages takes back only typed input (%s)",
	async (deliverAs) => {
		const { session, turn, admission, requests, terminal, release, editor } = await busySession(deliverAs);

		terminal.restoreQueuedMessagesToEditor();
		expect(editor()).toBe("typed here");
		expect(admission.list().pending).toEqual(["d-1"]);

		release();
		await turn;
		await session.waitForSettledSessionWork();
		expect(admission.list()).toEqual({ pending: [], emitted: ["d-1"] });
		expect(requests.at(-1)).toContain("from another session");
		expect(requests.at(-1)).toContain("background job done");
		expect(requests.join()).not.toContain("typed here");
	},
);

it.each(["steer", "followUp"] as const)("stopping the turn keeps them for the next one (%s)", async (deliverAs) => {
	const { session, turn, admission, requests, terminal, editor } = await busySession(deliverAs);

	await terminal.abortAndFireQueuedMessages();
	await turn;
	await session.waitForSettledSessionWork();
	expect(editor()).toBe("typed here");
	expect(requests).toEqual([]);

	await session.prompt("go on");
	await session.waitForSettledSessionWork();
	expect(admission.list()).toEqual({ pending: [], emitted: ["d-1"] });
	expect(requests.join()).toContain("from another session");
	expect(requests.join()).toContain("background job done");
});
