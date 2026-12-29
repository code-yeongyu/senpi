import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { largeText, writeLargeSession } from "./large-session.ts";

describe("largeText", () => {
	test("returns exactly the requested characters and the same text for the same seed", () => {
		const first = largeText(4096, 7);
		expect(first.length).toBe(4096);
		expect(largeText(4096, 7)).toBe(first);
		expect(largeText(4096, 8)).not.toBe(first);
		expect(first.endsWith(".")).toBe(false);
	});
});

describe("writeLargeSession", () => {
	test("writes a valid alternating session within 3% of the target size", () => {
		const dir = mkdtempSync(join(tmpdir(), "large-session-"));
		try {
			const session = writeLargeSession(dir, "/work", 7_000_000);
			const size = statSync(session.file).size;
			expect(Math.abs(size - 7_000_000) / 7_000_000).toBeLessThan(0.03);
			const lines = readFileSync(session.file, "utf8").trim().split("\n");
			expect(lines.length).toBe(session.messages);
			expect(JSON.parse(lines[0] ?? "{}").type).toBe("session");
			const last = JSON.parse(lines.at(-1) ?? "{}");
			expect(last.message.content[0].text).toBe(session.lastAnswer);
			const users = lines.filter((line) => JSON.parse(line).message?.role === "user").length;
			const assistants = lines.filter((line) => JSON.parse(line).message?.role === "assistant").length;
			expect(users + 1).toBe(assistants);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
