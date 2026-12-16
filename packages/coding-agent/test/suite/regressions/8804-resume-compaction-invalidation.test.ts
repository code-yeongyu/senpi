// senpi#8804 regression: a resumed session above the compaction threshold refused input with "Auto-compaction
// cancelled" / "Context remains above the compaction threshold because compaction did not complete", while a manual
// /compact of the same context succeeded. The required compaction was cancelled by an internal state change (here
// the active tool set changing as resume-time tools arrive), not by the person, and the cancel ended the prompt.
// Such a compaction must run again against the new state, as /compact does, and the prompt must go through.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const CONTEXT_WINDOW = 100_000;
const MAX_TOKENS = 4_000;

function summaryOwner(pi: ExtensionAPI): void {
	pi.on("session_before_compact", (event) => ({
		compaction: {
			summary: "owner summary",
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: event.preparation.tokensBefore,
		},
	}));
}

function seedOverBudgetTranscript(harness: Harness): void {
	const model = harness.getModel();
	const assistant = (timestamp: number) => ({
		...fauxAssistantMessage("restored answer", { timestamp }),
		api: model.api,
		provider: model.provider,
		model: model.id,
	});
	harness.sessionManager.appendMessage({ role: "user", content: "session brief", timestamp: 0 });
	// About 89K tokens in a 100K window: over the resume budget, still inside the window.
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "restored context ".repeat(21_000) }],
		timestamp: 1,
	});
	harness.sessionManager.appendMessage(assistant(2));
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "last request" }],
		timestamp: 3,
	});
	harness.sessionManager.appendMessage(assistant(4));
}

async function resume(harness: Harness) {
	const agentDir = join(harness.tempDir, "resume-agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 1 } }),
	);
	const settingsManager = SettingsManager.create(harness.tempDir, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd: harness.tempDir,
		agentDir,
		settingsManager,
		extensionFactories: [summaryOwner],
	});
	await resourceLoader.reload();
	return createAgentSession({
		cwd: harness.tempDir,
		agentDir,
		model: harness.getModel(),
		modelRuntime: getModelRuntime(harness.modelRegistry),
		sessionManager: harness.sessionManager,
		settingsManager,
		resourceLoader,
	});
}

describe("resume compaction cancelled by an internal invalidation (senpi#8804)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("runs the required compaction again after a tool-set change cancels it, and admits the prompt", async () => {
		const harness = await createHarness({
			models: [{ id: "resume", contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS }],
			persistSession: true,
		});
		harnesses.push(harness);
		seedOverBudgetTranscript(harness);
		const { session } = await resume(harness);
		await session.bindExtensions({});
		const ends: { aborted?: boolean; result?: unknown }[] = [];
		let invalidated = false;
		session.subscribe((event) => {
			if (event.type === "compaction_start" && !invalidated) {
				invalidated = true;
				// Resume-time tools arriving mid-compaction change the active tool set.
				session.setActiveToolsByName(session.getActiveToolNames().slice(1));
			}
			if (event.type === "compaction_end") ends.push({ aborted: event.aborted, result: event.result });
		});

		// The resumed session also asks for a title, so every provider request gets an answer.
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("first answer")]);
		await session.prompt("continue after resume");

		expect(invalidated).toBe(true);
		expect(ends.at(-1)?.result).toBeDefined();
		const turnRequest = harness.faux.getCallLog().at(-1);
		expect(JSON.stringify(turnRequest?.context.messages)).toContain("continue after resume");
		expect(getMessageText(session.messages.at(-1))).toBe("first answer");
		const branch = await session.sessionManager.getBranch();
		expect(branch.some((entry) => entry.type === "compaction")).toBe(true);
		session.dispose();
	}, 30_000);
});
