/** senpi#3549: a message typed while a compaction runs waits in the engine's queue, not in a list of the TUI. */
import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { getUserTexts } from "../harness.ts";
import {
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

const ALT_ENTER = "\x1b\r";
const ALT_UP = "\x1b[1;3A";

afterEach(disposeLiveModes);

/** A TUI whose manual compaction waits until `finish` completes or cancels it. */
async function compactingTui() {
	const reached = Promise.withResolvers<void>();
	const outcome = Promise.withResolvers<"complete" | "cancel">();
	const tui = await createLiveInteractiveMode({
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi: ExtensionAPI) => {
				pi.on("session_before_compact", async ({ preparation }) => {
					reached.resolve();
					if ((await outcome.promise) === "cancel") return { cancel: true };
					const { firstKeptEntryId, tokensBefore } = preparation;
					return { compaction: { summary: "summary", firstKeptEntryId, tokensBefore } };
				});
			},
		],
	});
	const { session } = tui.harness;
	tui.harness.setResponses(["one", "two", "three", "four"].map((text) => fauxAssistantMessage(text)));
	await session.prompt("first");
	await session.prompt("second");
	const compaction = session.compact().then(
		() => undefined,
		() => undefined,
	);
	await reached.promise;
	const finish = async (how: "complete" | "cancel") => {
		outcome.resolve(how);
		await compaction;
	};
	return { tui, session, finish };
}

async function send(tui: LiveInteractiveMode, text: string, key: string, method: "steer" | "followUp"): Promise<void> {
	const queued = tui.nextReturn(method);
	tui.type(text);
	tui.press(key);
	await queued;
}

function nextSettle(session: LiveInteractiveMode["harness"]["session"]): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			unsubscribe();
			resolve();
		});
	});
}

describe("a message typed during a compaction (senpi#3549)", () => {
	it("shows the engine's status and is sent once when the compaction completes", async () => {
		const { tui, session, finish } = await compactingTui();
		await send(tui, "later", ALT_ENTER, "followUp");
		await send(tui, "sooner", ENTER, "steer");

		expect(session.readPendingInputs().map(({ text, state }) => [text, state])).toEqual([
			["later", "queued"],
			["sooner", "queued"],
		]);
		const rows = tui.pending().join("\n");
		expect(rows).toContain("Steering: sooner");
		expect(rows).toContain("Queued - sent after this turn");

		const settled = nextSettle(session);
		await finish("complete");
		await settled;

		expect(getUserTexts(tui.harness).filter((text) => text === "sooner" || text === "later")).toEqual([
			"sooner",
			"later",
		]);
		expect(session.readPendingInputs()).toEqual([]);
	});

	it("goes back to the editor in the order typed when the compaction is cancelled", async () => {
		const { tui, session, finish } = await compactingTui();
		await send(tui, "typed first", ALT_ENTER, "followUp");
		await send(tui, "typed second", ENTER, "steer");

		await finish("cancel");

		expect(tui.editorText()).toBe("typed first\n\ntyped second");
		expect((await session.getPendingInputs()).inputs).toEqual([]);
		expect(getUserTexts(tui.harness)).toEqual(["first", "second"]);
	});

	it("can be taken back with the dequeue key while the compaction still runs", async () => {
		const { tui, session, finish } = await compactingTui();
		await send(tui, "changed my mind", ENTER, "steer");

		tui.press(ALT_UP);
		expect(tui.editorText()).toBe("changed my mind");
		await finish("complete");
		await session.waitForIdle();

		expect((await session.getPendingInputs()).inputs).toEqual([]);
		expect(getUserTexts(tui.harness)).not.toContain("changed my mind");
	});

	it("keeps an image that was pasted into it", async () => {
		const { tui, session, finish } = await compactingTui();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		Reflect.get(tui.mode, "pendingImages").set(1, image);
		await send(tui, "look at [Image #1]", ENTER, "steer");

		const settled = nextSettle(session);
		await finish("complete");
		await settled;

		const sent = session.messages.find(
			(message) => message.role === "user" && JSON.stringify(message).includes("look at"),
		);
		expect(sent).toMatchObject({ content: expect.arrayContaining([image]) });
	});

	it("comes back to the editor with its image, ahead of a draft that has one too", async () => {
		const { tui, session, finish } = await compactingTui();
		const picture = (data: string): ImageContent => ({ type: "image", data, mimeType: "image/png" });
		const paste = (image: ImageContent) => {
			const editor = tui.internals.editor as unknown as { insertImageMarker(): number };
			Reflect.get(tui.mode, "pendingImages").set(editor.insertImageMarker(), image);
		};
		const queued = tui.nextReturn("steer");
		tui.type("queued ");
		paste(picture("cXVldWVk"));
		tui.press(ENTER);
		await queued;
		tui.type("draft ");
		paste(picture("ZHJhZnQ="));

		await finish("cancel");
		expect(tui.editorText()).toBe("queued [Image #1]\n\ndraft [Image #2]");

		const settled = nextSettle(session);
		tui.press(ENTER);
		await settled;
		const sent = session.messages.findLast((message) => message.role === "user");
		expect(sent).toMatchObject({
			content: [{ type: "text" }, picture("cXVldWVk"), picture("ZHJhZnQ=")],
		});
	});

	it("is refused at once when it names an unknown command", async () => {
		const { tui, session, finish } = await compactingTui();
		await send(tui, "/not-a-command", ENTER, "steer");

		expect(tui.editorText()).toBe("/not-a-command");
		expect(session.readPendingInputs()).toEqual([]);
		await finish("cancel");
	});
});
