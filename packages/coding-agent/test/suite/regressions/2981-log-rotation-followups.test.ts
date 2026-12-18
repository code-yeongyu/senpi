import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpLogger } from "../../../src/core/extensions/builtin/mcp/log.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	directories.push(directory);
	return directory;
}

describe("senpi#2981 log rotation follow-ups", () => {
	it("notes a paused MCP file sink once per outage, not once per retry window", async () => {
		vi.useFakeTimers();
		try {
			const directory = tempDir("senpi-2981-");
			const logDir = join(directory, "logs");
			mkdirSync(logDir, { recursive: true });
			const logger = createMcpLogger("alpha", { logDir });
			// block the file path with a directory so every write fails
			const blockedPath = join(logDir, "alpha.log");
			const sinkNotes = (): string[] => logger.getRingBuffer().filter((line) => line.includes("file sink"));

			mkdirSync(blockedPath);
			logger.error("boom 1");
			expect(sinkNotes()).toHaveLength(1);
			expect(sinkNotes()[0]).toContain("retrying");

			// a second failed attempt after the retry window is the same outage: still one note
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("boom 2");
			expect(sinkNotes()).toHaveLength(1);

			// a successful write ends the outage; the next failure is a new outage
			rmSync(blockedPath, { recursive: true, force: true });
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("recovered");
			expect(sinkNotes()).toHaveLength(1);
			rmSync(blockedPath, { force: true });
			mkdirSync(blockedPath);
			await vi.advanceTimersByTimeAsync(6_000);
			logger.error("boom 3");
			expect(sinkNotes()).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
