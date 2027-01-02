// senpi#7395. The host must know who supplied the words, even on paths whose legacy attribution is "user".
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import type { PromptOptions } from "../../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import askUserExtension from "../../../src/core/extensions/builtin/ask-user/index.ts";
import { queueHiddenGoalPrompt } from "../../../src/core/extensions/builtin/goal/lifecycle-helpers.ts";
import { MONITOR_NOTIFICATION_CUSTOM_TYPE } from "../../../src/core/extensions/builtin/monitor-state-event.ts";
import { createScheduleExtension } from "../../../src/core/extensions/builtin/schedule/index.ts";
import { createScheduledJob, scheduleDir } from "../../../src/core/extensions/builtin/schedule/store.ts";
import { getTerminalNotificationDelivery } from "../../../src/core/extensions/builtin/terminal/notify.ts";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import type { ExtensionAPI, ExtensionContext, QuestionResponse } from "../../../src/core/extensions/types.ts";
import { SessionManager, type SessionInputMetadata } from "../../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import { applyAttachStartup } from "../../../src/modes/interactive/attach-startup.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import type { RpcSessionCommand } from "../../../src/modes/rpc/rpc-session-command-types.ts";
import { createTestUiContext, getMessageText } from "../harness.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Rpc = ReturnType<Fixture["bind"]>;
type Client = "interactive_user" | "plain" | "task_parent";
type Expected = Pick<SessionInputMetadata, "inputAttribution" | "inputText" | "inputUnchanged"> | "refused";
type Row = { path: string; expected: Expected; client?: Client; rawText?: string };
const typed = "test words";
const padded = "    test words  \n";
const unchanged = { inputAttribution: "user", inputUnchanged: true } as const;
const framed = { inputAttribution: "user", inputText: typed } as const;
const unproven = { inputAttribution: "user" } as const;
const agent = { inputAttribution: "agent" } as const;

// A new text-bearing session command must classify the sender before this table will typecheck.
type TextCommand<C> = C extends { type: infer K }
	? Extract<keyof C, "text" | "message" | "content" | "prompt"> extends never
		? never
		: K
	: never;
// Only the file-write commands carry content that never enters message handling.
// The edit paths and external delivery have their own rows below.
const rpcPaths = {
	append_user_message: [{}, {}, {}],
	send_custom_message: [{}, {}, {}],
	prompt: [unchanged, agent, agent],
	steer: [unchanged, agent, agent],
	follow_up: [unchanged, agent, agent],
	answer: [framed, unproven, unproven],
	"fallback answer": [framed, unproven, unproven],
	hold_input: [framed, "refused", agent],
	resume_session: [framed, agent, agent],
} as const satisfies Record<
	| Exclude<
			TextCommand<RpcSessionCommand>,
			| "edit_assistant_message"
			| "edit_user_message"
			| "edit_queued_message"
			| "admit_external_message"
			| "write_project_file"
			| "write_project_skill_file"
			| "write_user_skill_file"
	  >
	| "answer"
	| "fallback answer",
	readonly [Expected, Expected, Expected]
>;
const cases: Row[] = [
	...Object.entries(rpcPaths).flatMap(([path, expected]) =>
		(["interactive_user", "plain", "task_parent"] as const).map((client, i) => ({
			path,
			client,
			expected: expected[i],
		})),
	),
	...[
		"terminal prompt",
		"terminal buffered submit",
		"terminal steer",
		"terminal follow-up",
		"terminal submitted during compaction",
		"terminal follow-up deferred after compaction",
	].map((path) => ({ path, rawText: padded, expected: { inputAttribution: "user", inputText: padded } as const })),
	{ path: "terminal prompt", expected: unchanged },
	{ path: "terminal buffered submit", expected: unchanged },
	{ path: "terminal buffered without submit", expected: unproven },
	{ path: "terminal steer", expected: unchanged },
	{ path: "terminal follow-up", expected: unchanged },
	{ path: "interactive argv", expected: unproven },
	{ path: "interactive initial messages", expected: unproven },
	{ path: "attached interactive argv", expected: unproven },
	{ path: "terminal queued command", expected: agent },
	{ path: "terminal queued without submit", expected: unproven },
	{ path: "terminal submitted during compaction", expected: unchanged },
	{ path: "terminal image stripped during compaction", expected: unproven },
	{ path: "terminal follow-up deferred after compaction", expected: unchanged },
	{ path: "automatic resume", expected: {} },
	{ path: "terminal slash command", expected: agent },
	{ path: "terminal template", expected: { inputAttribution: "user", inputText: "/expand" } },
	{ path: "terminal answer via extension", expected: framed },
	{ path: "extension supplied answer", expected: unproven },
	{ path: "extension sendUserMessage", expected: agent },
	{ path: "goal-continuation", expected: {} },
	{ path: "senpi-monitor:notification", expected: {} },
	{ path: "schedule", expected: agent },
	{ path: "other engine turn", expected: {} },
	{ path: "outside delivery", expected: agent },
	{ path: "print", expected: unproven },
	{ path: "print --spawned-by", expected: unproven },
	{ path: "SDK", expected: unproven },
	{ path: "SDK interactive source", expected: unproven },
	{ path: "SDK RPC role claim", expected: unproven },
	{ path: "restored without proof", expected: unproven },
	{ path: "answer from plain peer", expected: unproven },
	{ path: "answer from interactive peer", expected: framed },
	{ path: "SDK steer", expected: unproven },
	{ path: "SDK follow-up", expected: unproven },
	{ path: "SDK with TUI-shaped client ID", expected: unproven },
	{ path: "SDK held during pause", expected: unproven },
	{ path: "SDK resume", expected: {} },
	{ path: "SDK hold", expected: {} },
	{ path: "person_inputs", expected: unproven },
	{ path: "restart", expected: unchanged },
	{ path: "handover", expected: unchanged },
	{ path: "edit by person", expected: {} },
	{ path: "edit by other client", expected: {} },
	{ path: "joined", expected: {} },
];
let fixture: Fixture | undefined;
afterEach(async () => {
	vi.unstubAllEnvs();
	await fixture?.cleanup();
	fixture = undefined;
});

async function answer(f: Fixture, path: string, rpc?: Rpc, switchPeer?: () => void) {
	const { session, harness } = f;
	const asked = Promise.withResolvers<QuestionResponse>();
	const shown = Promise.withResolvers<() => void>();
	if (!rpc)
		await session.bindExtensions({
			uiContext: createTestUiContext({
				question: async (request) => {
					shown.resolve(() => {
						if (path === "extension supplied answer")
							return asked.resolve({
								status: "comment-submitted",
								resolvedBy: "local_ui",
								comment: typed,
								answers: {},
								unanswered: [request.questions[0].id],
							});
						const mode = InteractiveMode.prototype as unknown as {
							submitAsyncQuestionComment(this: object, text: string): boolean;
						};
						const state = { request, draft: { answers: {} }, finish: asked.resolve };
						expect(
							mode.submitAsyncQuestionComment.call(
								{
									composerDestination: { kind: "answer", requestId: request.requestId },
									pendingQuestions: new Map([[request.requestId, state]]),
									editor: { setText() {} },
									setComposerReply() {},
								},
								typed,
							),
						).toBe(true);
					});
					return asked.promise;
				},
			}),
			mode: "tui",
		});
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall("ask_user_question", {
				questions: [{ header: "Name", question: "Which name?", multiSelect: false }],
				waitForAnswer: false,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("asked"),
		fauxAssistantMessage("received"),
	]);
	const fallback = path === "fallback answer";
	const request = rpc?.waitFor(
		(r) => r.type === "extension_ui_request" && r.method === (fallback ? "select" : "question"),
		5000,
	);
	await session.prompt("ask");
	if (!rpc) (await shown.promise)();
	if (rpc && request) {
		const frame = await request;
		switchPeer?.();
		if (fallback) {
			const input = rpc.waitFor((r) => r.type === "extension_ui_request" && r.method === "input", 5000);
			await rpc.handler.handleInputLine(
				JSON.stringify({ type: "extension_ui_response", id: frame.id, value: "Other (type an answer)" }),
			);
			await rpc.handler.handleInputLine(
				JSON.stringify({ type: "extension_ui_response", id: (await input).id, value: typed }),
			);
		} else
			await rpc.handler.handleInputLine(
				JSON.stringify({
					type: "extension_ui_response",
					id: frame.id,
					answers: {},
					comment: typed,
					interactiveUser: true,
				}),
			);
	}
	await session.waitForSettledSessionWork();
}

async function interactiveStart(session: Fixture["session"], path: string) {
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("PI_SKIP_VERSION_CHECK", "1");
	// End the real startup loop at the first request for editor input.
	const ready = new Error("editor ready");
	await expect(
		InteractiveMode.prototype.run.call({
			session,
			options: path === "interactive argv" ? { initialMessage: typed } : { initialMessages: [typed] },
			async init() {},
			async checkForPackageUpdates() {
				return [];
			},
			async checkTmuxSetup() {},
			showRiskyMainModelWarning() {},
			maybeWarnAboutAnthropicSubscriptionAuth() {},
			showError(message: string) {
				throw new Error(message);
			},
			getUserInput() {
				throw ready;
			},
		}),
	).rejects.toBe(ready);
}

async function terminal(f: Fixture, path: string, rawText = typed) {
	const { session, harness } = f;
	const mode = InteractiveMode.prototype as unknown as {
		setupEditorSubmitHandler(this: object): void;
		isExtensionCommand(this: object, text: string): boolean;
		takeSubmissionImages(this: object, text: string): unknown[];
		queueCompactionMessage(this: object, text: string, mode: "steer" | "followUp"): void;
		queueCompactionSubmission(this: object, text: string, mode: "steer" | "followUp"): void;
		flushCompactionQueue(this: object, options?: { deferAdmission: boolean }): Promise<void>;
		getUserInput(this: object): Promise<{ text: string }>;
		handleFollowUp(this: object): Promise<void>;
		buildMainLoopPromptOptions(this: object, input: { text: string }): PromptOptions;
	};
	const editor: { onSubmit?: (text: string, details?: { rawText: string }) => Promise<void>; setText: () => void } = {
		setText() {},
	};
	const inputs: { text: string }[] = [];
	const shell = {
		session,
		defaultEditor: editor,
		editor,
		pendingUserInputs: inputs,
		onInputCallback: path.startsWith("terminal buffered")
			? undefined
			: (input: { text: string }) => inputs.push(input),
		hideShortcutOverlay() {},
		submitAsyncQuestionComment: () => false,
		isExtensionCommand: mode.isExtensionCommand,
		queueCompactionSubmission: mode.queueCompactionSubmission,
		queueCompactionMessage: mode.queueCompactionMessage,
		compactionQueuedMessages: [] as { text: string; mode: "steer"; pendingEchoId?: string }[],
		compactionInFlightMessages: [],
		compactionTransferAbortControllers: new Map(),
		getSessionLogger: () => ({ debug() {} }),
		showStatus() {},
		showError(message: string) {
			throw new Error(message);
		},
		flushPendingBashComponents() {},
		pendingImages: new Map([[1, { type: "image", mimeType: "image/png", data: "YQ==" }]]),
		takeSubmissionImages: mode.takeSubmissionImages,
		beginUserEcho: () => undefined,
		getExpandedEditorText: () => rawText,
		setComposerReply() {},
		optimisticUserEchoes: { promptOptions: () => ({ preflightResult() {}, promptDisposition() {} }) },
		updatePendingMessagesDisplay() {},
		ui: { requestRender() {} },
	};
	mode.setupEditorSubmitHandler.call(shell);
	if (path === "terminal slash command") return editor.onSubmit?.("/generate");
	if (path === "terminal queued command" || path === "terminal queued without submit") {
		const text = path === "terminal queued command" ? "/generate" : typed;
		shell.compactionQueuedMessages.push({ text, mode: "steer", pendingEchoId: "old-echo" });
		return mode.flushCompactionQueue.call(shell);
	}
	if (path.startsWith("terminal buffered")) {
		if (path === "terminal buffered submit") await editor.onSubmit?.(typed, { rawText });
		else inputs.push({ text: typed });
		const input = await mode.getUserInput.call(shell);
		return session.prompt(input.text, mode.buildMainLoopPromptOptions.call(shell, input));
	}
	if (path.endsWith("compaction")) {
		const compacting = vi.spyOn(session, "isCompacting", "get").mockReturnValue(true);
		try {
			if (path === "terminal follow-up deferred after compaction") await mode.handleFollowUp.call(shell);
			else if (path === "terminal image stripped during compaction") await editor.onSubmit?.(typed + " [Image #1]");
			else await editor.onSubmit?.(typed, { rawText });
		} finally {
			compacting.mockRestore();
		}
		if (path === "terminal follow-up deferred after compaction") {
			await mode.flushCompactionQueue.call(shell, { deferAdmission: true });
			return session.prompt("drain");
		}
		return mode.flushCompactionQueue.call(shell);
	}
	if (path === "terminal template") {
		const filePath = `${harness.tempDir}/expand.md`;
		session.resourceLoader.getPrompts = () => ({
			prompts: [
				{
					name: "expand",
					description: "",
					content: typed,
					filePath,
					sourceInfo: createSyntheticSourceInfo(filePath, { source: "test" }),
				},
			],
			diagnostics: [],
		});
	}
	if (path === "terminal prompt" || path === "terminal template") {
		await editor.onSubmit?.(
			path === "terminal template" ? "/expand" : typed,
			path === "terminal template" ? undefined : { rawText },
		);
		await session.prompt(inputs[0].text, mode.buildMainLoopPromptOptions.call(shell, inputs[0]));
		return;
	}
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	harness.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("ok");
		},
		fauxAssistantMessage("ok"),
	]);
	const running = session.prompt("start");
	await started.promise;
	try {
		if (path === "terminal steer") await editor.onSubmit?.(typed, { rawText });
		else await mode.handleFollowUp.call(shell);
		expect(session.getQueuedInputs().map((q) => q.text)).toEqual([typed]);
	} finally {
		release.resolve();
		await running;
	}
}

async function viaRpc(f: Fixture, client: Client, path: string) {
	const { session } = f;
	const rpc = f.bind();
	const capabilities: string[] = path === "fallback answer" ? [] : ["question"];
	if (client !== "plain") capabilities.push(client);
	expect(await rpc.send({ type: "set_client_info", capabilities })).toMatchObject({ success: true });
	const claim = { inputAttribution: "user", interactiveUser: true, inputProof: "terminal", inputUnchanged: true };
	if (path === "answer" || path === "fallback answer") return answer(f, path, rpc);
	if (path === "append_user_message" || path === "send_custom_message") {
		const custom = path === "send_custom_message" ? { customType: "external", display: true } : {};
		expect(await rpc.send({ type: path, content: typed, ...custom, ...claim })).toMatchObject({ success: true });
		return;
	}
	if (path === "hold_input") {
		const parent = { parentSessionId: "p", parentPauseSeq: 1 };
		const pause = await session.pauseForRun({ ...parent, runRef: { kind: "dag", id: "r" } });
		if (!("childSeq" in pause)) throw new Error("pause refused");
		const held = await rpc.send({
			type: path,
			inputId: "held",
			text: typed,
			revision: 1,
			parentSessionId: "p",
			...claim,
		});
		if (client === "plain") {
			expect(held).toMatchObject({
				success: false,
				error: expect.stringContaining("hold_input_requires_interactive_client"),
			});
			expect(session.pausedHeldInputCount).toBe(0);
			return;
		}
		expect(held).toMatchObject({ success: true });
		await session.resumeForRun({ ...parent, childSeqCutoff: pause.childSeq });
		await session.resumeSettled();
		return;
	}
	if (path === "resume_session") await session.stop();
	expect(await rpc.send({ type: path, message: typed, ...claim })).toMatchObject({ success: true });
	await Promise.all(rpc.handler.pendingPrompts());
	if (path === "steer" || path === "follow_up") await session.prompt("drain", { source: "rpc" });
}

async function deliver(f: Fixture, row: Row, pi: ExtensionAPI, context: ExtensionContext | undefined) {
	const { session, harness } = f;
	const { path, client } = row;
	if (client) return viaRpc(f, client, path);
	switch (path) {
		case "attached interactive argv": {
			const rpc = f.bind();
			expect(await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] })).toMatchObject({
				success: true,
			});
			await applyAttachStartup(
				async (command) => {
					const reply = await rpc.send(command);
					expect(reply).toMatchObject({ success: true, command: "prompt" });
					return reply as { type: "response"; success: true; command: "prompt" };
				},
				session.sessionId,
				{ prompts: [{ text: typed }] },
			);
			await Promise.all(rpc.handler.pendingPrompts());
			return;
		}
		case "interactive argv":
		case "interactive initial messages":
			return interactiveStart(session, path);
		case "automatic resume":
			await session.bindExtensions({ mode: "tui" });
			session.setDesktopStartupHeld(true);
			await session.sendUserMessage(typed);
			expect(session.pausedNoticeCount).toBe(1);
			session.setDesktopStartupHeld(false);
			return;
		case "terminal queued command":
		case "terminal queued without submit":
		case "terminal submitted during compaction":
		case "terminal image stripped during compaction":
		case "terminal follow-up deferred after compaction":
		case "terminal buffered submit":
		case "terminal buffered without submit":
		case "terminal slash command":
		case "terminal template":
		case "terminal prompt":
		case "terminal steer":
		case "terminal follow-up":
			return terminal(f, path, row.rawText);
		case "terminal answer via extension":
		case "extension supplied answer":
			return answer(f, path);
		case "extension sendUserMessage":
			return pi.sendUserMessage(typed);
		case "schedule": {
			const now = Date.now();
			await createScheduledJob(
				scheduleDir(session.agentDir),
				{
					sessionId: session.sessionId,
					sessionFile: session.sessionManager.getSessionFile() ?? null,
					cwd: harness.tempDir,
					prompt: typed,
					dueAt: now - 1,
					everyMs: null,
				},
				now - 1000,
			);
			await session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
			return;
		}
		case "goal-continuation":
			return queueHiddenGoalPrompt(pi, typed);
		case "senpi-monitor:notification": {
			const delivery = getTerminalNotificationDelivery(
				{ sendMessage: pi.sendMessage, getContext: () => context, getMode: () => "wake" },
				MONITOR_NOTIFICATION_CUSTOM_TYPE,
			);
			if (!delivery) throw new Error("monitor delivery unavailable");
			return delivery.send(typed);
		}
		case "other engine turn":
			await session.sendCustomMessage({ customType: path, content: typed, display: false }, { triggerTurn: true });
			return;
		case "SDK":
			return session.prompt(typed);
		case "SDK RPC role claim":
			return session.prompt(typed, { source: "rpc", interactiveUser: true });
		case "restored without proof":
			await session.restoreQueuedInput({
				mode: "followUp",
				enqueueOrder: 1,
				text: typed,
				inputAttribution: "user",
				inputUnchanged: true,
				source: "rpc",
			});
			return session.prompt("drain");
		case "SDK steer":
		case "SDK follow-up":
			if (path === "SDK steer") await session.steer(typed);
			else await session.followUp(typed);
			return session.prompt("drain");
		case "SDK with TUI-shaped client ID":
			return session.prompt(typed, { clientMessageId: `tui:${session.sessionId}:${crypto.randomUUID()}` });
		case "SDK held during pause": {
			const parent = { parentSessionId: "p", parentPauseSeq: 1 };
			const pause = await session.pauseForRun({ ...parent, runRef: { kind: "dag", id: "r" } });
			if (!("childSeq" in pause)) throw new Error("pause refused");
			await session.prompt(typed);
			await session.resumeForRun({ ...parent, childSeqCutoff: pause.childSeq });
			return session.resumeSettled();
		}
		case "answer from plain peer":
		case "answer from interactive peer": {
			let current = "person";
			const rpc = f.bind({ clientInfo: { connectionId: () => current, setCapabilities() {} } });
			await rpc.send({ type: "set_client_info", capabilities: ["question", "interactive_user"] });
			current = "plain";
			await rpc.send({ type: "set_client_info", capabilities: ["question"] });
			const peer = path === "answer from plain peer" ? "plain" : "person";
			current = peer === "plain" ? "person" : "plain";
			return answer(f, path, rpc, () => {
				current = peer;
			});
		}
		case "SDK interactive source":
			return session.prompt(typed, { source: "interactive" });
		case "SDK resume":
		case "SDK hold":
			await session.stop();
			if (path === "SDK hold") session.holdInput({ inputId: "held", revision: 0, text: typed });
			await session.resumeSessionRequest(path === "SDK resume" ? { message: typed } : {});
			return session.resumeSettled();
		case "print":
		case "print --spawned-by": {
			const runtime = new AgentSessionRuntime(
				session,
				{
					cwd: harness.tempDir,
					agentDir: session.agentDir,
					authStorage: harness.authStorage,
					modelRegistry: harness.modelRegistry,
					modelRuntime: session.modelRuntime,
					settingsManager: harness.settingsManager,
					resourceLoader: session.resourceLoader,
					diagnostics: [],
				},
				async () => {
					throw new Error("unexpected replacement");
				},
			);
			expect(await runPrintMode(runtime, { mode: "text", initialMessage: typed })).toBe(0);
			return;
		}
	}
	const rpc = f.bind();
	await rpc.send({
		type: "set_client_info",
		capabilities: [path === "person_inputs" ? "person_inputs" : "interactive_user"],
	});
	if (path === "person_inputs" || path === "outside delivery") {
		const command =
			path === "person_inputs"
				? { type: "prompt", message: typed, origin: "person" }
				: { type: "admit_external_message", text: typed, deliveryId: "outside", deliverAs: "notice" };
		expect(await rpc.send(command)).toMatchObject({ success: true });
		await Promise.all(rpc.handler.pendingPrompts());
		if (path === "outside delivery") await session.prompt("drain");
		return;
	}
	if (path === "joined") {
		await session.stop();
		for (const text of [typed, "more"])
			expect(await rpc.send({ type: "hold_input", inputId: text, text, revision: 1 })).toMatchObject({
				success: true,
			});
		await session.resumeSession();
		return session.resumeSettled();
	}
	if (path === "handover") session.holdAutomaticTurns();
	expect(
		await rpc.send({
			type: path === "handover" ? "prompt" : "follow_up",
			message: typed,
			clientMessageId: "pending",
		}),
	).toMatchObject({ success: true });
	await Promise.all(rpc.handler.pendingPrompts());
	if (path.startsWith("edit")) {
		const editor = path === "edit by person" ? rpc : f.bind();
		expect(
			await editor.send({
				type: "edit_queued_message",
				queuedId: session.getQueuedInputs()[0].queuedId,
				text: typed + " edited",
			}),
		).toMatchObject({ data: { status: "edited" } });
	}
	const next = await f.reopen();
	await next.send({ type: "get_state" });
	await f.session.prompt("drain", { source: "rpc" });
}

function inputDeliveryName(row: Row) {
	return [row.client, row.rawText && "with padding", row.path].filter(Boolean).join(" ");
}

it.each(cases.map((row) => ({ ...row, name: inputDeliveryName(row) })))(
	"records only proven input for $name",
	async (row) => {
		let api: ExtensionAPI | undefined;
		let context: ExtensionContext | undefined;
		fixture = await createIdentityHarness({
			...(row.path === "print --spawned-by"
				? {
						sessionManager: SessionManager.inMemory(process.cwd(), {
							spawnedBy: { parentSessionId: "p", rootSessionId: "p", taskId: "t" },
						}),
					}
				: {}),
			extensionFactories: [
				askUserExtension,
				...(row.path === "schedule" ? [createScheduleExtension({ watch: () => undefined })] : []),
				(pi) => {
					api = pi;
					pi.registerCommand("generate", { handler: async () => pi.sendUserMessage(typed) });
					pi.on("session_start", (_event, ctx) => {
						context = ctx;
					});
				},
			],
			settings: { askUser: { enabled: true, timeoutMinutes: 30 } },
		});
		fixture.harness.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("ok")));
		if (!api) throw new Error("missing extension");
		const delivered = Promise.withResolvers<void>();
		const engine = row.path === "goal-continuation" || row.path === "senpi-monitor:notification";
		const generatesMessage = row.path === "terminal queued command" || row.path === "terminal slash command";
		const asyncDelivery =
			generatesMessage ||
			row.path === "automatic resume" ||
			engine ||
			row.path.includes("answer") ||
			row.path === "extension sendUserMessage" ||
			row.path === "schedule";
		if (asyncDelivery)
			fixture.session.subscribe((e) => {
				if (
					e.type === "message_end" &&
					((e.message.role === "user" && getMessageText(e.message).includes(typed)) ||
						(e.message.role === "custom" && e.message.content === typed))
				)
					delivered.resolve();
			});
		if (row.path === "extension sendUserMessage" || generatesMessage || engine)
			await fixture.session.bindExtensions({ mode: "tui" });
		await deliver(fixture, row, api, context);
		if (asyncDelivery)
			await Promise.race([
				delivered.promise,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no user entry")), 3000).unref()),
			]);
		await fixture.session.waitForSettledSessionWork();
		if (row.path === "schedule")
			await emitSessionShutdownEvent(fixture.harness.getExtensionRunner(), {
				type: "session_shutdown",
				reason: "quit",
			});
		const entries = (await fixture.session.sessionManager.getEntries()).filter(
			(e) =>
				(e.type === "message" && e.message.role === "user" && getMessageText(e.message).includes(typed)) ||
				(e.type === "custom_message" && JSON.stringify(e.content).includes(typed)),
		);
		if (row.expected === "refused") {
			expect(entries).toHaveLength(0);
			return;
		}
		expect(entries).toHaveLength(1);
		const entry = entries[0];
		if (row.rawText || row.path === "terminal image stripped during compaction")
			expect(entry.type === "message" && getMessageText(entry.message)).toBe(typed);
		if (row.path === "joined")
			expect(entry).toMatchObject({
				customType: "session-resumed",
				content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("more") })]),
			});
		if (row.path.startsWith("edit"))
			expect(entry.type === "message" && getMessageText(entry.message)).toBe(typed + " edited");
		for (const field of ["inputAttribution", "inputText", "inputUnchanged"] as const) {
			if (row.expected[field] === undefined) expect(entry).not.toHaveProperty(field);
			else expect(entry).toHaveProperty(field, row.expected[field]);
		}
		expect(entry).not.toHaveProperty("inputProof");
	},
);
