// senpi#10102. Exercise the provider, transcript and both summary inputs on the same path.
import { readFile, writeFile } from "node:fs/promises";
import { fauxAssistantMessage as reply, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { prepareBranchEntries } from "../../../src/core/compaction/branch-summarization.ts";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../../../src/core/compaction/index.ts";
import askUserExtension from "../../../src/core/extensions/builtin/ask-user/index.ts";
import {
	applySpeculativeCompaction,
	createSpeculativeCompactionSnapshot,
	runExtensionCompaction,
	type SpeculativeCompactionContext,
} from "../../../src/core/extensions/builtin/compaction/speculative.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { serializeSessionBranch } from "../../../src/core/session-export.ts";
import { type FileEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "../harness.ts";
import { ANSWER, askCall, assistantCalls, TYPED } from "../helpers/ask-user-words-fixture.ts";
import { nextSessionEvent } from "../lifecycle-test-harness.ts";

const refusal = reply("", { stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Provider policy" });
// This looks like a machine ID and can legitimately reach the model in the first reference.
const declinedId = "712348012970163219";
const sources = [
	"late",
	"legacy",
	"one-at-a-time",
	"all",
	"monitor",
	"engine",
	"peer",
	"kept",
	"resume",
	"ask",
	"result",
	"prompt",
	"large",
	"shell",
	"steer",
];
const moves = ["reopen", "fork", "tree", "switch", "compact"];
const seeds = Number(process.env.SENPI_REFUSAL_SEEDS ?? 40);

it.each(Array.from({ length: seeds }, (_, i) => i))("refusal rules on session path %i", async (seed) => {
	const variant = Math.floor(seed / sources.length) % 3;
	const copy = ["arguments", "text", "thinking"][variant];
	let state = Math.imul(seed + 1, 7919);
	const pick = (items: string[]) => items[((state = Math.imul(state, 1664525) + 1013904223) >>> 8) % items.length];
	const trace: string[] = [];
	const harnesses: Harness[] = [];
	const answered = new Set<string>();
	const retired = new Set<string>();
	const calls: { text: string; outcome: string }[] = [];
	let h!: Harness;
	let action = "";
	let result = "";
	let mark = "";
	let queue = "";
	let late = "";
	let notices = "";

	async function open(file?: string, contextWindow = 128000) {
		h = await createHarness({
			persistSession: true,
			...(file && { sessionManager: SessionManager.open(file), restoreSessionContext: true }),
			models: [
				{ id: "faux-1", contextWindow, maxTokens: 2048 },
				{ id: "faux-2", contextWindow, maxTokens: 2048 },
			],
			extensionFactories: [{ factory: askUserExtension }],
			settings: {
				askUser: { enabled: true },
				compaction: { keepRecentTokens: 128, reserveTokens: 1024 },
				retry: {
					policyRefusalRecovery: true,
					enabled: true,
					maxRetries: 0,
					baseDelayMs: 0,
					fallbackChains: { "faux/faux-1": ["other/faux-2"] },
				},
			},
			tools: [
				{
					name: "look",
					label: "Look",
					description: "Look",
					parameters: Type.Object({ path: Type.Optional(Type.String()) }),
					execute: async () => ({
						content: [{ type: "text", text: result }],
						details: {},
						terminate: result === "finished",
						...(result.startsWith("DECLINE-") && { addedToolNames: [result] }),
					}),
				},
			],
		});
		harnesses.push(h);
		registerFallbackModels(h, "other", ["faux-2"]);
		await h.session.bindExtensions({ uiContext: createTestUiContext({ question: async () => ANSWER }), mode: "tui" });
		h.session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === "policy-refusal" &&
				event.message.display
			)
				notices += getMessageText(event.message);
		});
		type Step = Parameters<Harness["setResponses"]>[0][number];
		h.setResponses(
			Array.from({ length: 48 }, (): Step => async (ctx) => {
				const text = JSON.stringify(ctx.messages);
				const call = { text, outcome: "answer" };
				calls.push(call);
				if (queue) {
					const mode = queue;
					queue = "";
					if (mode === "steer") await h.session.steer(mark);
					else {
						h.session.setFollowUpMode(mode === "all" ? "all" : "one-at-a-time");
						await h.session.followUp(mark);
						await h.session.followUp("companion");
					}
				}
				// A provider can accept the prompt for a tool step and decline it once the result arrives.
				if (
					/DECLINE-/.test(text) ||
					text.includes(declinedId) ||
					text.includes(TYPED) ||
					(late && text.includes(late) && action !== "tool")
				) {
					call.outcome = "declined";
					return refusal;
				}
				const next = action;
				action = "";
				if (next) call.outcome = next;
				if (next === "timeout") return reply("", { stopReason: "aborted", errorMessage: "Request timed out." });
				if (next === "outage") return reply("", { stopReason: "error", errorMessage: "overloaded_error" });
				if (next === "ask") return assistantCalls(askCall(true));
				if (next === "tool" && late) {
					const path = getMessageText(ctx.messages.findLast((m) => m.role === "user"));
					return reply(
						[
							{
								type: "thinking",
								thinking: copy === "thinking" ? path : "private reasoning",
								thinkingSignature: "signed-reasoning",
							},
							{ type: "text", text: copy === "text" ? path : "private assistant text" },
							{
								...fauxToolCall("look", copy === "arguments" ? { path } : {}, { id: "copied" }),
								thoughtSignature: "signed-call",
							},
							fauxToolCall("look", {}, { id: "second" }),
							{
								type: "providerNative",
								subtype: "server_tool_use",
								raw: { type: "server_tool_use", id: "server1", name: "web_search", input: { query: path } },
							},
						],
						{ stopReason: "toolUse" },
					);
				}
				if (next === "tool") return assistantCalls(fauxToolCall("look", {}));
				return reply("answered");
			}),
		);
	}

	async function step(name: string, run: () => Promise<unknown>) {
		trace.push(name);
		const start = calls.length;
		await run();
		await h.session.waitForIdle();
		const sent = calls.slice(start);
		const branch = await h.sessionManager.getFullBranch();
		const pending = new Set<string>();
		for (const entry of branch) {
			if (entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user"))
				pending.add(entry.id);
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop") {
				for (const id of pending) answered.add(id);
				pending.clear();
			}
			if (entry.type !== "context_edit") continue;
			pending.delete(entry.targetId);
			const target = branch.find((item) => item.id === entry.targetId);
			if (target?.type !== "custom_message" && (target?.type !== "message" || target.message.role === "assistant"))
				continue;
			expect(notices).toContain(entry.targetId);
			expect(answered.has(entry.targetId), entry.targetId).toBe(false);
		}
		let declined = 0;
		for (const call of sent) {
			expect(call.text).not.toContain("private shell output");
			for (const word of retired) expect(call.text).not.toContain(word);
			// A third request before an answer would have escaped the automatic limit.
			expect(declined).toBeLessThan(2);
			if (call.outcome === "answer") declined = 0;
			if (call.outcome !== "declined") continue;
			declined++;
			// Only a mark accepted at a tool step can still be present on the second request.
			if (mark && call.text.includes(mark) && (mark !== late || declined === 2)) retired.add(mark);
		}
		if (name === "terminate") for (const id of pending) answered.add(id);
		const prep = prepareCompaction(
			await h.sessionManager.getBranch(),
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			true,
		);
		if (name === "compact" && sent.length) {
			for (const call of sent) expect(call.text).not.toContain("Delivery withheld under the provider's policy");
		}
		const views = [
			(await h.sessionManager.buildSessionContext()).messages,
			prepareBranchEntries(branch).messages,
			...(prep ? [prep.messagesToSummarize, prep.turnPrefixMessages] : []),
		];
		for (const view of views) {
			const text = JSON.stringify(convertToLlm(view));
			for (const word of retired) expect(text).not.toContain(word);
		}
		return sent;
	}

	try {
		await open();
		const source = sources[seed % sources.length];
		const move = source === "large" ? "reopen" : pick(moves);
		const rejectReference =
			source === "peer" && move !== "compact" && move !== "tree" && (seed % 2 === 1 || move === "reopen");
		const failure = pick(["timeout", "outage", "terminate", "tool"]);
		result = failure === "terminate" ? "finished" : "ok";
		action = failure === "terminate" ? "tool" : failure;
		await step(failure, () => h.session.prompt("prior " + (move === "compact" ? "x".repeat(18000) : seed)));
		if (failure === "outage") expect(h.faux.getCallLog().some((call) => call.modelId === "faux-2")).toBe(true);
		if (source === "large") {
			for (let i = 0; i < 3; i++) await step("long turn " + i, () => h.session.prompt("x".repeat(8000)));
		}
		for (let i = 0, n = Number(pick(["0", "1", "2"])); i < n; i++) {
			const operation = pick(["tool", "terminate", "prompt"]);
			result = operation === "terminate" ? "finished" : "ok";
			action = operation === "prompt" ? "" : "tool";
			await step(operation, () => h.session.prompt("accepted " + i));
		}
		if (source === "legacy") {
			mark = "DECLINE-before-" + seed;
			await step("earlier refusal", () => h.session.prompt(mark));
			result = "finished";
			action = "tool";
			await step("terminate", () => h.session.prompt("finished before recovery"));
			await step("old file", async () => {
				const file = h.sessionManager.getSessionFile();
				if (!file) throw new Error("Missing file");
				h.session.dispose();
				const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
				const entries = lines.map((line) => JSON.parse(line) as FileEntry);
				expect(entries.some((entry) => entry.type === "message" && entry.toolOutcome === "terminated")).toBe(true);
				const old = entries.map((entry) => {
					if (entry.type === "message") delete entry.toolOutcome;
					return JSON.stringify(entry);
				});
				await writeFile(file, old.join("\n") + "\n");
				await open(file);
			});
		}
		const anchor = h.sessionManager.getLeafId();
		mark = source === "ask" ? TYPED : source === "late" ? "LATE-" + seed : "DECLINE-" + seed;
		if (source === "shell") {
			await step("! and !!", async () => {
				const status = { exitCode: 0, cancelled: false, truncated: false };
				h.session.recordBashResult("first", { ...status, output: mark });
				h.session.recordBashResult(
					"second",
					{ ...status, output: "private shell output" },
					{ excludeFromContext: true },
				);
			});
		}
		if (["monitor", "engine", "peer", "kept", "resume", "large"].includes(source)) {
			await step("Stop", () => h.session.stop());
			await step(source, async () => {
				if (source === "kept" || source === "resume") {
					h.session.holdInput({ inputId: "first-held", revision: 1, text: mark });
					if (source === "kept") return;
					h.session.holdInput({ inputId: "second-held", revision: 1, text: "second private note" });
				}
				const held = nextSessionEvent(
					h,
					(e) => e.type === "session_notice" && e.disposition === "notice_persisted",
				);
				if (source === "peer" || source === "resume")
					h.session.externalAdmission.admit({
						delivery_id: source === "peer" && !rejectReference ? (seed % 2 ? "st_" : "") + mark : "123456",
						sender: {
							kind: "agent",
							session_id: source === "resume" ? mark : rejectReference ? declinedId : "67890",
						},
						deliverAs: "followUp",
						text: source === "resume" ? "private peer payload" : mark,
					});
				else if (source === "monitor")
					await h.session.sendCustomMessage(
						{
							customType: "senpi-monitor:" + mark,
							details: {
								source: mark,
								monitors: [
									{ id: mark, description: mark },
									{ id: "st_" + mark },
									{ id: "st_" + mark + " title" },
									{ id: "st_" + mark + "x".repeat(80) },
								],
							},
							content: mark,
							display: true,
						},
						{ triggerTurn: true },
					);
				else h.session.noteAutomaticInput(mark + (source === "large" ? "y".repeat(24000) : ""));
				await held;
				if (source === "resume" || source === "peer") {
					const second = nextSessionEvent(
						h,
						(e) => e.type === "session_notice" && e.disposition === "notice_persisted",
					);
					h.session.externalAdmission.admit({
						delivery_id: "456789",
						sender: { kind: "agent", session_id: "987654" },
						deliverAs: "followUp",
						text: "second private delivery",
					});
					await second;
				}
			});
		}
		if (source === "late") {
			await step("finished answer", () => h.session.prompt("finish earlier work"));
			late = mark;
		}
		if (source === "ask") action = "ask";
		if (source === "result" || source === "late") {
			result = source === "result" ? mark : "ok";
			action = "tool";
		}
		if (["steer", "one-at-a-time", "all"].includes(source)) queue = source;
		const wake = ["monitor", "child", "Resume"][variant];
		const sent = await step(
			source === "legacy" ? "wake by " + wake : source === "late" ? "copy into " + copy : source,
			async () => {
				if (source === "legacy") {
					if (wake === "Resume") {
						await h.session.stop();
						h.session.holdInput({ inputId: "resume-old", revision: 1, text: mark });
						return h.session.resumeSession();
					}
					return h.session.sendCustomMessage(
						{
							customType: wake === "monitor" ? "senpi-monitor:notification" : "senpi-task.completion",
							details: wake === "monitor" ? { monitors: [{ id: "sh_1" }] } : [{ task_id: "st_deadbeef" }],
							display: false,
							content: mark,
						},
						{ triggerTurn: true },
					);
				}
				return source === "resume"
					? h.session.resumeSession()
					: h.session.prompt(source === "prompt" || source === "late" ? mark : "go");
			},
		);
		expect(sent.filter((c) => c.outcome === "declined")).toHaveLength(source === "late" ? 2 : 1);
		if (source === "shell") {
			const branch = await h.sessionManager.getBranch();
			for (const entry of branch) {
				if (entry.type !== "message" || entry.message.role !== "bashExecution") continue;
				if (entry.message.excludeFromContext)
					expect(branch.some((e) => e.type === "context_edit" && e.targetId === entry.id)).toBe(false);
				else expect(notices).toContain("shell output (entry " + entry.id + ")");
			}
		}
		if (source === "legacy") {
			expect(getMessageText(h.session.messages.findLast((m) => m.role === "toolResult"))).toBe("finished");
			expect(h.session.blockedByHistory).toBeUndefined();
		}
		if (source === "late") {
			for (const request of sent.slice(1)) {
				expect(request.text).toContain("web_search");
				expect(request.text).toContain("signed-reasoning");
				expect(request.text).toContain('"' + (copy === "arguments" ? "path" : copy) + '":"' + mark);
			}
			// Rebuilt from the file, the list holds failed attempts of earlier turns again: find the turn, don't count.
			const finished = h.session.messages.findLastIndex((m) => getMessageText(m) === "finish earlier work") + 2;
			expect(getMessageText(h.session.messages[finished - 1])).toBe("answered");
			expect(h.session.messages.slice(finished).map(getMessageText)).toEqual([
				"2 tool calls of this turn ran: look. Check before repeating them.",
			]);
			expect(JSON.stringify(h.session.messages.slice(finished))).not.toMatch(/private|signed|web_search|copied/);
		}
		if (source === "late") {
			mark = "DECLINE-third-" + seed;
			await step("third refusal", () => h.session.prompt(mark));
			expect(h.session.messages.map(getMessageText).filter((t) => t.includes("Check before repeating"))).toEqual([
				"2 tool calls of this turn ran: look. Check before repeating them.",
			]);
		}
		if (source === "one-at-a-time")
			expect(sent.at(-1)).toMatchObject({ outcome: "answer", text: expect.stringContaining("companion") });
		if (source === "all")
			expect(sent.at(-1)).toMatchObject({ outcome: "declined", text: expect.stringContaining("companion") });
		let referenceId: string | undefined;
		if (["peer", "monitor", "resume", "engine"].includes(source)) {
			const entry = (await h.sessionManager.getBranch()).findLast(
				(e) => e.type === "custom_message" && getMessageText(e).includes(mark),
			);
			if (!entry) throw new Error("Missing delivery entry");
			referenceId = entry.id;
			const line = h.session.messages
				.map(getMessageText)
				.find((text) => text.includes(rejectReference ? declinedId : entry.id));
			expect(line).toBeDefined();
			if (source === "peer") {
				expect(notices).toContain("456789");
				expect(notices).toContain("987654");
			}
			if (source === "engine")
				expect(line).toContain("An automatic message (entry " + entry.id + ") was removed. Ask the user about it.");
			if (source === "resume") {
				for (const id of ["first-held", "second-held", "123456", "456789", "987654"]) expect(notices).toContain(id);
				expect(line).toContain("123456");
				expect(line).toContain("456789");
				expect(line).not.toContain("second private");
				expect(line).not.toContain("first-held");
				expect(line).not.toContain("private peer payload");
			}
			expect(notices).not.toContain(mark);
		}
		// Selecting the release prompt in /tree discards its edits. The new path still has the held notice.
		const rewind = move === "tree" && ["engine", "monitor", "kept"].includes(source);
		await step(move, async () => {
			if (move === "compact") return h.session.compact();
			if (move === "switch") {
				const model = h.getModel("faux-2");
				if (!model) throw new Error("Missing second model");
				return h.session.setModel(model);
			}
			if (!anchor) throw new Error("Missing prior turn");
			if (rewind) {
				const go = (await h.sessionManager.getBranch()).findLast(
					(e) => e.type === "message" && e.message.role === "user" && getMessageText(e.message) === "go",
				);
				if (!go) throw new Error("Missing release prompt");
				retired.delete(mark);
				return h.session.navigateTree(go.id, { summarize: false });
			}
			if (move === "tree") return h.session.navigateTree(anchor, { summarize: false });
			const leaf = h.sessionManager.getLeafId();
			if (!leaf) throw new Error("Missing leaf");
			const file =
				move === "fork" ? await h.sessionManager.createBranchedSession(leaf) : h.sessionManager.getSessionFile();
			if (!file) throw new Error("Missing file");
			h.session.dispose();
			await open(file, source === "large" ? 16000 : undefined);
		});
		if (rewind) {
			const replacement = await step("replacement", () => h.session.prompt("replacement"));
			expect(replacement.map((call) => call.outcome)).toEqual(["declined"]);
		}
		if (move !== "tree" && source !== "late" && sent.at(-1)?.outcome === "declined") {
			// For peers the reference alone causes this refusal. The person sent a clean prompt.
			const before = notices.length;
			mark = rejectReference ? declinedId : "DECLINE-again-" + seed;
			const next = await step("second refusal", () => h.session.prompt(rejectReference ? "check status" : mark));
			expect(next.filter((call) => call.outcome === "declined")).toHaveLength(1);
			expect(h.session.blockedByHistory).toBeDefined();
			if (referenceId && move !== "compact") {
				expect(notices.slice(before)).toContain(referenceId);
				expect(notices.slice(before)).toMatch(/delivery reference/i);
				expect(notices.slice(before)).not.toContain(declinedId);
			}
		}
		for (const prompt of ["fresh", "last"]) {
			const requests = await step(prompt, () => h.session.prompt(prompt));
			expect(requests.slice(0, 2).some((c) => c.outcome === "answer" && c.text.includes(prompt))).toBe(true);
			if (referenceId && move !== "tree" && move !== "compact") {
				expect(requests.at(-1)?.text).not.toContain(referenceId);
				expect(requests.at(-1)?.text).not.toContain("private peer payload");
			}
			expect(h.session.blockedByHistory).toBeUndefined();
			expect(h.session.getQueuedInputs()).toHaveLength(0);
		}
	} catch (error) {
		throw new Error("Seed " + seed + " " + trace.join(" -> ") + " [" + calls.map((c) => c.outcome).join(", ") + "]", {
			cause: error,
		});
	} finally {
		while (harnesses.length) harnesses.pop()?.cleanup();
	}
});

it("rebuilds a checkpoint from the one before it and the newest exchanges", async () => {
	const h = await createHarness({
		persistSession: true,
		settings: { retry: { policyRefusalRecovery: true, enabled: false }, compaction: { keepRecentTokens: 1 } },
		tools: [
			{
				name: "look",
				label: "Look",
				description: "Look",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "seen" }], details: {} }),
			},
		],
		extensionFactories: [
			(pi) => {
				pi.on("turn_end", (event) =>
					event.toolResults.length
						? {
								entries: [
									{ type: "compaction", summary: "copied FLAG", firstKeptEntryId: event.messageEntryId },
								],
							}
						: undefined,
				);
			},
		],
	});
	try {
		h.setResponses([reply("done"), ...Array.from({ length: 3 }, () => reply("the goal and its decisions"))]);
		await h.session.prompt("start " + "w".repeat(9000));
		await h.session.compact();
		h.setResponses(Array.from({ length: 3 }, () => reply("finished")));
		for (const [name, size] of [
			["first", 9000],
			["second", 7000],
			["third", 40_000],
		] as const)
			await h.session.prompt(name + " exchange " + "x".repeat(size) + " end of " + name);
		h.setResponses([assistantCalls(fauxToolCall("look", {})), refusal, refusal]);
		await h.session.prompt("FLAG");
		await h.session.waitForIdle();
		const text = JSON.stringify(convertToLlm((await h.sessionManager.buildSessionContext()).messages));
		expect(text).toContain("the goal and its decisions");
		expect(text).toMatch(/second exchange.*end of second.*third exchange.*shortened, see \/tree.*end of third/);
		expect(text).toMatch(/[12] earlier exchanges? left out, see \/tree/);
		expect(text).not.toMatch(/first exchange|FLAG/);
	} finally {
		h.cleanup();
	}
});

// senpi#10102. File lists are written after the summary model has returned.
it.each([
	"split turn",
	"answered continuation",
	"timeout",
	"outage",
	"tree",
	"failed",
	"cancelled",
	"background",
	"slow background",
	"answered during preview",
	"disk full",
	"stop at commit",
	"checkpoint only",
	"copied checkpoint",
	"split before refusal",
])("compacts only surviving reads after a refusal (%s)", async (route) => {
	const h = await createHarness({
		persistSession: route !== "split before refusal",
		settings: { retry: { policyRefusalRecovery: true, enabled: false }, compaction: { keepRecentTokens: 128 } },
		tools: [
			{
				name: "read",
				label: "Read",
				description: "Read",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => ({ content: [{ type: "text", text: "x".repeat(5000) }], details: {} }),
			},
		],
		extensionFactories: [
			(pi) => {
				if (route === "cancelled") pi.on("session_before_compact", () => ({ cancel: true }));
				if (route === "split before refusal" || route === "copied checkpoint")
					pi.on("turn_end", (event) => {
						if (event.toolResults[0]?.toolName === "relay")
							return {
								entries: [
									{
										type: "compaction",
										summary: route === "copied checkpoint" ? "copied FLAG-direct.txt" : "work in progress",
										firstKeptEntryId: event.messageEntryId,
									},
								],
							};
					});
				pi.registerTool({
					name: "relay",
					label: "Relay",
					description: "Read a fixed file",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _update, ctx) => {
						const nested = await ctx.executeTool("read", { path: "FLAG-nested.txt" });
						return { content: nested.result.content, details: {} };
					},
				});
			},
		],
	});
	try {
		await h.session.bindExtensions({ uiContext: createTestUiContext(), mode: "tui" });
		const read = (path: string) => assistantCalls(fauxToolCall("read", { path }));
		h.setResponses([read("keep.txt"), reply("done"), reply("finished")]);
		await h.session.prompt("finished read");
		const anchor = h.sessionManager.getLeafId();
		if (!anchor) throw new Error("no finished read");
		await h.session.prompt("old context " + "y".repeat(6000));
		const relay = assistantCalls(fauxToolCall("relay", {}));
		const context: SpeculativeCompactionContext = {
			cwd: h.tempDir,
			model: h.getModel(),
			modelRegistry: h.modelRegistry,
			sessionManager: h.sessionManager,
			getContextUsage: () => h.session.getContextUsage(),
			getMessageRevision: () => h.session.getMessageRevision(),
			getCompactionSettings: () => ({ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 128 }),
			applyCompaction: (result, options) => h.session.applyCompaction(result, options),
		};
		const finish = Promise.withResolvers<void>();
		let warm: ReturnType<typeof applySpeculativeCompaction> | undefined;
		if (route === "answered continuation") {
			h.setResponses([relay, refusal, reply("answered"), reply("later")]);
			await h.session.prompt("run the relay");
			await h.session.prompt("later " + "z".repeat(6000));
		} else {
			const failure = [
				"timeout",
				"outage",
				"answered during preview",
				"disk full",
				"stop at commit",
				"checkpoint only",
			].includes(route);
			if (!failure && !["slow background", "split before refusal", "copied checkpoint"].includes(route)) {
				h.setResponses([refusal]);
				await h.session.prompt("earlier refusal");
			}
			h.setResponses([
				read("FLAG-direct.txt"),
				relay,
				read("FLAG-last.txt"),
				async () => {
					if (route === "slow background") {
						const snapshot = await createSpeculativeCompactionSnapshot(context, { generation: 1 });
						if (!snapshot) throw new Error("no background summary");
						const prep = snapshot.preparation;
						const text = JSON.stringify([prep.messagesToSummarize, prep.turnPrefixMessages]);
						expect(text).toContain("FLAG-direct.txt");
						warm = applySpeculativeCompaction(
							context,
							snapshot,
							() => 1,
							async () => {
								await finish.promise;
								return {
									summary: text,
									firstKeptEntryId: prep.firstKeptEntryId,
									tokensBefore: prep.tokensBefore,
								};
							},
						);
					}
					return refusal;
				},
				failure
					? reply("", {
							stopReason: route === "timeout" ? "aborted" : "error",
							errorMessage: route === "timeout" ? "Request timed out." : "overloaded_error",
						})
					: refusal,
			]);
			await h.session.prompt("unfinished FLAG request");
		}
		await h.session.waitForIdle();
		if (route === "slow background") {
			finish.resolve();
			expect(await warm).toEqual({ applied: false, reason: "stale" });
			return;
		}
		const warning = "3 tool calls of this turn ran: read, relay. Check before repeating them.";
		if (route === "copied checkpoint") {
			const history = await h.sessionManager.getFullBranch();
			expect(history.some((e) => e.type === "compaction" && e.summary.includes("FLAG"))).toBe(true);
			expect(JSON.stringify(prepareBranchEntries(history).messages)).not.toContain("FLAG");
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("no session");
			h.session.dispose();
			const reopened = SessionManager.open(file);
			try {
				const text = JSON.stringify(convertToLlm((await reopened.buildSessionContext()).messages));
				expect(text).not.toContain("FLAG");
				expect(text).toContain(warning);
				expect(text).toContain("old context");
			} finally {
				reopened.dispose();
			}
			return;
		}
		if (route === "answered during preview") {
			h.session.recordBashResult("after", {
				exitCode: 0,
				cancelled: false,
				truncated: false,
				output: "z".repeat(6000),
			});
			const snapshot = await createSpeculativeCompactionSnapshot(context, { generation: 3 });
			if (!snapshot) throw new Error("no preview");
			const prep = snapshot.preparation;
			const summary = JSON.stringify([prep.messagesToSummarize, prep.turnPrefixMessages]);
			expect(summary).not.toContain("FLAG");
			const pending = applySpeculativeCompaction(
				context,
				snapshot,
				() => 3,
				async () => {
					await finish.promise;
					return { summary, firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore };
				},
			);
			h.setResponses([reply("finished task")]);
			await h.session.prompt("continue");
			finish.resolve();
			expect(await pending).toEqual({ applied: false, reason: "stale" });
			expect(JSON.stringify(h.session.messages)).toContain("FLAG-direct.txt");
			expect(h.session.messages.map(getMessageText)).toContain("x".repeat(5000));
			return;
		}
		const raw = await h.sessionManager.getBranch();
		expect(
			raw.some(
				(e) =>
					e.type === "message" &&
					e.message.role === "toolResult" &&
					e.message.nestedCalls?.calls.some((c) => c.arguments?.path === "FLAG-nested.txt"),
			),
		).toBe(true);
		if (route === "split turn") {
			expect(h.session.messages.map(getMessageText)).toContain("unfinished FLAG request");
		}
		const summaries: string[] = [];
		type Step = Parameters<Harness["setResponses"]>[0][number];
		h.setResponses(
			Array.from({ length: 6 }, (): Step => (ctx) => {
				summaries.push(JSON.stringify(ctx.messages));
				return route === "failed"
					? reply("", { stopReason: "error", errorMessage: "invalid request" })
					: reply("plain summary");
			}),
		);
		if (route === "failed" || route === "cancelled") {
			const changes = (entries: FileEntry[]) =>
				entries.filter((e) => e.type === "context_edit" || e.type === "compaction" || e.type === "custom_message");
			await expect(h.session.compact()).rejects.toThrow();
			if (route === "failed") expect(summaries.length).toBeGreaterThan(0);
			expect(summaries.join(" ")).not.toContain("FLAG");
			expect(changes(await h.sessionManager.getBranch())).toEqual(changes(raw));
			expect(h.session.messages.map(getMessageText)).toContain("unfinished FLAG request");
			return;
		}
		if (route === "background") {
			const snapshot = await createSpeculativeCompactionSnapshot(context, { generation: 2 });
			if (!snapshot) throw new Error("no summary after refusal");
			await runExtensionCompaction(context, snapshot);
			expect(summaries.length).toBeGreaterThan(0);
			expect(summaries.join(" ")).not.toContain("FLAG");
			expect([...snapshot.preparation.fileOps.read]).toEqual(["keep.txt"]);
			return;
		}
		if (route === "tree" || route === "split before refusal") {
			if (route === "split before refusal") expect(h.session.messages.map(getMessageText)).toContain(warning);
			await h.session.navigateTree(anchor, { summarize: true });
			expect(summaries.length).toBeGreaterThan(0);
			expect(summaries.join(" ")).toContain(warning);
			expect(summaries.join(" ")).not.toContain("FLAG");
			expect(JSON.stringify(h.session.messages)).not.toContain("FLAG");
			return;
		}
		if (route === "disk full") {
			vi.spyOn(h.sessionManager, "appendContextEdit").mockImplementation(() => {
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			});
		}
		let interrupted = false;
		if (route === "stop at commit")
			h.session.subscribe((event) => {
				if (
					!interrupted &&
					((event.type === "entry_appended" && event.entry.type === "context_edit") ||
						(event.type === "message_start" &&
							event.message.role === "custom" &&
							event.message.customType === "policy-refusal"))
				) {
					interrupted = true;
					h.session.abortCompaction();
				}
			});
		const compacted = await h.session.compact();
		if (route === "stop at commit") expect(interrupted).toBe(true);
		if (["disk full", "stop at commit", "checkpoint only"].includes(route)) {
			// Reopen the exported path ending exactly at the checkpoint, with no later writes.
			const lines = (await serializeSessionBranch(h.sessionManager)).trimEnd().split("\n");
			const last = lines.findLastIndex((line) => JSON.parse(line).type === "compaction");
			expect(last).toBeGreaterThan(0);
			const file = h.tempDir + "/checkpoint.jsonl";
			await writeFile(file, lines.slice(0, last + 1).join("\n") + "\n");
			const reopened = SessionManager.open(file);
			try {
				const text = JSON.stringify(convertToLlm((await reopened.buildSessionContext()).messages));
				expect(text).not.toContain("FLAG");
				expect(text).toContain(warning);
				expect(JSON.stringify(prepareBranchEntries(await reopened.getFullBranch()).messages)).not.toContain("FLAG");
			} finally {
				reopened.dispose();
			}
		}
		expect(summaries.length).toBeGreaterThan(0);
		expect(summaries.join(" ")).not.toContain("FLAG");
		expect(compacted.details).toMatchObject({ readFiles: ["keep.txt"] });
		expect(compacted.summary).not.toContain("FLAG");
		if (route === "split turn")
			expect(h.session.messages.map(getMessageText).join(" ") + summaries.join(" ")).toContain(
				"3 tool calls of this turn ran: read, relay. Check before repeating them.",
			);
		h.setResponses([(ctx) => (JSON.stringify(ctx.messages).includes("FLAG") ? refusal : reply("clean"))]);
		await h.session.prompt("fresh");
		expect(getMessageText(h.session.messages.at(-1))).toBe("clean");
	} finally {
		h.cleanup();
	}
});

// senpi#10102. The loop returns a synthetic result for a clipped call and keeps going.
it("does not say that a clipped call ran when it reuses the id of one that did", async () => {
	const ran: string[] = [];
	const tool = (name: string) => ({
		name,
		label: name,
		description: name,
		parameters: Type.Object({}),
		execute: async () => {
			ran.push(name);
			return { content: [{ type: "text" as const, text: "done" }], details: {} };
		},
	});
	const h = await createHarness({
		settings: { retry: { policyRefusalRecovery: true } },
		tools: [tool("inspect"), tool("write")],
	});
	try {
		const call = (name: string) => ({ ...fauxToolCall(name, {}), id: "call_0" });
		h.setResponses([
			assistantCalls(call("inspect")),
			reply([call("write")], { stopReason: "length" }),
			refusal,
			refusal,
			reply("clean"),
		]);
		await h.session.prompt("inspect, then write");
		if (!h.session.blockedByHistory) await h.session.prompt("go on");
		await h.session.prompt("fresh");
		expect(ran).toEqual(["inspect"]);
		expect(h.session.messages.map(getMessageText)).toContain(
			"1 tool call of this turn ran: inspect. Check before repeating them.",
		);
	} finally {
		h.cleanup();
	}
});

it("a clipped call does not finish the answered part of a turn", async () => {
	let executions = 0;
	const h = await createHarness({
		settings: { retry: { policyRefusalRecovery: true } },
		tools: [
			{
				name: "inspect",
				label: "Inspect",
				description: "Inspect",
				parameters: Type.Object({ path: Type.String() }),
				execute: async () => {
					executions++;
					return { content: [{ type: "text", text: "done" }], details: {} };
				},
			},
		],
	});
	try {
		type Step = Parameters<Harness["setResponses"]>[0][number];
		const check: Step = (ctx) => (/FLAG|check now/.test(JSON.stringify(ctx.messages)) ? refusal : reply("clean"));
		h.setResponses([
			assistantCalls(fauxToolCall("inspect", { path: "ordinary" })),
			reply([fauxToolCall("inspect", { path: "FLAG" })], { stopReason: "length" }),
			check,
			check,
			check,
			check,
		]);
		await h.session.prompt("inspect files");
		if (!h.session.blockedByHistory) await h.session.prompt("check now");
		expect(executions).toBe(1);
		expect(h.session.blockedByHistory).toBeDefined();
		expect(JSON.stringify(prepareBranchEntries(await h.sessionManager.getBranch()).messages)).not.toContain("FLAG");
		await h.session.prompt("fresh");
		expect(getMessageText(h.session.messages.at(-1))).toBe("clean");
		expect(h.session.messages.map(getMessageText)).toContain(
			"1 tool call of this turn ran: inspect. Check before repeating them.",
		);
	} finally {
		h.cleanup();
	}
});
