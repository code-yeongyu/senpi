import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { FooterComponent, formatCwdForFooter } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import {
	createFooterData,
	createFooterSession as createFooterSessionFixture,
	type FooterSessionOptions,
} from "./helpers/footer-test-fixtures.ts";

function createFooterSession(options: FooterSessionOptions) {
	const session = createFooterSessionFixture(options);
	Object.assign(session, { modelRuntime: { isUsingSubscription: () => false } });
	return session;
}

describe("formatCwdForFooter", () => {
	it("does not abbreviate sibling paths that share the home prefix", () => {
		expect(formatCwdForFooter("/home/user2", "/home/user")).toBe("/home/user2");
	});

	it("abbreviates the home directory and descendants", () => {
		expect(formatCwdForFooter("/home/user", "/home/user")).toBe("~");
		expect(formatCwdForFooter("/home/user/project", "/home/user")).toBe("~/project");
	});
});

describe("FooterComponent width handling", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("keeps all lines within width for wide session names", () => {
		const width = 93;
		const session = createFooterSession({ sessionName: "中文".repeat(30) });
		const footer = new FooterComponent(session, createFooterData(1));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps stats line within width for wide model and provider names", () => {
		const width = 60;
		const session = createFooterSession({
			sessionName: "",
			modelId: "模".repeat(30),
			provider: "供應商",
			reasoning: true,
			thinkingLevel: "high",
			usage: { input: 12_345, output: 6_789, cacheRead: 0, cacheWrite: 0, cost: { total: 1.234 } },
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("updates usage totals after an entry is appended", async () => {
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		const session = createFooterSession({ sessionName: "", usage });
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(120).join("\n"))).toContain("$0.500");

		(await session.sessionManager.getEntries()).push({
			type: "message",
			message: { role: "assistant", usage },
		} as never);
		expect(stripAnsi(footer.render(120).join("\n"))).toContain("$1.000");
	});

	it("keeps the model label and context block visible at narrow widths", () => {
		const width = 60;
		const session = createFooterSession({
			sessionName: "deep-work-on-footer-layout",
			modelId: "test-model",
			reasoning: true,
			thinkingLevel: "high",
			usage: { input: 12_345, output: 6_789, cacheRead: 50, cacheWrite: 50, cost: { total: 1.234 } },
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		const plain = lines.map((line) => stripAnsi(line)).join("\n");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		expect(plain).toContain("test-model:high");
		expect(plain).toContain("main");
		expect(plain).toContain("(auto)");
		expect(plain).toContain("…");
	});

	it("elides the path without hiding cache and cost stats", () => {
		const width = 80;
		const session = createFooterSession({
			sessionName: "",
			modelId: "test-model",
			provider: "test",
			reasoning: true,
			thinkingLevel: "high",
			cwd: "/workspace/client/platform/services/senpi/packages/coding-agent",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 50,
				cacheWrite: 50,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		const plain = lines.map((line) => stripAnsi(line)).join("\n");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		expect(plain).toContain("CH 25%");
		expect(plain).toContain("$1.234");
		expect(plain).toContain("test-model:high");
		expect(plain).toMatch(/^…/);
		expect(plain).toContain("coding-agent");
		expect(plain).not.toContain("/workspace/client");
	});

	it("gives up the cache rate, then the cost as the width shrinks, never the context usage", () => {
		const session = createFooterSession({
			sessionName: "",
			usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 50, cost: { total: 1.234 } },
		});
		const data = createFooterData(1);
		Object.assign(data, { getExtensionStatuses: () => new Map([["build", "compiling the workspace"]]) });
		const footer = new FooterComponent(session, data);

		const seen = new Set<string>();
		for (let width = 120; width >= 23; width--) {
			const usage = footer.render(width)[1] ?? "";
			const plain = stripAnsi(usage);
			expect(visibleWidth(usage), `width ${width}`).toBeLessThanOrEqual(width);
			expect(plain, `width ${width}`).toContain("25K/200K (12.3%) (auto)");
			const shown = [plain.includes("CH 25%"), plain.includes("$1.234")];
			seen.add(shown.map(Number).join(""));
		}
		expect([...seen]).toEqual(["11", "01", "00"]);
	});

	it("shows the output speed right after the context meter", () => {
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		const footer = new FooterComponent(createFooterSession({ sessionName: "", usage }), createFooterData(1));
		footer.setThroughput(52.4);
		expect(stripAnsi(footer.render(100)[1] ?? "")).toMatch(/\(auto\) • 52 TPS • \$0\.500$/);
		footer.setThroughput(4.26);
		expect(stripAnsi(footer.render(100)[1] ?? "")).toContain("4.3 TPS");
		footer.setThroughput(undefined);
		expect(stripAnsi(footer.render(100)[1] ?? "")).not.toContain("TPS");
	});

	it("pins the stats to the right edge and keeps them beside a status longer than the line", () => {
		const session = createFooterSession({
			sessionName: "",
			usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 1.234 } },
		});
		let statuses = new Map([
			["b", "second"],
			["a", "first"],
		]);
		const data = createFooterData(1);
		Object.assign(data, { getExtensionStatuses: () => statuses });
		const footer = new FooterComponent(session, data);

		const fitting = footer.render(100)[1] ?? "";
		expect(visibleWidth(fitting)).toBe(100);
		expect(stripAnsi(fitting)).toMatch(/^first • second {2,}\S.*\$1\.234$/);

		statuses = new Map([["goal", `Goal blocked: ${"waiting for the review ".repeat(10)}`]]);
		const crowded = footer.render(100)[1] ?? "";
		expect(visibleWidth(crowded)).toBe(100);
		expect(stripAnsi(crowded)).toMatch(/^Goal blocked: .*… {3}\S.*\$1\.234$/);
	});

	it("still renders the model label at very narrow widths", () => {
		const width = 30;
		const session = createFooterSession({
			sessionName: "deep-work-on-footer-layout",
			modelId: "test-model",
			reasoning: true,
			thinkingLevel: "high",
			usage: { input: 12_345, output: 6_789, cacheRead: 50, cacheWrite: 50, cost: { total: 1.234 } },
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		const plain = lines.map((line) => stripAnsi(line)).join("\n");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		expect(plain).toContain("test-model");
	});
});
