import { describe, expect, it } from "vitest";
import { startupCardLines } from "../../../src/modes/interactive/components/startup-card.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

initTheme("dark");

const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

function cardFor(columns: number): string[] {
	return startupCardLines({
		appName: "OmO",
		version: "5.1.101",
		cwd: "/tmp/project",
		actions: "",
		hints: "",
		columns,
		model: "deepseek-v4.1-flash",
		examples: [],
	});
}

describe("startup card self-check", () => {
	it("replaces Recent activity with the supplied self-check rows and keeps the frame rectangular", () => {
		const lines = startupCardLines({
			appName: "OmO",
			version: "5.1.109",
			cwd: "/tmp/project",
			actions: "",
			hints: "",
			columns: 120,
			model: "deepseek-v4.1-flash",
			examples: [],
			selfCheck: ["Update Available", "New version 5.1.111 is available."],
		});
		const plain = lines.map(stripAnsi).join("\n");
		expect(plain).toContain("Self-check");
		expect(plain).toContain("New version 5.1.111 is available.");
		expect(plain).not.toContain("Recent activity");
		expect(new Set(lines.map((line) => stripAnsi(line).length)).size).toBe(1);

		// A long notice wraps instead of being cut: its final word survives somewhere in the card.
		const longCard = startupCardLines({
			appName: "OmO",
			version: "5.1.109",
			cwd: "/tmp/project",
			actions: "",
			hints: "",
			columns: 100,
			model: "deepseek-v4.1-flash",
			examples: [],
			selfCheck: ["Non-recommended model 'deepseek-v4.1-flash': odd behavior is the default state; and more words follow"],
		}).map(stripAnsi);
		const joined = longCard.join(" ");
		expect(joined).toContain("Non-recommended");
		expect(joined).toContain("follow");
		expect(longCard.some((line) => line.includes("…Non-recommended"))).toBe(false);
	});
});

describe("startup card geometry", () => {
	it.each([80, 100, 120, 186])("keeps the frame rectangular at %i columns", (columns) => {
		const widths = cardFor(columns).map((line) => stripAnsi(line).length);
		expect(new Set(widths).size, widths.join(",")).toBe(1);
	});

	it("widens with the column it is painted into instead of an assumed terminal size", () => {
		const narrow = stripAnsi(cardFor(80)[0] ?? "").length;
		const wide = stripAnsi(cardFor(186)[0] ?? "").length;
		expect(wide).toBeGreaterThan(narrow);
	});

	it("caps the frame so it stays a panel rather than a wall", () => {
		expect(stripAnsi(cardFor(400)[0] ?? "").length).toBe(120);
	});
});
