import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SessionTranscriptMissingError } from "../../../src/core/session-transcript-append.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function flushedSession() {
	const dir = mkdtempSync(join(tmpdir(), "senpi-8483-"));
	dirs.push(dir);
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	manager.appendMessage(fauxAssistantMessage("reply"));
	const path = manager.getSessionFile();
	if (!path) throw new Error("expected a session path");
	return { manager, path };
}

// senpi#8483: once a live transcript was removed under its writer, the next append recreated the path holding only
// the rows written after that point: no `session` header and none of the earlier conversation.
it("refuses an append whose transcript file is gone instead of recreating it without its header", async () => {
	const { manager, path } = flushedSession();
	await manager.transcriptCommitted();
	expect(readFileSync(path, "utf8").startsWith('{"type":"session"')).toBe(true);

	rmSync(path);

	expect(() => manager.appendCustomEntry("work-custody", { state: "held" })).toThrow(SessionTranscriptMissingError);
	expect(existsSync(path)).toBe(false);
	// Every later write is refused too: no later row may start a headerless file.
	expect(() => manager.appendMessage({ role: "user", content: "after", timestamp: 2 })).toThrow(
		SessionTranscriptMissingError,
	);
	expect(existsSync(path)).toBe(false);
});
