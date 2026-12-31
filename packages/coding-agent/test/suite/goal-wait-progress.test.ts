import { describe, expect, it } from "vitest";
import { formatGoalWaitLabel } from "../../src/core/extensions/builtin/goal/wait-progress.ts";

const barAt = (remainingMs: number, totalMs = 60_000): string =>
	formatGoalWaitLabel({ kind: "userGrace", remainingMs, totalMs, channelCounts: {} }).split(" ")[0] ?? "";

describe("goal wait progress bar", () => {
	it("fills ten cells in eighth steps and never overflows", () => {
		expect(barAt(60_000)).toBe("░░░░░░░░░░");
		expect(barAt(30_000)).toBe("█████░░░░░");
		expect(barAt(47_000)).toBe("██▏░░░░░░░");
		expect(barAt(0)).toBe("██████████");
		expect(barAt(90_000)).toBe("░░░░░░░░░░");
		expect(barAt(-5_000)).toBe("██████████");
	});
});

describe("goal wait label", () => {
	it.each([
		[181_000, "3:01"],
		[1_891_000, "31:31"],
		[2_882_000, "48:02"],
		[47_000, "0:47"],
		[-5_000, "0:00"],
	])("shows %i ms left as %s", (remainingMs, shown) => {
		const label = formatGoalWaitLabel({ kind: "userGrace", remainingMs, totalMs: 3_600_000, channelCounts: {} });
		expect(label.endsWith(` goal resumes in ${shown}`)).toBe(true);
	});

	it("names only the work that has no line of its own on screen", () => {
		const labelFor = (channelCounts: Record<string, number>) =>
			formatGoalWaitLabel({ kind: "monitor", remainingMs: 216_000, totalMs: 270_000, channelCounts });
		const shownElsewhere = { "terminal-monitors": 2, "senpi-task": 3, "omo-dag": 1 };

		expect(labelFor(shownElsewhere)).toBe("██░░░░░░░░ goal continues in 3:36");
		expect(labelFor({ ...shownElsewhere, "terminal-background-sessions": 1, "senpi-codemode": 2 })).toBe(
			"██░░░░░░░░ goal continues in 3:36 · 2 evals · 1 bash",
		);
	});

	it("keeps the user-grace label free of monitor wording", () => {
		const label = formatGoalWaitLabel({
			kind: "userGrace",
			remainingMs: 30_000,
			totalMs: 60_000,
			channelCounts: { "terminal-monitors": 3 },
		});

		expect(label).not.toContain("monitor");
	});
});
