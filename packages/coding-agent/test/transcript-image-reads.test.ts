import { TuiAltScreen } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { loadToolResult, readTranscriptEntries } from "../src/modes/interactive/transcript-image-reads.ts";

const base = { parentId: null, timestamp: "2026-01-01T00:00:00.000Z" };
const picture = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
const toolResult = (id: string, data: string): SessionEntry => ({
	...base,
	type: "message",
	id,
	message: {
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "shot",
		content: [picture(data)],
		isError: false,
		timestamp: 1,
	},
});
const userMessage = (id: string, data: string): SessionEntry => ({
	...base,
	type: "message",
	id,
	message: { role: "user", content: [{ type: "text", text: "see" }, picture(data)], timestamp: 1 },
});
const customMessage = (id: string, display: boolean, data: string): SessionEntry => ({
	...base,
	type: "custom_message",
	id,
	customType: "note",
	content: [{ type: "text", text: "note" }, picture(data)],
	display,
});

/** A session whose `withoutImages` read leaves every picture out, and whose single-entry read gives it whole. */
function session() {
	const whole = [
		toolResult("t", "TOOL"),
		userMessage("u", "USER"),
		customMessage("h", false, "HIDDEN"),
		customMessage("s", true, "SHOWN"),
	];
	const without = JSON.parse(JSON.stringify(whole).replaceAll(/"data":"[A-Z]+"/g, '"data":""')) as SessionEntry[];
	return {
		buildContextEntries: vi.fn(async (options?: { withoutImages?: boolean }) =>
			options?.withoutImages ? without : whole,
		),
		getEntry: vi.fn(async (id: string) => whole.find((entry) => entry.id === id)),
	};
}

/** The data of the picture of each entry, as the read gave it. */
const pictures = (entries: readonly SessionEntry[]): unknown[] =>
	entries.map((entry) => {
		const content: unknown =
			entry.type === "message"
				? Reflect.get(entry.message, "content")
				: entry.type === "custom_message"
					? entry.content
					: undefined;
		const parts: { type?: string; data?: string }[] = Array.isArray(content) ? content : [];
		return parts.find((part) => part.type === "image")?.data;
	});

describe("the entries a transcript is built from", () => {
	it("leave pictures in the file in fullscreen, but for a custom message an extension shows", async () => {
		// Given
		const manager = session();
		// The read asks only which screen it is for.
		const fullscreen: unknown = Object.create(TuiAltScreen.prototype);

		// When
		const entries = await readTranscriptEntries(fullscreen, manager);

		// Then: a tool card reads its own later; a user's message and a hidden custom message show text only
		expect(pictures(entries)).toEqual(["", "", "", "SHOWN"]);
		expect(manager.getEntry.mock.calls).toEqual([["s"]]);
	});

	it("are read whole on the main screen, which prints every card", async () => {
		const manager = session();

		const entries = await readTranscriptEntries({}, manager);

		expect(pictures(entries)).toEqual(["TOOL", "USER", "HIDDEN", "SHOWN"]);
		expect(manager.getEntry).not.toHaveBeenCalled();
	});
});

describe("the tool result a card reads for its images", () => {
	it.each([
		["is that call's result", "t", "call-t", "TOOL"],
		["is another call's result by now", "t", "call-other", undefined],
		["is no tool result", "u", "call-u", undefined],
		["is gone", "missing", "call-missing", undefined],
	])("when the entry %s", async (_name, entryId, toolCallId, expected) => {
		const result = await loadToolResult(session(), entryId, toolCallId);

		const image = result?.content.find((part) => part.type === "image");
		expect(image?.type === "image" ? image.data : undefined).toBe(expected);
	});
});
