import { beforeAll, describe, expect, it } from "vitest";
import { UserMessageSelectorComponent } from "./user-message-selector.ts";
import { initTheme } from "../theme/theme.ts";

describe("UserMessageSelectorComponent palette view", () => {
	beforeAll(() => initTheme("dark"));
	it("returns searchable content rows and a local selection index", () => {
		const selector = new UserMessageSelectorComponent(
			[{ id: "a", text: "first" }, { id: "b", text: "second" }],
			() => {},
			() => {},
		);
		const initial = selector.getPaletteView(80, 1);
		expect(initial.title).toBe("Fork from Message");
		expect(initial.query).toBe("");
		expect(initial.rows).toHaveLength(1);
		expect(initial.selectedRow).toBe(0);
		selector.handleInput("f");
		expect(selector.getPaletteView(80, 3).query).toBe("f");
	});

	it("selects the actual filtered row and never forks an item for an empty query result", () => {
		let selected: string | undefined;
		const selector = new UserMessageSelectorComponent(
			[{ id: "a", text: "alpha" }, { id: "b", text: "beta" }, { id: "c", text: "gamma" }],
			(id) => { selected = id; },
			() => {},
			"a",
		);
		selector.handleInput("g");
		selector.handleInput("\r");
		expect(selected).toBe("c");
		selected = undefined;
		selector.handleInput("z");
		selector.handleInput("\r");
		expect(selected).toBeUndefined();
	});

	it("keeps navigation and bounded rows tied to the item that Enter selects", () => {
		let selected: string | undefined;
		const selector = new UserMessageSelectorComponent(
			Array.from({ length: 15 }, (_, i) => ({ id: `id-${i}`, text: `message ${i}` })),
			(id) => { selected = id; },
			() => {},
			"id-14",
		);
		const view = selector.getPaletteView(80, 3);
		expect(view.rows).toEqual(["message 12", "message 13", "message 14"]);
		expect(view.selectedRow).toBe(2);
		selector.handleInput("\x1b[A");
		selector.handleInput("\r");
		expect(selected).toBe("id-13");
	});

	it("deletes a query character with the configured backspace binding", () => {
		const selector = new UserMessageSelectorComponent([{ id: "a", text: "alpha" }], () => {}, () => {});
		selector.handleInput("a");
		selector.handleInput("\x7f");
		expect(selector.getPaletteView(80, 2).query).toBe("");
	});
});
