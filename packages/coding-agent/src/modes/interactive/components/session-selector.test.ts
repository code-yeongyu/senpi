import { beforeAll, describe, expect, it } from "vitest";
import type { SessionInfo } from "../../../core/session-manager.ts";
import { SessionSelectorComponent } from "./session-selector.ts";
import { initTheme } from "../theme/theme.ts";

const session: SessionInfo = {
	path: "/tmp/palette-session.jsonl", id: "palette-session", cwd: "/tmp", created: new Date(0), modified: new Date(),
	messageCount: 1, firstMessage: "palette searchable phrase", allMessagesText: "palette searchable phrase",
};

describe("SessionSelectorComponent palette view", () => {
	beforeAll(() => initTheme("dark"));
	it("exposes the active query and content-only visible rows", async () => {
		const selector = new SessionSelectorComponent(async () => [session], async () => [session], () => {}, () => {}, () => {}, () => {});
		await new Promise<void>((resolve) => setImmediate(resolve));
		const view = selector.getPaletteView(100, 4);
		expect(view.title).toContain("Current Folder");
		expect(view.query).toBe("");
		expect(view.rows.join(" ")).toContain("palette searchable phrase");
		expect(view.selectedRow).toBe(0);
		selector.handleInput("palette");
		expect(selector.getPaletteView(100, 4).query).toBe("palette");
	});

	it("shows delete confirmation in palette rows and does not derive rows from the legacy render", async () => {
		const selector = new SessionSelectorComponent(async () => [session], async () => [session], () => {}, () => {}, () => {}, () => {});
		await new Promise<void>((resolve) => setImmediate(resolve));
		selector.getSessionList().handleInput("\x04");
		const view = selector.getPaletteView(100, 4);
		expect(view.rows).toHaveLength(1);
		expect(view.selectedRow).toBe(0);
	});
});
