import { readFile, writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import promptUrlWidgetExtension from "../../../src/core/extensions/builtin/prompt-url-widget.ts";
import { activationMarkers } from "../../../src/core/extensions/builtin/tool-search/activation-history.ts";
import { persistedAssistantTexts } from "../../../src/core/extensions/builtin/ttsr/repetitive-turns-lane.ts";
import {
	loadEntriesFromFileAsync,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../../../src/core/session-manager.ts";
import { SessionPageReader } from "../../../src/core/session-page-reader.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { createHarness, createTestUiContext } from "../harness.ts";
import { cleanupPersonaHosts, GUEST_PERSONA, personaHost, personaScratch } from "./7979-persona-host-support.ts";

afterEach(cleanupPersonaHosts);

it("restores the last matching prompt URL across branches without fetching old messages", async () => {
	const scratch = await personaScratch();
	const writer = SessionManager.open(scratch.sessionPath, scratch.root, scratch.cwd);
	const root = writer.appendMessage(
		userMsg("You are given one or more GitHub PR URLs: https://github.com/org/repo/pull/1"),
	);
	const url = "https://github.com/org/repo/issues/2";
	const discarded = writer.appendMessage({
		...userMsg(""),
		content: [
			{ type: "text", text: "context" },
			{ type: "text", text: `Analyze GitHub issue(s): ${url}` },
		],
	});
	writer.branch(root);
	const kept = writer.appendMessage(userMsg("no link on this branch"));
	writer.appendCompaction("summary", kept, 100);
	writer.dispose();

	const manager = await SessionManager.openAsync(scratch.sessionPath, scratch.root);
	const exec = vi.fn(async () => ({ stdout: "", stderr: "", code: 1, killed: false }));
	const harness = await createHarness({
		cwd: scratch.cwd,
		sessionManager: manager,
		extensionFactories: [(pi) => promptUrlWidgetExtension({ ...pi, exec })],
	});
	const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
	try {
		await harness.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
		expect(exec).toHaveBeenCalledWith("gh", ["issue", "view", url, "--json", "title,author"]);
		expect(manager.getSessionName()).toBe(`Issue: ${url}`);
		expect(reads.mock.calls.flatMap(([lines]) => lines.map((line) => line.id))).not.toContain(discarded);
	} finally {
		reads.mockRestore();
		harness.cleanup();
		await harness.session.whenToolChildClosed();
	}
});

it("restores literal and escaped tool promotions from a compacted prefix without paging it back", async () => {
	const scratch = await personaScratch();
	const writer = SessionManager.open(scratch.sessionPath, scratch.root, scratch.cwd);
	writer.appendMessage(userMsg("[tool_search:activated] first"));
	writer.appendCustomEntry("nested", { lines: ["[tool_search:activated] second"] });
	const kept = writer.appendMessage(userMsg("kept"));
	writer.appendCompaction("summary", kept, 100);
	writer.dispose();
	const file = await readFile(scratch.sessionPath, "utf8");
	await writeFile(
		scratch.sessionPath,
		file.replace("[tool_search:activated] second", "\\u005btool_search:activated] second"),
	);

	const manager = await SessionManager.openAsync(scratch.sessionPath, scratch.root);
	const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
	try {
		const promotions = await manager.reduceHistory(activationMarkers);
		expect([...promotions.keys()]).toEqual(["legacy:first", "legacy:second"]);
		expect(reads.mock.calls).toHaveLength(0);
	} finally {
		reads.mockRestore();
		manager.dispose();
	}
});

it("refuses a malformed first persona even when a later record is valid", async () => {
	const scratch = await personaScratch();
	const writer = SessionManager.open(scratch.sessionPath, scratch.root, scratch.cwd);
	writer.appendMessage(userMsg("old question"));
	writer.appendCustomEntry("session-persona", { persona: { tools: "all" }, cwd: scratch.cwd });
	writer.appendCustomEntry("session-persona", { persona: GUEST_PERSONA, cwd: scratch.cwd });
	const kept = writer.appendMessage(userMsg("kept"));
	writer.appendCompaction("summary", kept, 100);
	writer.dispose();

	const host = await personaHost(scratch);
	const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
	try {
		const result = await host.send({ type: "open_session", sessionPath: scratch.sessionPath });
		expect(result.success).toBe(false);
		expect(result.errorData).toMatchObject({ reason: "persona_record_invalid" });
		expect(host.registry.list()).toEqual([]);
		expect(reads.mock.calls).toHaveLength(0);
	} finally {
		reads.mockRestore();
	}
});

// The base load sees the prefix once. Even a second, coalesced read of its discarded bodies is a regression.
it("opens a compacted RPC session under its original persona without rereading the prefix", async () => {
	const scratch = await personaScratch();
	const writer = SessionManager.open(scratch.sessionPath, scratch.root, scratch.cwd);
	const discarded = writer.appendMessage(userMsg("old question"));
	writer.appendCustomEntry("session-persona", { persona: GUEST_PERSONA, cwd: scratch.cwd });
	writer.appendMessage(assistantMsg("old answer"));
	writer.appendCustomEntry("session-persona", { persona: { tools: ["send_message"] }, cwd: scratch.cwd });
	const kept = writer.appendMessage(userMsg("kept"));
	writer.appendCompaction("summary", kept, 100);
	writer.dispose();

	const host = await personaHost(scratch);
	let reloads = 0;
	const restore = setSessionEntryLoaderForTesting((...args) => {
		reloads++;
		return loadEntriesFromFileAsync(...args);
	});
	const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
	try {
		const id = await host.open({ sessionPath: scratch.sessionPath, cwd: scratch.cwd });
		expect(host.activeTools(id)).toEqual(["reply_to_message"]);
		const prefixReads = reads.mock.calls.filter(([lines]) => lines.some((line) => line.id === discarded));
		expect({ reloads, prefixReads: prefixReads.length }).toEqual({ reloads: 0, prefixReads: 0 });
	} finally {
		reads.mockRestore();
		restore();
	}
});

it("restores only the last eight completed text replies on demand, without loading their neighbors", async () => {
	const scratch = await personaScratch();
	const writer = SessionManager.open(scratch.sessionPath, scratch.root, scratch.cwd);
	writer.appendMessage(assistantMsg("before tool"));
	writer.appendMessage(fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }));
	const replies = Array.from({ length: 9 }, (_, i) => writer.appendMessage(assistantMsg(`reply ${i}`)));
	writer.appendMessage({ ...assistantMsg("failed"), stopReason: "error" });
	writer.appendMessage(fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "aborted" }));
	writer.appendMessage(assistantMsg(""));
	const kept = writer.appendMessage(userMsg("kept"));
	writer.appendCompaction("summary", kept, 100);
	writer.dispose();

	const manager = await SessionManager.openAsync(scratch.sessionPath, scratch.root);
	const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
	try {
		manager.dropMaterializedCaches();
		expect(manager.peekHistory(persistedAssistantTexts)).toBeUndefined();
		const aborted = AbortSignal.abort(new Error("cancel text restore"));
		await expect(manager.reduceHistory(persistedAssistantTexts, { signal: aborted })).rejects.toBe(aborted.reason);
		expect(reads.mock.calls).toHaveLength(0);
		const texts = await manager.reduceHistory(persistedAssistantTexts);
		expect(texts).toEqual(Array.from({ length: 8 }, (_, i) => `reply ${i + 1}`));
		expect(reads.mock.calls.flatMap(([lines]) => lines.map((line) => line.id))).toEqual(replies.slice(1));
		reads.mockClear();
		manager.appendMessage(fauxAssistantMessage([fauxToolCall("echo", {})], { stopReason: "toolUse" }));
		manager.appendMessage(assistantMsg("only after the tool"));
		expect(await manager.reduceHistory(persistedAssistantTexts)).toEqual(["only after the tool"]);
		expect(reads.mock.calls).toHaveLength(0);
		manager.reloadFromDisk();
		expect(await manager.reduceHistory(persistedAssistantTexts)).toEqual(["only after the tool"]);
		expect(reads.mock.calls).toHaveLength(1);
	} finally {
		reads.mockRestore();
		manager.dispose();
	}
});
