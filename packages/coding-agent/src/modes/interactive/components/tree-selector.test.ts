import { beforeAll, describe, expect, it } from "vitest";
import type { SessionTreeNode } from "../../../core/session-manager.ts";
import { TreeSelectorComponent } from "./tree-selector.ts";
import { initTheme } from "../theme/theme.ts";

describe("TreeSelectorComponent palette view", () => {
	beforeAll(() => initTheme("dark"));
	it("keeps the tree content searchable and reports the visible selection", () => {
		const tree: SessionTreeNode[] = [{ entry: {
			type: "message", id: "user-1", parentId: null, timestamp: new Date().toISOString(),
			message: { role: "user", content: "tree palette phrase", timestamp: Date.now() },
		}, children: [] }];
		const selector = new TreeSelectorComponent(tree, "user-1", 24, () => {}, () => {});
		const view = selector.getPaletteView(80, 3);
		expect(view.title).toBe("Session Tree");
		expect(view.query).toBe("");
		expect(view.rows.join(" ")).toContain("tree palette phrase");
		expect(view.selectedRow).toBe(0);
		selector.handleInput("palette");
		expect(selector.getPaletteView(80, 3).rows.join(" ")).toContain("tree palette phrase");
	});

	it("preserves literal slash-parenthesis text in message content", () => {
		const tree: SessionTreeNode[] = [{ entry: {
			type: "message", id: "literal", parentId: null, timestamp: new Date().toISOString(),
			message: { role: "user", content: "literal (/ content", timestamp: Date.now() },
		}, children: [] }];
		const selector = new TreeSelectorComponent(tree, "literal", 24, () => {}, () => {});
		expect(selector.getPaletteView(80, 3).rows.join(" ")).toContain("literal (/ content");
	});
});
